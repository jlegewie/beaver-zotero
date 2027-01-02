/**
 * PDF recovery jobs, owned by the plugin realm (`addon.pdfRecovery`).
 *
 * Some open-access PDFs fail to download only because the publisher's site
 * (see `sites.ts`) asks a person to pass a check first. Where a site puts
 * its check, and what gets past it, changes from site to site and over
 * time, so a job does not assume it. For each site it goes through these
 * steps, the cheapest first, and stops at the one that gets the PDFs:
 *
 * 0. A site a download got through to this session (`siteOpen`): its papers
 *    download in the background (Zotero's resolvers, which reach a site in
 *    Zotero's challenge table through its hidden browser, or Beaver's own
 *    site download, `siteBrowserSource`).
 * 1. Any other site: a window opens on a paper's page, where the user passes
 *    the check if one shows, and moves on as soon as the site's own page
 *    does. One window serves all of a job's sites, before any download, so
 *    the user's part comes first and is over quickly.
 * 2. Then the background downloads. The first one the site still blocks
 *    after a check is tried once more: a site may challenge the first
 *    background visit after a check.
 * 3. A site that still blocks them: the window downloads its PDFs itself,
 *    one after another, and the session remembers to do that for the site.
 *
 * A check the user does not finish (the window closed or timed out) leaves
 * the papers of the sites it had not passed for later.
 *
 * A paper may have several sites, the publisher's first: a repository's copy
 * (often a preprint) is the fallback. A paper its site does not give moves
 * on to its next site, which the job then takes the same way.
 *
 * A background download that got through opens the site to the unattended
 * downloads of chat runs for a while (`SITE_OPEN_MS`); one the site turns
 * down closes it again (`closeSite`). Every unattended download from a site
 * is spaced out (`reserveSiteRequest`), or it starts refusing them.
 *
 * The user's library (`library/`), when one is connected, is a target of its
 * own beside the sites, named `library` in a job's items: papers no free
 * source gave. Card searches finish the publisher routes before starting
 * institutional access. This uses its own cookie container
 * and its own queue: a sign-in window when the library needs one, then the
 * papers whose library attempt met a site check, downloaded in that window,
 * then the rest in the background.
 *
 * Any host that answers an unattended download with a bot check, recovery
 * site or not, is skipped by the others for a while (`noteChallenge`):
 * asking again only meets the check again, and counts against the user.
 *
 * Jobs run one at a time, in the order they started, so one check window is
 * up at a time and what a job learns about a site holds for the next. A job
 * belongs to the plugin, not to a window: closing the sidebar does not stop
 * it. Jobs are keyed by the answer whose card started them and kept for
 * the session, so the card can show its receipt. Fetch history is separate from the job.
 * Progress is published through `addon.runtime`; nothing polls.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { ChallengeUrlSkipped, SiteBusySkipped } from '../../utils/pdfChallengeUrls';
import type { CheckWindow, PageWindow } from './checkWindow';
import type { PdfEvidence } from '../pdfFetchHistory';
import type { Selection } from './selection';
import type { LibraryAccess } from './library/access';
import { LIBRARY_TARGET_ID } from './library/link';
import { LIBRARY_FALLBACK_NAME } from './library/types';
import { hostOfUrl } from './pageResponses';
import { leadsToSite, pdfRecoverySite, pdfRecoverySiteForUrl, type PdfRecoverySite } from './sites';

export const PDF_RECOVERY_CHANGED_EVENT = 'pdf-recovery:changed';

/** Longest an unattended download waits for its turn at a site before skipping it. */
export const MAX_PACING_WAIT_MS = 30_000;
/** How long a download that got through opens the site to chat runs' downloads. */
export const SITE_OPEN_MS = 2 * 60 * 60_000;
/** How long unattended downloads skip a host after it answered one with a bot check. */
export const CHALLENGE_COOLDOWN_MS = 10 * 60_000;
/** How often the check window is looked at. */
const POLL_MS = 500;

/** Where a job stands. `interrupted`: the check was not passed; `cancelled`: the user stopped it. */
export type PdfRecoveryPhase = 'checking' | 'downloading' | 'done' | 'interrupted' | 'cancelled';

export type PdfRecoveryItemState = 'waiting' | 'downloading' | 'added' | 'failed';

export interface PdfRecoveryItemRef {
    libraryId: number;
    itemKey: string;
}

/** A recovery site a paper's PDF may come from, and the paper's copy there (`SiteCopy`). */
export interface PdfRecoverySiteCopy {
    siteHost: string;
    /**
     * The paper's page on the site, when its import found one there: a
     * repository's copy, which the item's own DOI does not lead to. Without
     * it, the item's DOI link or URL.
     */
    pageUrl?: string;
    /** The version of the paper there (`submittedVersion`, ...), which names the PDF's attachment. */
    version?: string;
}

/**
 * A paper for a job: the recovery site its PDF comes from now, and the sites
 * to try next, in order, when that one does not give it (`recoverableImportCopies`).
 */
export interface PdfRecoveryJobItem extends PdfRecoveryItemRef, PdfRecoverySiteCopy {
    actionId?: string;
    publisherHost?: string | null;
    fallbacks?: PdfRecoverySiteCopy[];
}

export interface PdfRecoveryItemSnapshot extends PdfRecoveryJobItem {
    state: PdfRecoveryItemState;
    /** The PDF's key once it is attached. */
    attachmentKey?: string;
    /** Ignore attachment reads made before this job saved the PDF. */
    addedAt?: number;
    /** Asked for by the job's latest start; false for an earlier start's result kept in the receipt. */
    inRun: boolean;
}

/** The site whose check a job waits on, and its place among the job's sites. */
export interface PdfRecoveryCheckingSite {
    /** The site's host, or `library`. */
    host: string;
    name: string;
    /** 1-based. */
    index: number;
    count: number;
    /** The window downloads the site's PDFs itself (step 3), not only its check. */
    downloads?: boolean;
    /** The library's window, where the user signs in. */
    signIn?: boolean;
}

export interface PdfRecoveryJobSnapshot {
    /** The card that started the job. */
    key: string;
    phase: PdfRecoveryPhase;
    items: PdfRecoveryItemSnapshot[];
    queued?: boolean;
    /** While `checking`: the site whose check the job waits on. */
    checking?: PdfRecoveryCheckingSite;
    /** The library's sign-in window ran out of time; its papers wait. */
    signInTimedOut?: boolean;
}

/** What one download did. */
export type PdfRecoveryFetchResult =
    /** The item has a PDF now; `downloaded` when this download saved it from the site itself. */
    | { status: 'added'; attachmentKey: string; downloaded: boolean; created?: boolean }
    /** No PDF; `challenged` when the site's check stopped it. */
    | { status: 'failed'; challenged: boolean; reason?: string; detail?: string }
    /** The item is gone, or its library may no longer be written. */
    | { status: 'unavailable' };

export type PageCheck = string | { attachmentKey: string } | { reason: 'no_page' | 'lookup_failed' } | null;

type FetchRoute = 'publisher' | 'institution' | 'network';

export interface CardWindow {
    signal: AbortSignal;
    update(snapshot: PdfRecoveryJobSnapshot): void;
    openCheck(url: string, site: PdfRecoverySite): CheckWindow;
    libraryTurn(run: () => Promise<void>): Promise<void>;
    evidence?(item: PdfRecoveryItemRef, evidence: PdfEvidence): void;
    result(item: PdfRecoveryItemRef, result: PdfRecoveryFetchResult, route?: FetchRoute): void;
}

export interface PdfRecoveryDeps {
    testLibraryAccess?(recovery: InstancePdfRecovery): Promise<void>;
    reportFailedConnect?(): Promise<string | null>;
    getPdfs?(key: string, items: PdfRecoveryJobItem[], recovery: InstancePdfRecovery): Promise<void>;
    closeSelection?(): void;
    findMissing?(scope: Selection | 'library', recovery: InstancePdfRecovery): Promise<void>;
    /** The account generation; a job ends when it changes. */
    generation(): number | undefined;
    /** The page the user passes the check on, for an item: its `pageUrl`, else its DOI link or URL. */
    checkUrl(item: PdfRecoveryJobItem): Promise<PageCheck>;
    beginCheck?(item: PdfRecoveryJobItem): void;
    libraryLimited?(item: PdfRecoveryJobItem): void;
    openCheck(url: string, site: PdfRecoverySite): CheckWindow;
    /**
     * Get one paper's PDF: in the background, or with `window`, in that
     * check window. `signal` aborts when the service is disposed or the
     * window goes; a failure resolves as `failed`. Without a site, the paper
     * is tried again as its import tried it, with Zotero's resolvers.
     */
    fetch(item: PdfRecoveryJobItem, site: PdfRecoverySite | null, signal: AbortSignal, options?: { window?: CheckWindow }): Promise<PdfRecoveryFetchResult>;
    /** The user's library, when the plugin has one to offer. */
    library?: LibraryAccess;
    /** Get one paper's PDF through the library, in the library's window `window`. */
    fetchLibrary?(item: PdfRecoveryJobItem, signal: AbortSignal, options: { window: PageWindow }): Promise<PdfRecoveryFetchResult>;
    /** Settle all sources tried for this paper, including any interrupted by closing a window. */
    finishFetch?(item: PdfRecoveryJobItem, cancelled: boolean): PdfEvidence | undefined;
    publish(snapshot: PdfRecoveryJobSnapshot): void;
    now(): number;
    delay(ms: number): Promise<void>;
}

interface Job extends PdfRecoveryJobSnapshot {
    ui?: CardWindow;
    generation: number | undefined;
    /** A check window went before the job was through with it: closed by the user, or timed out. */
    checkLeft?: boolean;
}

const downloading = (entry: PdfRecoveryItemSnapshot) => entry.state === 'downloading';
const challenged = (result: PdfRecoveryFetchResult) => result.status === 'failed' && result.challenged;

export class InstancePdfRecovery {
    private jobs = new Map<string, Job>();
    /** Settles when the job started last ends: one job runs at a time. */
    private jobTurn: Promise<void> = Promise.resolve();
    /** Job key → its check window, while open. */
    private windows = new Map<string, PageWindow>();
    /** Sites only the check window gets PDFs from (step 3), this session. */
    private windowSites = new Set<string>();
    private nextRequestAt = new Map<string, number>();
    /** Site host → until when chat runs' downloads may go there. */
    private openUntil = new Map<string, number>();
    /** Host → until when unattended downloads skip it: it answered one with a bot check. */
    private challengedUntil = new Map<string, number>();
    /** Site host → job downloads in flight, which go there whether or not it is open. */
    private probing = new Map<string, number>();
    /** `libraryId-itemKey` → the recovery site whose check stopped its unattended download. */
    private blockedHosts = new Map<string, string>();
    /** The queue runs one paper at a time, including downloads in a window. */
    private active?: { entry: PdfRecoveryItemSnapshot; controller: AbortController };
    private disposed = false;

    constructor(private readonly deps: PdfRecoveryDeps) {}

    /** Queued or active papers already owned by a recovery card. */
    recovering(libraryId: number, itemKey: string): boolean {
        for (const job of this.jobs.values()) {
            if (job.phase !== 'checking' && job.phase !== 'downloading') continue;
            if (job.items.some(item => item.libraryId === libraryId && item.itemKey === itemKey
                && (item.state === 'waiting' || item.state === 'downloading'))) return true;
        }
        return false;
    }

    /** Send how the last library Connect failed; the report's reference, or null when it wasn't received. */
    async reportFailedConnect(): Promise<string | null> {
        try {
            return this.disposed ? null : await this.deps.reportFailedConnect?.() ?? null;
        } catch {
            return null;
        }
    }

    testLibraryAccess(): void {
        if (!this.disposed) void this.deps.testLibraryAccess?.(this).catch(() => logger('Could not start library test', 1));
    }

    findMissing(scope: Selection | 'library'): void {
        if (this.disposed) return;
        for (const job of this.jobs.values()) {
            if (job.ui) continue;
            if (!this.windows.has(job.key) && !this.isSigningIn(job.key)) continue;
            this.focus(job.key);
            return;
        }
        void this.deps.findMissing?.(scope, this).catch(() => logger('Could not check selected papers', 1));
    }

    /** A confirmed selection shares the queue with chat recovery, without a chat receipt. */
    async runSelection(task: () => Promise<void>, waiting?: () => void): Promise<void> {
        if ([...this.jobs.values()].some(job => job.phase === 'checking' || job.phase === 'downloading')) waiting?.();
        const turn = this.jobTurn.then(() => { if (!this.disposed) return task(); });
        this.jobTurn = turn.catch(() => {});
        await turn;
    }

    /** A manual site retry is allowed through the same pacing gate as a card's retry. */
    async probe<T>(site: PdfRecoverySite, task: () => Promise<T>): Promise<T> {
        const host = site.host;
        this.probing.set(host, (this.probing.get(host) ?? 0) + 1);
        try {
            return await task();
        } finally {
            const left = (this.probing.get(host) ?? 1) - 1;
            if (left > 0) this.probing.set(host, left);
            else this.probing.delete(host);
        }
    }

    /** The job a card started, while the session keeps it. */
    job(key: string): PdfRecoveryJobSnapshot | null {
        const job = this.jobs.get(key);
        return job && job.generation === this.deps.generation() ? this.snapshot(job) : null;
    }

    /** A card click reviews its candidates before creating a job or an import receipt. */
    getPdfs(key: string, items: PdfRecoveryJobItem[]): void {
        if (!items.length || this.disposed) return;
        void this.deps.getPdfs?.(key, items, this).catch(() => logger('Could not review imported papers', 1));
    }

    /** Wait for this job's active save and window holds to settle before showing results. */
    async runCard(key: string, items: PdfRecoveryJobItem[], ui: CardWindow): Promise<PdfRecoveryJobSnapshot | null> {
        if (ui.signal.aborted) return null;
        this.start(key, items, 'import-card', ui);
        const job = this.jobs.get(key);
        if (job?.ui !== ui) return null;
        let release!: () => void;
        const leftQueue = new Promise<void>(resolve => { release = resolve; });
        const stop = () => {
            if (this.jobs.get(key) === job) this.cancel(key);
            if (job.queued) release();
        };
        ui.signal.addEventListener('abort', stop);
        try {
            await Promise.race([this.jobTurn, leftQueue]);
            return this.snapshot(job);
        } finally {
            ui.signal.removeEventListener('abort', stop);
            delete job.ui;
        }
    }

    /**
     * Start getting the PDFs of `items`, each from its recovery site: new
     * papers, or ones to try again. Papers on a site that is not one are left
     * out. The card's earlier papers that were added or failed keep their
     * place in the job, so its receipt keeps them; one it left waiting and
     * does not ask for again leaves the job, and one it asks for again goes
     * on from the site it had reached unless a new checklist supplies
     * fresh routes. A `pageUrl` that does not lead to its
     * site is dropped. A job already running for `key` is returned as
     * it is.
     */
    start(key: string, items: PdfRecoveryJobItem[], origin?: 'import-card', ui?: CardWindow): PdfRecoveryJobSnapshot | null {
        const refKey = (item: PdfRecoveryItemRef) => `${item.libraryId}-${item.itemKey}`;
        const library = this.deps.library;
        const libraryOffered = !!library && (library.connected() || library.kind() === 'vpn');
        const wanted = new Map(items.flatMap((item) => {
            const copies = targetCopies([item, ...(item.fallbacks ?? [])], libraryOffered);
            if (copies.length === 0) return [];
            // Institutional sign-in must not block independent publisher or repository copies.
            if (ui) copies.sort((a, b) => Number(a.siteHost === LIBRARY_TARGET_ID) - Number(b.siteHost === LIBRARY_TARGET_ID));
            const [first, ...rest] = copies;
            const wantedItem: PdfRecoveryItemSnapshot = {
                actionId: origin === 'import-card' ? item.actionId : undefined,
                publisherHost: item.publisherHost,
                libraryId: item.libraryId,
                itemKey: item.itemKey,
                ...first,
                ...(rest.length > 0 ? { fallbacks: rest } : {}),
                state: 'waiting',
                inRun: true,
            };
            return [[refKey(item), wantedItem]];
        }));
        const earlier = this.jobs.get(key);
        const kept = earlier && earlier.generation === this.deps.generation() ? earlier.items : [];
        const merged: PdfRecoveryItemSnapshot[] = kept.flatMap((item): PdfRecoveryItemSnapshot[] => {
            const again = wanted.get(refKey(item));
            if (again) {
                wanted.delete(refKey(item));
                // A confirmed checklist owns the current routes, including newly connected institutions.
                return [!ui && item.state === 'waiting' && item.actionId === again.actionId ? { ...item, inRun: true } : again];
            }
            return item.state === 'added' || item.state === 'failed' ? [{ ...item, inRun: false }] : [];
        });
        return this.launch(key, [...merged, ...wanted.values()], ui);
    }

    /** Stop a job while its check window is up. The card offers the papers again. */
    cancel(key: string): void {
        const job = this.jobs.get(key);
        if (!job || (job.phase !== 'checking' && !(job.ui && job.phase === 'downloading'))) return;
        const signingIn = this.isSigningIn(key);
        job.phase = 'cancelled';
        job.checking = undefined;
        if (this.active && job.items.includes(this.active.entry)) this.active.controller.abort();
        // A download in flight ends with the job: its paper waits for the next offer.
        for (const item of job.items) if (item.state === 'downloading') item.state = 'waiting';
        this.publish(job);
        // The library's sign-in window is the library's until the sign-in ends.
        if (!this.windows.has(key) && signingIn) this.deps.library?.closeWindow();
        this.windows.get(key)?.close();
    }

    /** An import was undone. Stop its paper without abandoning the rest of the batch. */
    cancelForItem(libraryId: number, itemKey: string): void {
        this.blockedHosts.delete(`${libraryId}-${itemKey}`);
        for (const job of this.jobs.values()) {
            if (job.phase !== 'checking' && job.phase !== 'downloading') continue;
            const entry = job.items.find(item => item.libraryId === libraryId && item.itemKey === itemKey);
            if (!entry || (entry.state !== 'waiting' && entry.state !== 'downloading')) continue;
            entry.state = 'failed';
            delete entry.fallbacks;
            if (this.active?.entry === entry) this.active.controller.abort();
            else this.finishFetch(job, entry, true);
            if (entry.siteHost === LIBRARY_TARGET_ID) {
                this.deps.library?.unexpect([entry]);
                if (job.checking?.signIn && !this.hasWaitingLibrary(job)) this.deps.library?.closeWindow();
            }
            this.publish(job);
        }
    }

    /** Bring a job's check window to the front. */
    focus(key: string): void {
        const window = this.windows.get(key);
        if (window) window.focus();
        else if (this.isSigningIn(key)) this.deps.library?.focusWindow();
    }

    private isSigningIn(key: string): boolean {
        return !!this.jobs.get(key)?.checking?.signIn;
    }

    /** The user's library, when one is offered. */
    get library(): LibraryAccess | undefined {
        return this.deps.library;
    }

    /**
     * Record that a recovery site's check stopped an unattended download of
     * an item. The backend stores the same on the import (`blocked_host`),
     * but the window learns it only when the thread loads again; this lets
     * the card show during the session.
     */
    noteBlocked(libraryId: number, itemKey: string, host: string): void {
        const site = pdfRecoverySite(host);
        if (site) this.blockedHosts.set(`${libraryId}-${itemKey}`, site.host);
    }

    /** The recovery site whose check stopped this item's download this session, if any. */
    blockedHost(libraryId: number, itemKey: string): string | undefined {
        return this.blockedHosts.get(`${libraryId}-${itemKey}`);
    }

    /** Whether a download recently got through to the site. */
    siteOpen(site: PdfRecoverySite): boolean {
        return (this.openUntil.get(site.host) ?? 0) > this.deps.now();
    }

    /** A download from the site was turned down: chat runs stop going there until one gets through again. */
    closeSite(site: PdfRecoverySite): void {
        this.openUntil.delete(site.host);
    }

    /**
     * Record that `url`'s host answered an unattended download with a bot
     * check. Other unattended downloads skip the host for a while
     * (`recentlyChallenged`). A recovery site Zotero downloads from itself
     * closes (`closeSite`); one with a `pdfLink` refuses every plain request,
     * so only Beaver's own site download (`siteBrowserSource`) closes it.
     */
    noteChallenge(url: string): void {
        const host = hostOfUrl(url);
        if (!host) return;
        this.challengedUntil.set(host, this.deps.now() + CHALLENGE_COOLDOWN_MS);
        const site = pdfRecoverySiteForUrl(url);
        if (site && !site.pdfLink) this.closeSite(site);
    }

    /**
     * Whether unattended downloads skip `url`: its host answered one with a
     * bot check lately. A recovery site that a recovery job is downloading
     * from, or that a download got through to since, is not skipped.
     */
    recentlyChallenged(url: string): boolean {
        const host = hostOfUrl(url);
        if (!host || (this.challengedUntil.get(host) ?? 0) <= this.deps.now()) return false;
        const site = pdfRecoverySite(host);
        return !(site && (this.siteOpen(site) || this.probing.get(site.host)));
    }

    /**
     * Request hook for every unattended PDF download (`onBeforeRequest`).
     * A URL on a recovery site goes through only while the site is open
     * (`siteOpen`) or a recovery job is downloading from it, and a download's
     * first request to the site waits its turn behind the site's other
     * downloads; otherwise it is skipped, so no download opens a window or
     * trips the site's rate limit. Later requests of the same download
     * (redirects, the PDF link) go straight through.
     *
     * @param pacedHosts The sites this download already waited for; updated.
     * Returns whether the URL is a recovery site's.
     */
    async reserveSiteRequest(url: string, pacedHosts?: Set<string>, maxWaitMs = MAX_PACING_WAIT_MS): Promise<boolean> {
        const site = pdfRecoverySiteForUrl(url);
        if (!site) return false;
        await this.reserveSiteTurn(site, pacedHosts, maxWaitMs, url);
        return true;
    }

    /**
     * Take `site`'s turn for one download, by the rules of
     * {@link reserveSiteRequest}: for a download that is not one of Zotero's
     * requests (Beaver's own site download, `siteBrowserSource`).
     *
     * @throws ChallengeUrlSkipped while the site is closed, SiteBusySkipped when its queue is full.
     */
    async reserveSiteTurn(
        site: PdfRecoverySite,
        pacedHosts?: Set<string>,
        maxWaitMs = MAX_PACING_WAIT_MS,
        url = `https://${site.host}/`,
    ): Promise<void> {
        // Skipped URLs are classified as `captcha_skipped` by the fetch diagnostics.
        if (!this.siteOpen(site) && !this.probing.get(site.host)) throw new ChallengeUrlSkipped(url);
        if (pacedHosts?.has(site.host)) return;
        const now = this.deps.now();
        const at = Math.max(now, this.nextRequestAt.get(site.host) ?? 0);
        if (at - now > maxWaitMs) throw new SiteBusySkipped(url);
        this.nextRequestAt.set(site.host, at + site.paceMs);
        pacedHosts?.add(site.host);
        if (at > now) {
            await this.deps.delay(at - now);
            // Another download may have closed the site meanwhile.
            if (!this.siteOpen(site) && !this.probing.get(site.host)) throw new ChallengeUrlSkipped(url);
        }
    }

    resetAccount(): void {
        this.active?.controller.abort();
        for (const window of this.windows.values()) window.close();
        this.windows.clear();
        this.jobs.clear();
        this.blockedHosts.clear();
    }

    dispose(): void {
        this.disposed = true;
        this.active?.controller.abort();
        this.deps.closeSelection?.();
        this.deps.library?.dispose();
        for (const window of this.windows.values()) window.close();
        this.windows.clear();
        for (const job of this.jobs.values()) {
            if (job.phase === 'checking' || job.phase === 'downloading') job.phase = 'cancelled';
        }
    }

    private launch(key: string, items: PdfRecoveryItemSnapshot[], ui?: CardWindow): PdfRecoveryJobSnapshot | null {
        const existing = this.jobs.get(key);
        if (existing && (existing.phase === 'checking' || existing.phase === 'downloading')) return this.snapshot(existing);
        if (this.disposed || !items.some((item) => item.state === 'waiting')) return null;
        const job: Job = { key, ui, queued: true, generation: this.deps.generation(), phase: 'downloading', items };
        this.jobs.set(key, job);
        this.publish(job);
        // After the jobs started before it: one window at a time, and what a
        // job learns about a site holds for the next.
        this.jobTurn = this.jobTurn.then(() => this.run(job)).catch((error) => {
            logger('pdfRecovery: job failed', 1);
            for (const item of job.items) if (item.state !== 'added') item.state = 'failed';
            this.finish(job, 'done');
        }).finally(() => {
            // A site may still be challenging the paper when we offer it again.
            // Only a stopped job or a closed window cancels unfinished downloads.
            for (const item of job.items) this.finishFetch(job, item, job.phase === 'cancelled' || !!job.checkLeft);
        });
        return this.snapshot(job);
    }

    private async run(job: Job): Promise<void> {
        job.queued = false;
        if (job.ui && this.current(job)) this.publish(job);
        // Cancelled, or the account changed, while it waited for its turn.
        if (!this.current(job)) return;
        // A paper its site does not give moves on to its next site (`fail`),
        // which a later pass takes when this one did not.
        let sites = this.waitingSites(job);
        while (sites.length > 0 || this.hasWaitingLibrary(job)) {
            const siteAtStart = new Map(job.items.filter((item) => item.state === 'waiting').map((item) => [item, item.siteHost]));
            const deferLibrary = job.ui && sites.length > 0;
            if (!deferLibrary && this.hasWaitingLibrary(job)) {
                await this.runLibrary(job);
                if (!this.current(job)) return;
                if (job.checkLeft) break;
                sites = this.waitingSites(job);
            }
            // Step 1 (and 3) first, for every site not known to let downloads through.
            const windowed = sites.filter((site) => this.needsWindow(site));
            const passed = await this.useWindow(job, windowed);
            if (!this.current(job)) return;
            // Then steps 0 and 2: not for a site whose check the window did not pass.
            for (const site of sites) {
                if (!this.hasWaiting(job, site) || (windowed.includes(site) && !passed.has(site.host))) continue;
                await this.downloadInBackground(job, site, passed.has(site.host));
                if (!this.current(job)) return;
            }
            // Stop cycling through a publisher whose check could not finish. In the
            // shared window, independent institution papers still get their turn.
            // Closing that window or pressing Stop already ended the job above.
            if (job.checkLeft || job.items.some((item) => item.state === 'waiting'
                && !(deferLibrary && item.siteHost === LIBRARY_TARGET_ID) && siteAtStart.get(item) === item.siteHost)) {
                if (deferLibrary && this.hasWaitingLibrary(job)) await this.runLibrary(job);
                break;
            }
            sites = this.waitingSites(job);
        }
        this.finish(job, job.items.some((item) => item.state === 'waiting') ? 'interrupted' : 'done');
    }

    /** The sites of the job's waiting papers, in the order of their first paper. */
    private waitingSites(job: Job): PdfRecoverySite[] {
        return [...new Set(job.items.filter((item) => item.state === 'waiting').map((item) => item.siteHost))]
            .flatMap((host) => pdfRecoverySite(host) ?? []);
    }

    private hasWaitingLibrary(job: Job): boolean {
        return job.items.some((item) => item.state === 'waiting' && item.siteHost === LIBRARY_TARGET_ID);
    }

    /**
     * The job's library papers, all in the library's window: the user asked
     * for them, and only a window gets past most publishers' checks. A
     * sign-in first when the library needs one. A window the user closes, or
     * whose time runs out, leaves the papers waiting.
     */
    private async runLibrary(job: Job): Promise<void> {
        const library = this.deps.library;
        const waiting = () => job.items.filter((item) => item.state === 'waiting' && item.siteHost === LIBRARY_TARGET_ID);
        if (library?.kind() === 'vpn') {
            await this.runNetwork(job, waiting());
            return;
        }
        if (!library?.connected() || !this.deps.fetchLibrary) {
            for (const entry of waiting()) {
                job.ui?.result(entry, { status: 'failed', reason: 'institution_unavailable', challenged: false });
                this.setItem(job, entry, 'failed');
            }
            return;
        }
        const fetchLibrary = this.deps.fetchLibrary;
        const version = library.connectionVersion;
        const name = library.name() ?? LIBRARY_FALLBACK_NAME;
        const papers = waiting();
        job.signInTimedOut = undefined;
        // Counted in the window's progress from the start, not as each one's turn comes.
        library.expect(papers);
        // A university sign-in (SAML) signs each paper in through its own publisher's link in the
        // window; a separate sign-in at another publisher first adds nothing and can fail on its own.
        const signsInPerPaper = library.kind() === 'saml';
        // Held from now, so no import queues behind a sign-in already due.
        const limited = () => !!job.ui && library.dailyLimitReached();
        const hold = !signsInPerPaper && !limited() && library.state() !== 'live' ? library.holdForSignIn() : undefined;
        try {
            const takeTurn = job.ui?.libraryTurn ?? ((run: () => Promise<void>) => library.exclusive(run));
            await takeTurn(async () => {
                let window: PageWindow | null = null;
                try {
                    if (!this.current(job) || version !== library.connectionVersion || !this.hasWaitingLibrary(job)) return;
                    // At its turn: an import ahead of it may have found the sign-in expired, or got through.
                    if (signsInPerPaper || limited() || library.state() === 'live') {
                        if (hold) library.releaseSignIn(hold);
                    } else {
                        const url = library.signInLink();
                        if (!url) return;
                        this.setChecking(job, { host: LIBRARY_TARGET_ID, name, index: 1, count: 1, signIn: true });
                        const { outcome, window: opened, closedByBeaver } = await library.signInHere(url, hold);
                        window = opened?.window ?? null;
                        if (window) this.windows.set(job.key, window);
                        // The user may have closed sign-in before undo removed the last library paper.
                        if (closedByBeaver && !this.hasWaitingLibrary(job)) return;
                        if (outcome === 'closed' || outcome === 'timed_out') {
                            job.checkLeft = true;
                            if (outcome === 'timed_out') job.signInTimedOut = true;
                            return;
                        }
                        // OpenAthens turned the link away: no paper gets through it.
                        if (outcome === 'not_enabled') {
                            for (const entry of waiting()) {
                                job.ui?.result(entry, { status: 'failed', challenged: false, reason: 'not_enabled' });
                                this.setItem(job, entry, 'failed');
                            }
                            return;
                        }
                    }
                    for (const entry of papers) {
                        if (!this.current(job)) return;
                        if (entry.state !== 'waiting') continue;
                        const url = await this.deps.checkUrl(entry);
                        if (!this.current(job) || version !== library.connectionVersion) return;
                        if (entry.state !== 'waiting') continue;
                        if (!this.pageReady(job, entry, url)) continue;
                        if (limited()) {
                            this.deps.libraryLimited?.(entry);
                            job.ui?.result(entry, { status: 'failed', reason: 'library_limit', challenged: false });
                            this.fail(job, entry);
                            continue;
                        }
                        if (!window) {
                            // Blank: the attempt loads the paper itself, admitted and paced, once it watches the window's responses.
                            window = library.openWindow('about:blank').window;
                            this.windows.set(job.key, window);
                        }
                        this.setChecking(job, { host: LIBRARY_TARGET_ID, name, index: 1, count: 1, downloads: true });
                        window.keepOpen();
                        this.setItem(job, entry, 'downloading');
                        const currentWindow = window;
                        const result = await this.fetchPaper(job, entry, 'institution', signal => fetchLibrary(entry, signal, { window: currentWindow }), window);
                        if (!this.current(job)) return;
                        if (result.status === 'added') {
                            entry.attachmentKey = result.attachmentKey;
                            this.setItem(job, entry, 'added');
                        } else if (window.signal.aborted) {
                            // The user closed it, or its time ran out: the paper waits.
                            this.setItem(job, entry, 'waiting');
                            job.checkLeft = true;
                            // Out of time at the university's sign-in, for a paper that signs in through its own link.
                            if (library.signInTimedOut?.()) job.signInTimedOut = true;
                            return;
                        } else {
                            this.fail(job, entry);
                        }
                    }
                } finally {
                    window?.close();
                    if (window && this.windows.get(job.key) === window) this.windows.delete(job.key);
                    if (this.current(job)) {
                        job.phase = 'downloading';
                        job.checking = undefined;
                        this.publish(job);
                    }
                }
            });
        } finally {
            // Admission can be cancelled or refused before the callback runs.
            if (hold) library.releaseSignIn(hold);
            library.unexpect(papers);
        }
    }

    /**
     * The job's library papers when the library is reached through a VPN: each
     * tried again in the background as its import tried it. Nothing here
     * knows whether the VPN is on; the result is the answer.
     */
    private async runNetwork(job: Job, papers: PdfRecoveryItemSnapshot[]): Promise<void> {
        for (const entry of papers) {
            if (!this.current(job)) return;
            if (entry.state !== 'waiting') continue;
            this.setItem(job, entry, 'downloading');
            const result = await this.fetchPaper(job, entry, 'network', signal => this.deps.fetch(entry, null, signal));
            if (!this.current(job)) return;
            if (result.status === 'added') {
                entry.attachmentKey = result.attachmentKey;
                this.setItem(job, entry, 'added');
            } else {
                this.setItem(job, entry, 'failed');
            }
        }
    }

    /** Whether the site's papers start in the check window: unless a download got through recently. */
    private needsWindow(site: PdfRecoverySite): boolean {
        return this.windowSites.has(site.host) || !this.siteOpen(site);
    }

    private hasWaiting(job: Job, site: PdfRecoverySite): boolean {
        return job.items.some((item) => item.state === 'waiting' && item.siteHost === site.host);
    }

    /**
     * Steps 0 and 2 for one site's papers. `checked`: this job's window
     * passed the site's check. A site that blocks a download gets its check
     * again when it had none (it lapsed), and after a check, one more try,
     * then its downloads in the window.
     */
    private async downloadInBackground(job: Job, site: PdfRecoverySite, checked: boolean): Promise<void> {
        let triedAgain = false;
        for (const entry of job.items) {
            if (entry.state !== 'waiting' || entry.siteHost !== site.host) continue;
            if (!this.current(job)) return;
            let result = await this.download(job, site, entry);
            if (!this.current(job)) return;
            if (challenged(result) && !checked) {
                // Step 0 failed: the site's check lapsed. Step 1 again.
                checked = true;
                this.openUntil.delete(site.host);
                this.setItem(job, entry, 'waiting');
                if (!(await this.useWindow(job, [site])).has(site.host)) return;
                // The window failed this paper (its page leads to another site), or moved it on to its next site.
                if (entry.state !== 'waiting' || entry.siteHost !== site.host) continue;
                result = await this.download(job, site, entry);
                if (!this.current(job)) return;
            }
            if (challenged(result) && !triedAgain) {
                triedAgain = true;
                result = await this.download(job, site, entry);
                if (!this.current(job)) return;
            }
            if (challenged(result) && site.pdfLink) {
                // Step 3: only the window gets past the site's check.
                this.windowSites.add(site.host);
                this.openUntil.delete(site.host);
                this.setItem(job, entry, 'waiting');
                await this.useWindow(job, [site]);
                return;
            }
            if (result.status === 'added') {
                entry.attachmentKey = result.attachmentKey;
                this.setItem(job, entry, 'added');
            } else if (result.status === 'unavailable') {
                this.setItem(job, entry, 'failed');
            } else {
                this.fail(job, entry, result.reason);
            }
        }
    }

    /**
     * Take the job's sites through one check window, one after another: a
     * site's check (step 1), or for a site only the window gets PDFs from,
     * its downloads (step 3). Returns the sites whose check the window
     * passed; when the window goes early, the rest are left waiting.
     */
    private async useWindow(job: Job, sites: PdfRecoverySite[]): Promise<Set<string>> {
        const passed = new Set<string>();
        if (sites.length === 0) return passed;
        let window: CheckWindow | null = null;
        const ended = () => !!window?.signal.aborted;
        try {
            for (const [index, site] of sites.entries()) {
                if (!this.current(job)) return passed;
                this.setChecking(job, {
                    host: site.host,
                    name: site.name,
                    index: index + 1,
                    count: sites.length,
                    ...(this.windowSites.has(site.host) ? { downloads: true } : {}),
                });
                const downloads = this.windowSites.has(site.host);
                // The site's first waiting paper shows its check. A paper
                // that went away, or whose page leads to another site,
                // fails, and the next one shows it instead.
                for (const entry of job.items) {
                    if (entry.state !== 'waiting' || entry.siteHost !== site.host) continue;
                    const url = await this.deps.checkUrl(entry);
                    if (!this.current(job)) break;
                    if (entry.state !== 'waiting') continue;
                    if (!this.pageReady(job, entry, url)) continue;
                    this.deps.beginCheck?.(entry);
                    // A window that downloads loads each paper's page itself.
                    // It opens on the first paper's page, so the viewer's own
                    // first load can only replace that load with the same
                    // page; an open window is not sent anywhere first.
                    if (!window) {
                        window = job.ui ? job.ui.openCheck(url, site) : this.deps.openCheck(url, site);
                        this.windows.set(job.key, window);
                    } else if (!downloads) {
                        window.show(url, site);
                    }
                    if (downloads) {
                        if (await this.downloadInWindow(job, site, window)) passed.add(site.host);
                        break;
                    }
                    const outcome = await this.waitForCheck(job, window, entry);
                    if (entry.state !== 'waiting') continue;
                    if (outcome === 'clear') passed.add(site.host);
                    if (outcome !== 'elsewhere') break;
                    logger(`pdfRecovery: the page of ${entry.itemKey} does not lead to ${site.name}`, 2);
                    this.fail(job, entry);
                }
                if (ended()) job.checkLeft = true;
                if (ended() || !this.current(job)) return passed;
            }
            return passed;
        } finally {
            window?.close();
            if (this.windows.get(job.key) === window) this.windows.delete(job.key);
            if (this.current(job)) {
                job.phase = 'downloading';
                job.checking = undefined;
                this.publish(job);
            }
        }
    }

    /**
     * Step 1: wait until the window shows the site's own page (`clear`), or
     * a page on another site the paper's page led to (`elsewhere`). `gone`
     * when the window goes first.
     */
    private async waitForCheck(job: Job, window: CheckWindow, entry: PdfRecoveryItemSnapshot): Promise<'clear' | 'elsewhere' | 'gone'> {
        for (;;) {
            if (!this.current(job) || window.signal.aborted || entry.state !== 'waiting') return 'gone';
            if (window.looksClear()) return 'clear';
            if (window.landedElsewhere()) return 'elsewhere';
            await this.deps.delay(POLL_MS);
        }
    }

    /** Step 3: download the site's waiting papers in the window. False when it goes first. */
    private async downloadInWindow(job: Job, site: PdfRecoverySite, window: CheckWindow): Promise<boolean> {
        for (const entry of job.items) {
            if (entry.state !== 'waiting' || entry.siteHost !== site.host) continue;
            if (!this.current(job) || window.signal.aborted) return false;
            // Each paper has the window's full time, for a check it may show.
            window.keepOpen();
            const result = await this.download(job, site, entry, window);
            if (!this.current(job)) return false;
            if (result.status === 'added') {
                entry.attachmentKey = result.attachmentKey;
                this.setItem(job, entry, 'added');
                continue;
            }
            // Gone mid-download (the download may fail before the window says
            // so; asking for its browser tells), or the check it showed was
            // not passed: the paper waits.
            const browser = await window.browser();
            if (!downloading(entry)) continue;
            if (!browser || challenged(result)) {
                this.setItem(job, entry, 'waiting');
                return false;
            }
            if (result.status === 'unavailable') this.setItem(job, entry, 'failed');
            else this.fail(job, entry, result.reason);
        }
        return true;
    }

    /**
     * Download one paper, in the background or in `window`. One that got
     * through in the background opens the site to chat runs.
     */
    private async download(
        job: Job,
        site: PdfRecoverySite,
        entry: PdfRecoveryItemSnapshot,
        window?: CheckWindow,
    ): Promise<PdfRecoveryFetchResult> {
        const host = site.host;
        this.setItem(job, entry, 'downloading');
        return this.probe(site, async () => {
            const result = await this.fetchPaper(job, entry, 'publisher', signal =>
                this.deps.fetch(entry, site, signal, window ? { window } : undefined), window);
            if (!window && result.status === 'added' && result.downloaded) this.openUntil.set(host, this.deps.now() + SITE_OPEN_MS);
            return result;
        });
    }

    private async fetchPaper(
        job: Job,
        entry: PdfRecoveryItemSnapshot,
        route: FetchRoute,
        fetch: (signal: AbortSignal) => Promise<PdfRecoveryFetchResult>,
        window?: PageWindow,
    ): Promise<PdfRecoveryFetchResult> {
        const controller = new AbortController();
        const stop = () => controller.abort();
        this.active = { entry, controller };
        window?.signal.addEventListener('abort', stop, { once: true });
        try {
            if (window?.signal.aborted || !downloading(entry)) return { status: 'unavailable' };
            const result = await fetch(controller.signal);
            if (job.phase === 'cancelled' && result.status === 'added' && entry.state === 'waiting') {
                // Stop can race a write that Zotero has already committed.
                entry.attachmentKey = result.attachmentKey;
                this.setItem(job, entry, 'added');
            }
            if (downloading(entry) || (entry.state === 'added' && result.status === 'added')) job.ui?.result(entry, result, route);
            return downloading(entry) ? result : { status: 'unavailable' };
        } finally {
            window?.signal.removeEventListener('abort', stop);
            this.active = undefined;
            if (entry.state === 'failed') this.finishFetch(job, entry, true);
        }
    }

    private setChecking(job: Job, checking: PdfRecoveryCheckingSite): void {
        job.phase = 'checking';
        job.checking = checking;
        this.publish(job);
    }

    /** Whether the job may go on: not cancelled, same account, service up. */
    private current(job: Job): boolean {
        if (this.disposed || job.phase === 'cancelled' || this.jobs.get(job.key) !== job) return false;
        if (job.generation !== this.deps.generation()) {
            job.phase = 'cancelled';
            this.publish(job);
            return false;
        }
        return true;
    }

    /** Resolve the local item check before opening either kind of browser. */
    private pageReady(job: Job, entry: PdfRecoveryItemSnapshot, page: PageCheck): page is string {
        if (typeof page === 'string') return true;
        if (page && 'attachmentKey' in page) {
            entry.attachmentKey = page.attachmentKey;
            this.setItem(job, entry, 'added');
        } else if (page === null) {
            job.ui?.result(entry, { status: 'unavailable' });
            this.setItem(job, entry, 'failed');
        } else {
            job.ui?.result(entry, { status: 'failed', reason: page.reason, challenged: false });
            this.fail(job, entry);
        }
        return false;
    }

    /**
     * A paper its site did not give: on to its next site, where it waits,
     * else failed. A PDF that arrived but could not be saved is no reason to
     * spend one of the day's library requests.
     */
    private fail(job: Job, entry: PdfRecoveryItemSnapshot, reason?: string): void {
        const [next, ...rest] = (entry.fallbacks ?? [])
            .filter((copy) => reason !== 'not_saved' || copy.siteHost !== LIBRARY_TARGET_ID);
        if (!next) {
            this.setItem(job, entry, 'failed');
            return;
        }
        delete entry.pageUrl;
        delete entry.version;
        delete entry.fallbacks;
        Object.assign(entry, next, rest.length > 0 ? { fallbacks: rest } : {});
        this.setItem(job, entry, 'waiting');
    }

    private finishFetch(job: Job, item: PdfRecoveryItemSnapshot, cancelled: boolean) {
        const evidence = this.deps.finishFetch?.(item, cancelled);
        if (evidence && item.inRun) job.ui?.evidence?.(item, evidence);
    }

    private setItem(job: Job, entry: PdfRecoveryItemSnapshot, state: PdfRecoveryItemState): void {
        // Undo can settle a paper while a window or its download is still returning.
        if (entry.state === 'failed') return;
        entry.state = state;
        if (state === 'added') entry.addedAt = this.deps.now();
        if (state === 'added' || state === 'failed') this.finishFetch(job, entry, false);
        this.publish(job);
    }

    private finish(job: Job, phase: 'done' | 'interrupted'): void {
        if (job.phase === 'cancelled') return;
        job.phase = phase;
        this.publish(job);
    }

    private snapshot(job: Job): PdfRecoveryJobSnapshot {
        return {
            key: job.key,
            phase: job.phase,
            ...(job.queued && job.ui ? { queued: true } : {}),
            items: job.items.map((item) => ({ ...item })),
            ...(job.checking && job.phase === 'checking' ? { checking: { ...job.checking } } : {}),
            ...(job.signInTimedOut && job.phase !== 'checking' ? { signInTimedOut: true } : {}),
        };
    }

    private publish(job: Job): void {
        if (this.disposed || job.generation !== this.deps.generation() || this.jobs.get(job.key) !== job) return;
        try {
            const snapshot = this.snapshot(job);
            this.deps.publish(snapshot);
            job.ui?.update(snapshot);
        } catch (error) {
            logger(`pdfRecovery: publish failed: ${error}`, 2);
        }
    }
}

/**
 * The copies a card asked for, as the job keeps them: on a recovery site, a
 * page only if it leads there, once per site; the library, while one is
 * offered (connected, or reached through a VPN), as itself.
 */
function targetCopies(copies: PdfRecoverySiteCopy[], libraryOffered: boolean): PdfRecoverySiteCopy[] {
    const kept = new Map<string, PdfRecoverySiteCopy>();
    for (const copy of copies) {
        if (copy.siteHost === LIBRARY_TARGET_ID) {
            if (libraryOffered) kept.set(LIBRARY_TARGET_ID, { siteHost: LIBRARY_TARGET_ID });
            continue;
        }
        const site = pdfRecoverySite(copy.siteHost);
        if (!site || kept.has(site.host)) continue;
        kept.set(site.host, {
            siteHost: site.host,
            ...(copy.pageUrl && leadsToSite(site, copy.pageUrl) ? { pageUrl: copy.pageUrl } : {}),
            ...(typeof copy.version === 'string' && copy.version ? { version: copy.version } : {}),
        });
    }
    return [...kept.values()];
}
