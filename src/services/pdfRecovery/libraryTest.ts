import { BeaverExtractor } from '../../beaver-extract';
import { discardDownloadedFile, downloadAttachmentFile } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics } from '../pdfFetchDiagnostics';
import { httpStatus } from '../pdfFetchHistory';
import { LIBRARY_USER_CONTEXT_ID } from './library/access';
import { runLibraryAttempt } from './library/attempt';
import type { createLibraryAccess } from './library/zotero';
import { libraryReportsEnabled } from './libraryReportsEnabled';
import { elapsed, matchTestPaper, sendConnectReport, sendTestReport, testCases, testHost, testTrace, type TestCase, type TestResult } from './libraryTestReport';
import type { LibraryWindowHandle } from './library/panel';
import type { Paper } from './selection';
import { libraryResult, takeTurn } from './selectionJob';
import { SelectionView } from './selectionView';
import type { InstancePdfRecovery } from './service';
import { windowSiteBrowser } from './siteBrowserSource';
import { canTryPapers } from './library/types';

type Access = ReturnType<typeof createLibraryAccess>;
type Trace = ReturnType<typeof testTrace>;

async function verify(bytes: Uint8Array, paper: TestCase, result: TestResult, signal: AbortSignal) {
    result.bytes = bytes.byteLength;
    result.outcome = 'pdf';
    try {
        const extracted = await new BeaverExtractor().extract(bytes, {
            mode: 'markdown', pageRange: { startIndex: 0, maxPages: 2 },
        }, signal);
        const text = extracted.mode === 'markdown' ? extracted.document.pages.map(p => p.markdown).join('\n') : '';
        if (!signal.aborted) result.verification = matchTestPaper(paper, text);
    } catch {
        if (!signal.aborted) result.verification = 'unreadable';
    }
}

/** Exercise the public DOI resolver without using a tester’s custom resolvers or creating an item. */
async function publicControl(paper: TestCase, { result, record }: Trace, signal: AbortSignal, assertAccess: () => void) {
    const diagnostics = createPdfFetchDiagnostics();
    record('opening', 'doi.org');
    let threw = false;
    const file = await downloadAttachmentFile([{ pageURL: 'https://doi.org/' + paper.doi, accessMethod: 'doi' }],
        signal, assertAccess, diagnostics, { userAsked: true }).catch(() => { threw = true; return null; });
    try {
        for (const attempt of diagnostics.attempts()) {
            result.host = testHost(attempt.host);
            result.http_status = httpStatus(attempt.status);
            record('response', result.host, result.http_status);
        }
        assertAccess();
        if (file?.mimeType === 'application/pdf') {
            const bytes = await IOUtils.read(file.path);
            assertAccess();
            await verify(bytes, paper, result, signal);
        } else {
            const reason = diagnostics.failureReason({ threw });
            result.reason = reason === 'bot_challenge' || reason === 'forbidden' ? 'blocked'
                : reason === 'timeout' || reason === 'rate_limited' || reason === 'network_error' ? reason
                : file || reason === 'not_pdf' ? 'not_pdf' : reason === 'error' ? 'error' : 'no_pdf';
        }
    } finally {
        await discardDownloadedFile(file);
    }
}

async function throughLibrary(library: Access, window: LibraryWindowHandle, paper: TestCase,
    { result, record }: Trace, assertAccess: () => void) {
    const element = await window.browser();
    if (!element || window.signal.aborted) {
        result.outcome = 'skipped';
        result.reason = window.endedBy() === 'timeout' ? 'timeout' : 'unavailable';
        return;
    }
    assertAccess();
    window.keepOpen();
    const browser = windowSiteBrowser(element);
    const response = await library.attemptHere(null, {
        doi: paper.doi, title: paper.title, signal: window.signal, assertAccess,
        onPublisher: host => record('opening', host),
    }, input => runLibraryAttempt(browser, {
        ...input, userContextId: LIBRARY_USER_CONTEXT_ID,
        onStep(step, details) {
            record(step, details.host, undefined, details.link);
            input.onStep(step, details);
        },
        onResponse: (host, status) => record('response', host, status),
        onMenuLink: host => record('menu', host),
    }));
    assertAccess();
    if (response.status === 'cancelled') {
        result.reason = window.endedBy() === 'timeout' ? 'timeout' : 'unavailable';
        return;
    }
    result.host = testHost(response.host);
    result.http_status = httpStatus(response.httpStatus);
    if (response.status === 'pdf') {
        await verify(response.bytes, paper, result, window.signal);
    } else {
        result.reason = response.reason;
        result.detail = response.detail;
        result.page_type = response.page?.type;
        if (response.reason === 'library_limit' || response.detail === 'no_direct_link') result.outcome = 'skipped';
    }
}

function describe(result: TestResult) {
    if (result.verification === 'doi' || result.verification === 'title') return 'Matched';
    if (result.outcome === 'pdf') return result.verification === 'unreadable' ? 'Unreadable PDF' : 'Match uncertain';
    if (result.reason === 'daily_limit') return 'Daily limit reached';
    if (result.reason === 'timeout') return 'Timed out';
    if (result.reason === 'blocked') return 'Download blocked';
    if (result.reason === 'rate_limited' || result.http_status === 429) return 'Rate limited';
    if (result.reason === 'stopped') return 'Stopped';
    if (result.reason === 'no_pdf' || result.reason === 'library_limit' || result.reason === 'needs_sign_in'
        || result.reason === 'needs_check' || result.reason === 'sign_in_failed' || result.reason === 'not_enabled') {
        return libraryResult({ status: 'failed', challenged: false, reason: result.reason, detail: result.detail });
    }
    return 'Test failed';
}

function authorizedAccount(snapshot = Zotero.Beaver.account?.getSnapshot()) {
    const profile = snapshot?.data?.profile;
    return profile && profile.user_id === snapshot?.session?.user.id
        && (profile.has_authorized_access || profile.has_authorized_free_access) ? profile.user_id : undefined;
}

/**
 * Send how the last Connect failed, at the user's click in Settings. Returns
 * the report's reference, or null when Beaver didn't confirm receiving it.
 */
export async function reportFailedConnect(library: Access): Promise<string | null> {
    const failed = library.failedConnect();
    const method = library.kind();
    const account = authorizedAccount();
    const generation = Zotero.Beaver.account?.getGeneration();
    if (!failed || !method || method === 'vpn' || !account || !libraryReportsEnabled()) return null;
    const runId = crypto.randomUUID();
    const accepted = await sendConnectReport({ run_id: runId, method, institution: library.name() ?? undefined, ...failed },
        account, () => generation === Zotero.Beaver.account?.getGeneration());
    return accepted ? runId.slice(0, 8) : null;
}

/** Only an explicit click in Settings can start this fixed, account-bound test. */
export async function testLibraryAccess(recovery: InstancePdfRecovery, library: Access) {
    const method = library.kind();
    const account = authorizedAccount();
    const version = library.connectionVersion;
    const generation = Zotero.Beaver.account?.getGeneration();
    const panel = library.selection;
    const controller = new AbortController();
    const { signal } = controller;
    let dismissed = false;
    const current = () => !dismissed && libraryReportsEnabled()
        && generation === Zotero.Beaver.account?.getGeneration() && library.connectionVersion === version;
    if (!method || method === 'vpn' || !account || generation === undefined || !current() || !library.connected()
        || library.dailyLimitReached() || library.settings?.editor().pending || library.standard.blocksSearch('command')) return;

    let unsubscribe: (() => void) | undefined = undefined;
    const doc = await panel.present(() => {
        dismissed = true;
        controller.abort();
        unsubscribe?.();
    });
    if (!doc || dismissed) return;
    if (!current()) { panel.close(); return; }
    const institution = library.name() ?? undefined;
    const started = Date.now();
    let remaining = 0;
    const runId = crypto.randomUUID();
    // View rows only. Neither a Zotero item nor an import history record exists for a test.
    const papers: Paper[] = testCases.map(paper => ({
        libraryId: 0, itemKey: paper.id, doi: paper.doi, title: paper.publisher,
        byline: paper.title, source: paper.route === 'library' ? 'Institution' : 'Public control',
    }));
    const results: TestResult[] = [];
    const view = new SelectionView(doc, 'Library access test', () => panel.close(), () => {
        view.stopping();
        controller.abort();
    }, undefined, () => library.name(), 'test');
    view.working(papers);
    view.waiting(0, 0, 'Waiting to test library access…');
    const assertAccess = () => {
        if (signal.aborted || !current() || !library.connected()) throw Error('Test stopped');
    };
    let matched = 0;
    let checked = 0;
    let interrupted = false;
    const run = async () => {
        remaining = library.remainingToday();
        let window: LibraryWindowHandle | undefined;
        const stop = () => library.closeWindow();
        signal.addEventListener('abort', stop, { once: true });
        try {
            for (const [i, paper] of testCases.entries()) {
                if (!current() || signal.aborted) break;
                const row = papers[i];
                const trace = testTrace(paper);
                const { result } = trace;
                const access = paper.route === 'library';
                view.advance(row, checked, matched, false, 'Testing ' + paper.publisher);
                try {
                    assertAccess();
                    if (!access) {
                        await publicControl(paper, trace, signal, assertAccess);
                    } else if (library.dailyLimitReached()) {
                        result.outcome = 'skipped';
                        result.reason = 'daily_limit';
                    } else {
                        view.advance(row, checked, matched, true, 'Testing ' + paper.publisher);
                        if (!window && method !== 'saml' && library.state() !== 'live') {
                            trace.record('sign_in');
                            const url = library.signInLink();
                            const login = url && await library.signInHere(url);
                            if (!login || !canTryPapers(login.outcome)) {
                                result.outcome = 'skipped';
                                result.reason = login && login.outcome === 'not_enabled' ? 'not_enabled'
                                    : login && login.outcome === 'timed_out' ? 'timeout' : 'needs_sign_in';
                                interrupted = true;
                            } else window = login.window?.window;
                        }
                        if (!interrupted) {
                            assertAccess();
                            window ??= library.openWindow('about:blank').window;
                            await throughLibrary(library, window, paper, trace, assertAccess);
                            if (window.signal.aborted) interrupted = true;
                        }
                    }
                } catch {
                    interrupted = true;
                    result.reason = 'error';
                }
                if (signal.aborted) {
                    result.outcome = 'cancelled';
                    result.reason = 'stopped';
                    delete result.verification;
                }
                result.elapsed_ms = elapsed(trace.start);
                results.push(result);
                if (result.outcome !== 'skipped' && result.outcome !== 'cancelled') checked++;
                row.outcome = describe(result);
                if (row.outcome === 'Matched') matched++;
                if (!dismissed) view.complete(row, row.outcome === 'Matched');
                if (result.http_status === 429 || result.reason === 'rate_limited') interrupted = true;
                if (interrupted) break;
            }
        } finally {
            signal.removeEventListener('abort', stop);
            window?.close();
        }
    };
    unsubscribe = Zotero.Beaver.account?.subscribe(snapshot => {
        if (!dismissed && (!current() || authorizedAccount(snapshot) !== account)) panel.close();
    });
    if (dismissed) { unsubscribe?.(); return; }
    const show = (message: string, sending = false) => {
        if (!dismissed) view.testResults(papers, checked, matched, message, sending);
    };
    try {
        await takeTurn(signal, task => recovery.runSelection(task), async () => {
            if (current()) await takeTurn(signal, task => library.useSelectionPanel(task, signal), run);
        });
        if (dismissed) return;
        panel.clearPage();
        for (const paper of papers) paper.outcome ??= 'Not tested';
        if (!current() || !results.length) {
            show(!signal.aborted && current() ? 'Library window busy. Try again when it closes. No report sent.'
                : 'Test stopped. No report sent.');
            return;
        }
        const stopped = signal.aborted || interrupted || results.length < papers.length;
        const summary = stopped ? 'Test stopped. ' : 'Test finished. ';
        show(summary + 'Sending report…', true);
        const accepted = await sendTestReport({
            run_id: runId, method, institution, results, state: stopped ? 'stopped' : 'completed',
            elapsed_ms: elapsed(started), remaining_start: remaining, remaining_end: library.remainingToday(),
        }, account, () => current() && authorizedAccount() === account);
        const reference = ' Reference ' + runId.slice(0, 8) + '.';
        show(summary + (accepted
            ? (stopped ? 'Partial report accepted by Beaver.' : 'Report accepted by Beaver.')
            : 'Beaver could not confirm receipt. Share this reference with the organizer before repeating the test.') + reference);
    } catch {
        if (!dismissed) {
            panel.clearPage();
            show('Test interrupted. Report delivery could not be confirmed.');
        }
    }
}
