/**
 * PDF recovery jobs, owned by the plugin realm (`addon.pdfRecovery`).
 *
 * Some open-access PDFs fail to download only because the publisher's site
 * (see `sites.ts`) asks a person to pass a check first. A job gets them, one
 * site after another. At each site it tries the first paper as it is: the
 * site may let it through. Only when the site blocks it does a window open
 * for the user to pass the check, and a download that goes through is what
 * shows the check was passed (the window only says when to try). Then the
 * site's other papers download one after another, the way the site's entry
 * says: through Zotero's resolvers, which reach a site in Zotero's challenge
 * table through its hidden browser, or through Beaver's own site download
 * (`siteBrowserSource`). A check the user does not finish leaves that site's
 * papers for later; the job goes on with the next site.
 *
 * A download that got through opens the site to the unattended downloads of
 * chat runs for a while (`SITE_OPEN_MS`). Every download from a site is
 * spaced out (`reserveSiteRequest`), or it starts refusing them.
 *
 * A job belongs to the plugin, not to a window: closing the sidebar does not
 * stop it. Jobs are keyed by the answer whose card started them and kept for
 * the session, so the card can show its receipt; nothing is persisted.
 * Progress is published through `addon.runtime`; nothing polls.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { ChallengeUrlSkipped, SiteBusySkipped } from '../../utils/pdfChallengeUrls';
import type { CheckWindow, CheckWindowEnd } from './checkWindow';
import { pdfRecoverySite, pdfRecoverySiteForUrl, type PdfRecoverySite } from './sites';

export const PDF_RECOVERY_CHANGED_EVENT = 'pdf-recovery:changed';

/** Longest an unattended download waits for its turn at a site before skipping it. */
export const MAX_PACING_WAIT_MS = 30_000;
/** How long a download that got through opens the site to chat runs' downloads. */
export const SITE_OPEN_MS = 2 * 60 * 60_000;
/** How often the check window is looked at. */
const POLL_MS = 500;
/** Least time between two tries while the check window looks clear. */
const RETRY_WHILE_CLEAR_MS = 10_000;
/**
 * Tries that may fail while the window shows the site's own page before the
 * check is taken to be passed and the paper failed for another reason: Zotero
 * reports a challenged download and a page without a PDF the same way.
 */
const FAILED_TRIES_WHILE_CLEAR = 2;

/** Where a job stands. `interrupted`: the check was not passed; `cancelled`: the user stopped it. */
export type PdfRecoveryPhase = 'checking' | 'downloading' | 'done' | 'interrupted' | 'cancelled';

export type PdfRecoveryItemState = 'waiting' | 'downloading' | 'added' | 'failed';

export interface PdfRecoveryItemRef {
    libraryId: number;
    itemKey: string;
}

/** A paper for a job, and the recovery site its PDF comes from. */
export interface PdfRecoveryJobItem extends PdfRecoveryItemRef {
    siteHost: string;
}

export interface PdfRecoveryItemSnapshot extends PdfRecoveryJobItem {
    state: PdfRecoveryItemState;
    /** The PDF's key once it is attached. */
    attachmentKey?: string;
    /** Asked for by the job's latest start; false for an earlier start's result kept in the receipt. */
    inRun: boolean;
}

/** The site whose check a job waits on, and its place among the job's sites. */
export interface PdfRecoveryCheckingSite {
    host: string;
    name: string;
    /** 1-based. */
    index: number;
    count: number;
}

export interface PdfRecoveryJobSnapshot {
    /** The card that started the job. */
    key: string;
    phase: PdfRecoveryPhase;
    items: PdfRecoveryItemSnapshot[];
    /** While `checking`: the site whose check the job waits on. */
    checking?: PdfRecoveryCheckingSite;
}

/** What one download did. */
export type PdfRecoveryFetchResult =
    /** The item has a PDF now; `downloaded` when this download saved it, not an earlier one. */
    | { status: 'added'; attachmentKey: string; downloaded: boolean }
    /** No PDF; `challenged` when the site's check stopped it. */
    | { status: 'failed'; challenged: boolean }
    /** The item is gone, or its library may no longer be written. */
    | { status: 'unavailable' };

export interface PdfRecoveryDeps {
    /** The account generation; a job ends when it changes. */
    generation(): number | undefined;
    /** The page the user passes the check on, for an item: its DOI link or URL. */
    checkUrl(item: PdfRecoveryItemRef): Promise<string | null>;
    openCheck(url: string, site: PdfRecoverySite): CheckWindow;
    /**
     * Get one paper's PDF. `signal` aborts when the service is disposed; a
     * failure resolves as `failed`. `turnTaken`: the caller already took the
     * site's turn for this download, so its requests do not wait for one.
     */
    fetch(item: PdfRecoveryItemRef, site: PdfRecoverySite, signal: AbortSignal, options?: { turnTaken?: boolean }): Promise<PdfRecoveryFetchResult>;
    publish(snapshot: PdfRecoveryJobSnapshot): void;
    now(): number;
    delay(ms: number): Promise<void>;
}

interface Job extends PdfRecoveryJobSnapshot {
    generation: number | undefined;
}

/** A site's open check window and the job that opened it. */
interface SiteCheck {
    job: Job;
    window: CheckWindow;
    /** Settles when the job stops waiting on the window. */
    finished: Promise<void>;
}

const challenged = (result: PdfRecoveryFetchResult) => result.status === 'failed' && result.challenged;

export class InstancePdfRecovery {
    private jobs = new Map<string, Job>();
    /** Site host → its open check window. One window per site. */
    private checks = new Map<string, SiteCheck>();
    private nextRequestAt = new Map<string, number>();
    /** Site host → until when chat runs' downloads may go there. */
    private openUntil = new Map<string, number>();
    /** Site host → job downloads in flight, which go there whether or not it is open. */
    private probing = new Map<string, number>();
    /** `libraryId-itemKey` → the recovery site whose check stopped its unattended download. */
    private blockedHosts = new Map<string, string>();
    /** Aborts the downloads in flight when the service is disposed. */
    private readonly abort = new AbortController();
    private disposed = false;

    constructor(private readonly deps: PdfRecoveryDeps) {}

    /** The job a card started, while the session keeps it. */
    job(key: string): PdfRecoveryJobSnapshot | null {
        const job = this.jobs.get(key);
        return job ? this.snapshot(job) : null;
    }

    /**
     * Start getting the PDFs of `items`, each from its recovery site: new
     * papers, or ones to try again. Papers on a site that is not one are left
     * out. The card's earlier papers that were added or failed keep their
     * place in the job, so its receipt keeps them; one it left waiting and
     * does not ask for again leaves the job. A job already running for `key`
     * is returned as it is.
     */
    start(key: string, items: PdfRecoveryJobItem[]): PdfRecoveryJobSnapshot | null {
        const refKey = (item: PdfRecoveryItemRef) => `${item.libraryId}-${item.itemKey}`;
        const wanted = new Map(items.flatMap((item) => {
            const site = pdfRecoverySite(item.siteHost);
            return site ? [[refKey(item), { libraryId: item.libraryId, itemKey: item.itemKey, siteHost: site.host, state: 'waiting' as const, inRun: true }]] : [];
        }));
        const earlier = this.jobs.get(key);
        const kept = earlier && earlier.generation === this.deps.generation() ? earlier.items : [];
        const merged: PdfRecoveryItemSnapshot[] = kept.flatMap((item): PdfRecoveryItemSnapshot[] => {
            const again = wanted.get(refKey(item));
            if (again) {
                wanted.delete(refKey(item));
                return [again];
            }
            return item.state === 'added' || item.state === 'failed' ? [{ ...item, inRun: false }] : [];
        });
        return this.launch(key, [...merged, ...wanted.values()]);
    }

    /** Stop a job that waits for a check. The card offers the papers again. */
    cancel(key: string): void {
        const job = this.jobs.get(key);
        if (!job || job.phase !== 'checking') return;
        const host = job.checking?.host;
        job.phase = 'cancelled';
        job.checking = undefined;
        // A try in flight ends with the job: its paper waits for the next offer.
        for (const item of job.items) if (item.state === 'downloading') item.state = 'waiting';
        this.publish(job);
        const check = host ? this.checks.get(host) : undefined;
        if (check?.job === job) check.window.close();
    }

    /** Bring the check window a job waits on to the front. */
    focus(key: string): void {
        const host = this.jobs.get(key)?.checking?.host;
        if (host) this.checks.get(host)?.window.focus();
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
        if (at > now) await this.deps.delay(at - now);
    }

    dispose(): void {
        this.disposed = true;
        this.abort.abort();
        for (const check of this.checks.values()) check.window.close();
        this.checks.clear();
        for (const job of this.jobs.values()) {
            if (job.phase === 'checking' || job.phase === 'downloading') job.phase = 'cancelled';
        }
    }

    private launch(key: string, items: PdfRecoveryItemSnapshot[]): PdfRecoveryJobSnapshot | null {
        const existing = this.jobs.get(key);
        if (existing && (existing.phase === 'checking' || existing.phase === 'downloading')) return this.snapshot(existing);
        if (this.disposed || !items.some((item) => item.state === 'waiting')) return null;
        const job: Job = { key, generation: this.deps.generation(), phase: 'downloading', items };
        this.jobs.set(key, job);
        this.publish(job);
        void this.run(job).catch((error) => {
            logger(`pdfRecovery: job ${key} failed: ${error}`, 1);
            for (const item of job.items) if (item.state !== 'added') item.state = 'failed';
            this.finish(job, 'done');
        });
        return this.snapshot(job);
    }

    private async run(job: Job): Promise<void> {
        // One site after another, in the order of their first paper.
        const hosts = [...new Set(job.items.filter((item) => item.state === 'waiting').map((item) => item.siteHost))];
        for (const [index, host] of hosts.entries()) {
            const site = pdfRecoverySite(host);
            if (site) await this.runSite(job, site, { index: index + 1, count: hosts.length });
            if (!this.current(job)) return;
        }
        // A check the user did not finish leaves its papers to be offered again.
        this.finish(job, job.items.some((item) => item.state === 'waiting') ? 'interrupted' : 'done');
    }

    /** Get one site's papers; a check the user does not finish leaves the rest waiting. */
    private async runSite(job: Job, site: PdfRecoverySite, place: { index: number; count: number }): Promise<void> {
        let checked = false;
        for (const entry of job.items) {
            if (entry.state !== 'waiting' || entry.siteHost !== site.host) continue;
            if (!this.current(job)) return;
            let result = await this.download(job, site, entry);
            if (!this.current(job)) return;
            if (challenged(result) && !checked) {
                // At most one window per site: its later papers rely on that
                // check. A paper it leaves behind is what Try again is for.
                checked = true;
                const passed = await this.check(job, site, entry, place);
                if (!passed) return;
                result = passed;
            }
            if (result.status === 'added') {
                entry.attachmentKey = result.attachmentKey;
                this.setItem(job, entry, 'added');
            } else {
                this.setItem(job, entry, 'failed');
            }
        }
    }

    /** Take the site's next turn without waiting for it: later downloads queue behind it. */
    private takeTurnNow(site: PdfRecoverySite): void {
        this.nextRequestAt.set(site.host, Math.max(this.deps.now(), this.nextRequestAt.get(site.host) ?? 0) + site.paceMs);
    }

    /** Download one paper; one that got through opens its site to chat runs. */
    private async download(
        job: Job,
        site: PdfRecoverySite,
        entry: PdfRecoveryItemSnapshot,
        options?: { turnTaken?: boolean },
    ): Promise<PdfRecoveryFetchResult> {
        const host = site.host;
        this.setItem(job, entry, 'downloading');
        this.probing.set(host, (this.probing.get(host) ?? 0) + 1);
        try {
            const result = await this.deps.fetch(entry, site, this.abort.signal, options);
            if (result.status === 'added' && result.downloaded) this.openUntil.set(host, this.deps.now() + SITE_OPEN_MS);
            return result;
        } finally {
            const left = (this.probing.get(host) ?? 1) - 1;
            if (left > 0) this.probing.set(host, left);
            else this.probing.delete(host);
        }
    }

    /**
     * Have the user pass the site's check, then download `entry` again. The
     * window only tells when to try: once its page looks like the site's own,
     * and again every few seconds while it does, and once more if the user
     * closes it. The first download the site lets through passes the check.
     * Returns that download's result, or null when the site's papers are left
     * here (the check was not finished) or the job ended.
     */
    private async check(
        job: Job,
        site: PdfRecoverySite,
        entry: PdfRecoveryItemSnapshot,
        place: { index: number; count: number },
    ): Promise<PdfRecoveryFetchResult | null> {
        this.waitForCheck(job, site, entry, place);
        let url: string | null = null;
        for (;;) {
            // Another job's window for this site: wait for it, then try again.
            const other = this.checks.get(site.host);
            if (other) {
                await other.finished;
                if (!this.current(job)) return null;
                const result = await this.download(job, site, entry);
                if (!this.current(job)) return null;
                if (!challenged(result)) return this.checkPassed(job, result);
                this.waitForCheck(job, site, entry, place);
                continue;
            }
            url ??= await this.deps.checkUrl(entry);
            if (!this.current(job)) return null;
            // The paper went away (deleted, or its library left the scope): skip it.
            if (!url) return this.checkPassed(job, { status: 'unavailable' });
            // Another job may have opened the window while the URL was looked up.
            if (!this.checks.has(site.host)) break;
        }

        const window = this.deps.openCheck(url, site);
        let release!: () => void;
        const check: SiteCheck = { job, window, finished: new Promise((resolve) => { release = resolve; }) };
        this.checks.set(site.host, check);
        let ended: CheckWindowEnd | null = null;
        void window.ended.then((end) => { ended = end; });
        try {
            let lastTry = -Infinity;
            let failedWhileClear = 0;
            for (;;) {
                await this.deps.delay(POLL_MS);
                if (!this.current(job)) return null;
                if (ended === 'timeout' || ended === 'done') {
                    return this.leaveSite(job);
                }
                const closed = ended === 'closed';
                if (!closed && (!window.looksClear() || this.deps.now() - lastTry < RETRY_WHILE_CLEAR_MS)) continue;
                lastTry = this.deps.now();
                // The try that shows whether the user just passed the check
                // goes at once, so the window closes promptly: one request
                // right after the user's own. It still takes the site's turn.
                this.takeTurnNow(site);
                const result = await this.download(job, site, entry, { turnTaken: true });
                if (!this.current(job)) return null;
                // While the window is open, only a download that got through
                // shows the check is passed: a rate limit or a network error
                // says nothing about it. Once the user closed the window, any
                // answer but the site's check moves on.
                if (result.status !== 'failed' || (closed && !result.challenged)) return this.checkPassed(job, result);
                // The user is through but the paper still fails: it is not the
                // check. A challenge that came back meanwhile starts the count over.
                failedWhileClear = window.looksClear() ? failedWhileClear + 1 : 0;
                if (!closed && failedWhileClear >= FAILED_TRIES_WHILE_CLEAR) return this.checkPassed(job, result);
                this.setItem(job, entry, 'waiting');
                if (closed) return this.leaveSite(job);
            }
        } finally {
            window.close();
            if (this.checks.get(site.host) === check) this.checks.delete(site.host);
            release();
        }
    }

    private waitForCheck(job: Job, site: PdfRecoverySite, entry: PdfRecoveryItemSnapshot, place: { index: number; count: number }): void {
        entry.state = 'waiting';
        job.phase = 'checking';
        job.checking = { host: site.host, name: site.name, ...place };
        this.publish(job);
    }

    private checkPassed(job: Job, result: PdfRecoveryFetchResult): PdfRecoveryFetchResult {
        job.phase = 'downloading';
        job.checking = undefined;
        this.publish(job);
        return result;
    }

    /** The site's check was not finished: its papers wait for the card's next offer; the job goes on. */
    private leaveSite(job: Job): null {
        job.phase = 'downloading';
        job.checking = undefined;
        this.publish(job);
        return null;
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

    private setItem(job: Job, entry: PdfRecoveryItemSnapshot, state: PdfRecoveryItemState): void {
        entry.state = state;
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
            items: job.items.map((item) => ({ ...item })),
            ...(job.checking && job.phase === 'checking' ? { checking: { ...job.checking } } : {}),
        };
    }

    private publish(job: Job): void {
        if (this.disposed) return;
        try {
            this.deps.publish(this.snapshot(job));
        } catch (error) {
            logger(`pdfRecovery: publish failed: ${error}`, 2);
        }
    }
}
