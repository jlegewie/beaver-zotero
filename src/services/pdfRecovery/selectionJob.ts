import { isPdfFetchInProgress } from '../../utils/backgroundTasks';
import { attachmentDocumentType } from '../../utils/attachmentFiles';
import { buildPdfResolvers } from '../../utils/pdfResolvers';
import { getSystemTimers, systemDelay } from '../../utils/systemTimers';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { fetchPdfAttachment, discardDownloadedFile, zoteroResolverSource, type PdfSource } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics } from '../pdfFetchDiagnostics';
import { PdfFetchHistory } from '../pdfFetchHistory';
import { CHECK_TIMEOUT_MS, canOpenCheckWindow, type PageWindow } from './checkWindow';
import { freeMiss, localPdfHistoryEvidence } from './historyEvidence';
import { LibraryDiscovery, nextReview, type PageChange } from './libraryDiscovery';
import { itemDoi } from './itemPage';
import { LIBRARY_ACCESS_CHANGED_EVENT, LIBRARY_FALLBACK_NAME } from './library/types';
import type { createLibraryAccess } from './library/zotero';
import { isCheckPage, watchPageResponses, type PageResponse } from './pageResponses';
import { attached, discover, recheck, revealResult, supportedPaper, unavailable, unknown, type Paper, type Selection } from './selection';
import { paperReferences } from './selectionInput';
import { SelectionView } from './selectionView';
import type { InstancePdfRecovery, PdfRecoveryFetchResult } from './service';
import { isSitePage, isOtherSitePage, OFF_SITE_MS, pdfRecoverySite, type PdfRecoverySite } from './sites';
import { siteBrowserSource, windowSiteBrowser } from './siteBrowserSource';

type Access = ReturnType<typeof createLibraryAccess>;
type LibraryFetch = (history: PdfFetchHistory, paper: Paper, signal: AbortSignal, window: PageWindow,
    assertCurrent: () => void) => Promise<PdfRecoveryFetchResult>;

const saved = 'Saved';
const missing = 'No PDF found';
const cancelled = 'Stopped';
const libraryNotTried = 'Institution not tried';
const limit = 'Daily limit reached';
const signIn = 'Sign-in needed';
const failedSave = 'Could not save PDF';
const failed = 'Search failed';

const blocked = 'Download blocked';
const freeFailures = new Set([failed, 'Timed out', blocked, 'Publisher check needed', 'Publisher check incomplete']);

export function sourceProblem(reason: string): string | undefined {
    switch (reason) {
        case 'bot_challenge':
        case 'captcha_skipped':
        case 'forbidden': return blocked;
        case 'timeout': return 'Timed out';
        case 'network_error':
        case 'server_error':
        case 'http_error':
        case 'error':
        case 'rate_limited': return failed;
    }
}

/** Stop before a request, a paced retry or a queued write if the local check went stale. */
function guard(paper: Paper, generation: number | undefined, signal: AbortSignal) {
    const access = pdfSaveAccessCheck(paper.libraryId);
    return () => {
        if (signal.aborted || generation !== Zotero.Beaver.account?.getGeneration()) throw Error(cancelled);
        access();
        // eslint-disable-next-line beaver/sync-item-lookup -- recheck loaded the parent, and this guard must run synchronously before dispatch
        const item = Zotero.Items.getByLibraryAndKey(paper.libraryId, paper.itemKey);
        if (!item || item.deleted || !supportedPaper(item) || itemDoi(item) !== paper.doi || isPdfFetchInProgress(paper.libraryId, paper.itemKey)) throw Error(unavailable);
        for (const id of item.getAttachments()) {
            // eslint-disable-next-line beaver/sync-item-lookup -- recheck loaded the children, and an uncached new child must stop the save
            const file = Zotero.Items.get(id);
            if (!file) throw Error(unknown);
            if (!file.deleted && attachmentDocumentType(file)) throw Error(attached);
        }
    };
}

/** Zotero's browser shares the publisher check's cookies. Wait for the actual site before retrying. */
async function passCheck(browser: any, site: PdfRecoverySite, doi: string, signal: AbortSignal, assertCurrent: () => void) {
    let response: PageResponse | null = null;
    let since = Date.now();
    const stop = watchPageResponses(browser, value => { response = value; since = Date.now(); });
    try {
        assertCurrent();
        await windowSiteBrowser(browser).load(`https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`);
        while (!signal.aborted) {
            await systemDelay(500);
            assertCurrent();
            const url = browser.currentURI.spec;
            const title = browser.contentTitle;
            if (isCheckPage(response, url, title)) since = Date.now();
            else if (Date.now() - since >= 1000 && isSitePage(site, url, title)) return true;
            else if (Date.now() - since >= OFF_SITE_MS && isOtherSitePage(site, url, title)) return false;
        }
        return false;
    } finally {
        stop();
    }
}

async function freeCopy(paper: Paper, history: PdfFetchHistory, recovery: InstancePdfRecovery,
    library: Access, signal: AbortSignal, generation: number | undefined, showBrowser: () => void): Promise<string | undefined> {
    // eslint-disable-next-line beaver/sync-item-lookup -- the caller just awaited recheck for this parent
    const item = Zotero.Items.getByLibraryAndKey(paper.libraryId, paper.itemKey);
    if (!item) return unavailable;
    let diagnostics = createPdfFetchDiagnostics();
    const assertCurrent = guard(paper, generation, signal);
    let started = false;
    let saving = false;
    const attempt = async (source: PdfSource, stop = signal) => {
        const result = await fetchPdfAttachment(item, [async context => {
            const file = await source(context);
            if (file && file.mimeType !== 'application/pdf') {
                diagnostics.markUnsupportedType();
                await discardDownloadedFile(file);
                return null;
            }
            saving = !!file;
            return file;
        }], stop, assertCurrent, diagnostics);
        if (!result.attachment) return;
        const created = 'accessMethod' in result;
        paper.attachmentKey = result.attachment.key;
        history.attachment(result.attachment, created, result.accessMethod);
        return created ? saved : attached;
    };
    let threw = false;
    try {
        assertCurrent();
        started = true;
        // Zotero checks a nonempty DOI field before Extra, even when the field is invalid.
        // Supply the validated DOI to its resolvers without editing the parent.
        const resolverItem = Object.create(item, {
            getField: { value: (name: string) => name === 'DOI' ? paper.doi : item.getField(name) },
        });
        const resolvers = buildPdfResolvers(resolverItem, {}).map((entry: unknown) => typeof entry === 'function'
            ? async () => { assertCurrent(); return entry(); } : entry);
        const source = zoteroResolverSource(resolvers as Record<string, unknown>[]);
        try {
            const outcome = await attempt(source);
            if (outcome) return outcome;
        } catch (error) {
            // A later resolver can throw after a publisher already asked for a check.
            if (signal.aborted || saving) throw error;
            assertCurrent();
            threw = true;
        }
        const site = [...diagnostics.challengedHosts()].map(pdfRecoverySite).find(Boolean);
        if (!site || !canOpenCheckWindow()) {
            if (site) return 'Publisher check needed';
            return sourceProblem(diagnostics.failureReason({ threw })) ?? (threw ? failed : undefined);
        }
        assertCurrent();
        showBrowser();
        // A timed-out resolver stops its tracker. Keep the completed attempts and
        // start a fresh tracker only when the publisher check leads to a retry.
        let checked = false;
        const retry = (next: PdfSource, stop: AbortSignal) => {
            checked = true;
            history.sources(diagnostics, threw);
            diagnostics = createPdfFetchDiagnostics();
            threw = false;
            return attempt(next, stop);
        };
        const outcome = await recovery.probe(site, () => library.selection.publisher(async browser => {
            const controller = new AbortController();
            const stop = () => controller.abort();
            signal.addEventListener('abort', stop);
            const timers = getSystemTimers();
            const timer = timers.setTimeout(stop, CHECK_TIMEOUT_MS);
            try {
                if (site.pdfLink) return await retry(siteBrowserSource(site, { window: browser }), controller.signal);
                if (await passCheck(browser, site, paper.doi, controller.signal, assertCurrent)) {
                    // The resolver has its own download timeout once the check is complete.
                    timers.clearTimeout(timer);
                    return await retry(source, controller.signal);
                }
            } finally {
                timers.clearTimeout(timer);
                signal.removeEventListener('abort', stop);
            }
        }));
        if (outcome) return outcome;
        if (signal.aborted) return cancelled;
        if (!checked) return 'Publisher check incomplete';
        return sourceProblem(diagnostics.failureReason({ threw }));
    } catch {
        threw = true;
        if (signal.aborted) return cancelled;
        return await recheck(paper, generation) ?? (saving ? failedSave : failed);
    } finally {
        if (started) history.sources(diagnostics, threw);
    }
}

export function libraryResult(result: PdfRecoveryFetchResult): string {
    if (result.status === 'added') return result.downloaded ? saved : attached;
    if (result.status === 'unavailable') return unavailable;
    switch (result.reason) {
        case 'no_page': return 'No DOI or article link';
        case 'lookup_failed': return 'Could not check item';
        case 'institution_unavailable': return 'Institution unavailable';
        case 'browser_unavailable': return 'Could not open browser';
        case 'not_enabled': return 'Institution link disabled';
        case 'not_saved': return failedSave;
        case 'library_limit': return limit;
        case 'needs_sign_in':
        case 'sign_in_failed': return signIn;
        case 'needs_check': return 'Publisher check needed';
    }
    switch (result.detail) {
        case 'no_direct_link': return 'No institution link for this publisher';
        case 'doi_lookup_failed': return 'DOI lookup failed';
        case 'not_set_up':
        case 'not_provided': return 'Publisher unavailable through institution';
        case 'not_saved': return failedSave;
        case 'load_stalled':
        case 'timed_out': return 'Timed out';
        case 'page_not_loaded': return 'Page failed to load';
        case 'publisher_sign_in': return 'Publisher sign-in page';
        case 'other_article': return 'Led to another paper';
        case 'off_publisher': return 'Outside publisher’s site';
        case 'publisher_page': return 'Reached publisher’s site';
        case 'page_unverified': return 'Article not confirmed';
        case 'not_article': return 'No PDF from library';
        case 'pdf_link_no_answer': return 'Download failed';
        case 'pdf_link_refused': return blocked;
    }
    return result.reason === 'no_pdf' ? missing : sourceProblem(result.reason ?? '') ?? failed;
}

/** Stop immediately while queued. Once admitted, wait for any active save to settle. */
export async function takeTurn(signal: AbortSignal, enqueue: (task: () => Promise<void>) => Promise<void>, task: () => Promise<void>) {
    if (signal.aborted) return false;
    let started = false;
    let stop!: () => void;
    const cancelled = new Promise<void>(resolve => { stop = resolve; });
    signal.addEventListener('abort', stop);
    try {
        await Promise.race([cancelled, enqueue(async () => {
            signal.removeEventListener('abort', stop);
            if (signal.aborted) return;
            started = true;
            await task();
        })]);
        return started;
    } finally {
        signal.removeEventListener('abort', stop);
    }
}

/** Process free sources first. Only unresolved papers take a turn in the institution's queue. */
export async function retrieve(papers: Paper[], recovery: InstancePdfRecovery, library: Access, fetch: LibraryFetch,
    view: SelectionView, signal: AbortSignal, generation: number | undefined, version: number | undefined) {
    let count = 0;
    let unfinished = failed;
    const waiting = new Map<Paper, PdfFetchHistory>();
    const current = () => !signal.aborted && generation === Zotero.Beaver.account?.getGeneration();
    const source = library.kind() === 'vpn' ? 'Network' : 'Institution';
    const institution = () => library.connected() && library.connectionVersion === version;
    const finish = (paper: Paper, outcome: string) => {
        paper.outcome = outcome;
        view.complete(paper, outcome === saved, outcome === attached);
        if (outcome === saved) count++;
        if (outcome === attached) waiting.get(paper)?.alreadyAttached();
        paper.evidence = waiting.get(paper)?.finishForReview(outcome === cancelled || outcome === libraryNotTried);
        waiting.delete(paper);
    };
    const atLimit = (paper: Paper, history: PdfFetchHistory) => {
        if (!library.dailyLimitReached()) return false;
        history.library(library).record({ status: 'failed', reason: 'library_limit', host: null });
        finish(paper, limit);
        return true;
    };
    try {
        for (const [index, paper] of papers.entries()) {
            if (!current()) break;
            view.advance(paper, index, count);
            const skip = await recheck(paper, generation);
            if (!current()) break;
            if (skip) { finish(paper, skip); continue; }
            const history = new PdfFetchHistory(paper, 'manual', generation);
            waiting.set(paper, history);
            const outcome = await freeCopy(paper, history, recovery, library, signal, generation, () => view.advance(paper, index, count, true, 'Checking the publisher site'));
            if (outcome === saved) paper.source = 'Free source';
            else if (current()) paper.freeResult = outcome === failed ? 'Free search failed' : outcome ?? 'No free copy found';
            if (outcome === saved || outcome === attached || outcome === failedSave) finish(paper, outcome);
            else if (!current()) break;
            else if (outcome && !freeFailures.has(outcome)) finish(paper, outcome);
            else if (version === undefined) finish(paper, outcome ?? missing);
            else if (!institution()) finish(paper, 'Institution unavailable');
            else atLimit(paper, history);
        }
        if (!current() || !waiting.size) return;
        const institutionTotal = waiting.size;
        view.waiting(papers.length, count, view.waitingForAccess);
        const started = await takeTurn(signal, task => library.useSelectionPanel(task, signal), async () => {
            let window: PageWindow | undefined;
            const close = () => library.closeWindow();
            signal.addEventListener('abort', close);
            try {
                for (const [paper, history] of waiting) {
                    if (!current() || !institution()) break;
                    const advance = (browser: boolean) => view.advance(paper, institutionTotal - waiting.size, count,
                        browser, view.checkingAccess, institutionTotal);
                    advance(false);
                    const skip = await recheck(paper, generation);
                    if (!current() || !institution()) break;
                    if (skip) { finish(paper, skip); continue; }
                    if (atLimit(paper, history)) continue;
                    advance(true);
                    if (!window && library.kind() !== 'saml' && library.state() !== 'live') {
                        const url = library.signInLink();
                        const login = url ? await library.signInHere(url) : null;
                        if (!current() || library.connectionVersion !== version) break;
                        if (!login || !['signed_in', 'unconfirmed'].includes(login.outcome)) {
                            const reason = login?.outcome === 'not_enabled' ? 'Institution link disabled'
                                : login?.outcome === 'timed_out' ? 'Sign-in timed out' : signIn;
                            for (const [pending, record] of waiting) {
                                if (reason === signIn || reason === 'Sign-in timed out') record.library(library).record({ status: 'failed', reason: 'needs_sign_in', host: null });
                                finish(pending, reason);
                            }
                            break;
                        }
                        window = login.window?.window;
                        const changed = await recheck(paper, generation);
                        if (changed) { finish(paper, changed); continue; }
                    }
                    if (!current() || !institution()) break;
                    if (atLimit(paper, history)) continue;
                    window ??= library.openWindow('about:blank').window;
                    window.keepOpen();
                    const assertCurrent = guard(paper, generation, signal);
                    const result = await fetch(history, paper, window.signal, window, () => {
                        assertCurrent();
                        if (!institution()) throw Error(unavailable);
                    });
                    if (result.status === 'added') {
                        paper.attachmentKey = result.attachmentKey;
                        if (result.downloaded) paper.source = source;
                        finish(paper, libraryResult(result));
                    } else if (!current()) break;
                    else if (!institution()) break;
                    else if (window.signal.aborted) {
                        finish(paper, library.signInTimedOut() ? 'Sign-in timed out' : 'Timed out');
                        unfinished = libraryNotTried;
                        break;
                    } else finish(paper, await recheck(paper, generation) ?? libraryResult(result));
                }
            } finally {
                signal.removeEventListener('abort', close);
                window?.close();
            }
        });
        if (!started) unfinished = 'Institution busy';
        else if (!institution()) unfinished = 'Institution unavailable';
    } finally {
        for (const paper of papers) if (!paper.outcome) finish(paper, current() ? unfinished : cancelled);
        if (view.open()) {
            library.selection.clearPage();
            view.results(papers, count);
        }
    }
}

/** Local advice only. A manual retry is always possible, even after an exhausted search. */
async function reviewDefaults(papers: Paper[], library: Access, generation: number | undefined, usesFree?: (paper: Paper) => boolean) {
    const store = Zotero.Beaver.db?.pdfHistory;
    if (!papers.length) return true;
    if (!store || generation === undefined) return false;
    const rows = await store.read(papers, generation).catch(() => undefined);
    if (!rows || generation !== Zotero.Beaver.account?.getGeneration()) return false;
    const connected = library.connected();
    const name = library.name()?.trim() || LIBRARY_FALLBACK_NAME;
    const libraryConfigId = connected ? library.settings?.activeId : undefined;
    const gateResolved = (gate: string) => connected && (gate === 'daily_limit' && !library.dailyLimitReached()
        || gate === 'needs_sign_in' && library.state() === 'live');
    for (const paper of papers) {
        const results = rows.get(`${paper.libraryId}-${paper.itemKey}`);
        if (!results?.length) continue;
        // A resolver or library miss doesn't rule out the card's interactive publisher check.
        const publisherCopy = usesFree?.(paper);
        const advice = localPdfHistoryEvidence({
            key: null, canRetry: true, libraryConfigId: publisherCopy ? undefined : libraryConfigId,
            gateResolved: !publisherCopy && gateResolved,
        }, results);
        if (advice.removedSave) {
            paper.review = { checked: false, reason: 'Previously saved PDF is missing' };
        } else if (advice.retry === 'suggest') {
            const reason = advice.newRoute ? `New access through ${name}`
                : advice.cleared ? `Access through ${name} available again` : 'Previous search had a temporary problem';
            paper.review = { checked: true, reason };
        } else if (advice.previous?.outcome === 'no_pdf'
            || (!usesFree && !connected && freeMiss(advice.failure?.reason))) {
            paper.review = { checked: false, reason: 'No PDF found last time' };
        }
    }
    return rows.size === papers.length;
}

export async function findMissing(scope: Selection | 'library', recovery: InstancePdfRecovery, library: Access, fetch: LibraryFetch) {
    await presentSelection(scope === 'library' ? new LibraryDiscovery() : scope, library, {
        remaining: () => library.connected() ? library.remainingToday() : null,
        async run(papers, view, signal, generation) {
            const version = library.connected() ? library.connectionVersion : undefined;
            const started = await takeTurn(signal, task => recovery.runSelection(task,
                () => view.waiting(0, 0, 'Waiting for another PDF search to finish…')),
                () => retrieve(papers, recovery, library, fetch, view, signal, generation, version));
            if (!started && view.open()) {
                for (const paper of papers) paper.outcome = cancelled;
                library.selection.clearPage();
                view.results(papers, 0);
            }
        },
    });
}

/** The window owns the review and Stop button. Only confirmation starts a transfer. */
export async function presentSelection(scope: Selection | LibraryDiscovery, library: Access, options: {
    hasRoute?: boolean;
    usesFree?(paper: Paper): boolean;
    retry?: boolean;
    more?: () => void;
    remaining(): number | null;
    usesLibrary?(paper: Paper): boolean;
    run(papers: Paper[], view: SelectionView, signal: AbortSignal, generation: number | undefined): Promise<void>;
}, pageChange?: PageChange) {
    const panel = library.selection;
    if (library.standard.blocksSearch('command')) return;
    const controller = new AbortController();
    const { signal } = controller;
    const generation = Zotero.Beaver.account?.getGeneration();
    const cleanup: (() => void)[] = [];
    let dismissed = false;
    const doc = await panel.present(() => {
        dismissed = true;
        controller.abort();
        for (const dispose of cleanup) dispose();
    });
    if (!doc || signal.aborted) return;
    if (generation !== Zotero.Beaver.account?.getGeneration()) { panel.close(); return; }
    if (scope instanceof LibraryDiscovery && pageChange) scope.change(pageChange);
    const unsubscribe = Zotero.Beaver.account?.subscribe(snapshot => {
        if (snapshot.generation !== generation) panel.close();
    });
    if (signal.aborted) { unsubscribe?.(); return; }
    const view = new SelectionView(doc, scope.label, () => panel.close(), () => {
        view.stopping();
        controller.abort();
    }, paper => revealResult(paper, generation), () => library.name(), scope.intent,
        scope instanceof LibraryDiscovery ? scope.choices : undefined);
    view.more = options.more;
    const connect = () => {
        if (generation === Zotero.Beaver.account?.getGeneration()) library.openLibrarySettings();
    };
    view.retry = failed => {
        if (!view.open() || generation !== Zotero.Beaver.account?.getGeneration()) return;
        const retry = paperReferences(failed, scope instanceof LibraryDiscovery ? 'My Library · Review retries' : scope.label);
        void presentSelection({ ...retry, intent: scope.intent }, library, { ...options, retry: true, more: view.more })
            .catch(() => Zotero.logError(Error('Could not retry the PDF search')));
    };
    const refresh = () => view.refreshReview?.();
    const stopWatching = Zotero.Beaver.runtime?.subscribe?.(LIBRARY_ACCESS_CHANGED_EVENT, refresh);
    doc.defaultView?.addEventListener('focus', refresh);
    cleanup.push(() => {
        unsubscribe?.();
        stopWatching?.();
        doc.defaultView?.removeEventListener('focus', refresh);
    });
    const check = async () => {
        view.checking();
        const found = scope instanceof LibraryDiscovery
            ? await scope.load(generation, signal, papers => reviewDefaults(papers, library, generation))
            : await discover(scope, generation, signal, options.hasRoute);
        if (signal.aborted) return;
        const start = (papers: Paper[]) => {
            if (signal.aborted || !papers.length) return;
            if (scope instanceof LibraryDiscovery && found.page) {
                // A fresh panel gives the next batch its own Stop signal, even after a stopped run.
                const partial = papers.length < found.papers.length;
                const next = nextReview(found.page, partial);
                for (const paper of papers) scope.choices.set(`${paper.libraryId}-${paper.itemKey}`, false);
                if (next || partial) {
                    view.more = () => {
                        if (generation !== Zotero.Beaver.account?.getGeneration()) return;
                        void presentSelection(scope, library, options, next)
                            .catch(() => Zotero.logError(Error('Could not check more papers')));
                    };
                }
            }
            view.working(papers);
            view.connect = !library.connected() && library.kind() !== 'vpn' ? connect : undefined;
            void options.run(papers, view, signal, generation).catch(() => {
                Zotero.logError(Error('Could not get selected PDFs'));
                if (dismissed || !view.open()) return;
                for (const paper of papers) paper.outcome ??= failed;
                panel.clearPage();
                view.results(papers, papers.filter(p => p.outcome === saved).length);
            }).then(() => {
                if (signal.aborted || !view.open()) return;
                const timedOut = papers.some(p => p.outcome === 'Timed out' || p.outcome === 'Sign-in timed out');
                panel.completed(papers.filter(p => p.outcome === saved).length, papers.length, timedOut);
            });
        };
        if (scope.intent === 'single' && found.papers.length === 1) start(found.papers);
        else {
            if (!found.page && !options.retry) await reviewDefaults(found.papers, library, generation, options.usesFree);
            if (!signal.aborted) await view.review(found, options.remaining, () => void check(), start, {
                changePage: scope instanceof LibraryDiscovery ? action => {
                    scope.change(action);
                    void check();
                } : undefined,
                usesInstitution: options.usesLibrary,
                usesFree: options.usesFree,
                connect,
                vpn: () => library.kind() === 'vpn',
            });
        }
    };
    await check();
}
