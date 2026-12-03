/**
 * The user's library as a source of paywalled PDFs, owned by the plugin
 * realm (`addon.pdfRecovery.library`).
 *
 * Every library page loads in one cookie container of its own
 * (`LIBRARY_USER_CONTEXT_ID`), so the sign-in serves only what the user
 * asked for: Zotero's requests, its resolvers and Beaver's other downloads
 * stay in the default store and never see it.
 *
 * One queue runs one library browser at a time across Beaver: the paper
 * attempts of imports and recovery jobs, and the sign-in windows. Imports
 * fetch their PDFs in parallel; each library attempt waits its turn here.
 * A paper does not queue while the library needs a sign-in (or one is under
 * way): it ends at once as `needs_sign_in`, and an attempt that reaches the
 * sign-in ends every paper still waiting the same way. So a sign-in window,
 * which holds the queue for minutes, never has papers waiting behind it.
 *
 * The library link and the institution never leave the computer and are
 * never logged.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { CheckWindow } from '../checkWindow';
import { isCheckPage } from '../pageResponses';
import { hostOf, isOpenAthensHost, type RedirectChain } from './chain';
import { libraryArticleLink } from './link';
import {
    LIBRARY_DAILY_LIMIT,
    LIBRARY_RUN_LIMIT,
    type LibraryAccessSnapshot,
    type LibraryFailure,
    type LibraryItemOutcome,
    type LibraryState,
} from './types';

/**
 * The article a sign-in window opens on: open access at a large publisher
 * that OpenAthens libraries generally configure (Springer Nature).
 */
export const LIBRARY_TEST_DOI = '10.1038/s41586-020-2649-2';

/** The library's cookie container. Zotero's own containers start at a random number between 100,000 and 200,000. */
export const LIBRARY_USER_CONTEXT_ID = 4_000_001;
/** Each publisher's library attempts are spaced at least this far apart. */
export const LIBRARY_PACE_MS = 8_000;
/** A paper's library attempt, from its turn. */
export const LIBRARY_ATTEMPT_BUDGET_MS = 30_000;
/** How long a sign-in window waits without a new page. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** How long the page after the return must stay put for the sign-in to count as complete. */
const SIGNED_IN_QUIET_MS = 1_000;
/** How long a page outside OpenAthens must stay put before a sign-in counts as unconfirmed. */
const UNCONFIRMED_QUIET_MS = 3_000;
const POLL_MS = 500;

/** What a library attempt in a browser found. */
export type LibraryAttemptResult =
    | { status: 'pdf'; bytes: Uint8Array; url: string; host: string | null }
    | { status: 'failed'; reason: Exclude<LibraryFailure, 'library_limit'>; host: string | null };

/** What a paper's library fetch came to. `host` is the publisher's, never a library or sign-in host. */
export type LibraryFetchResult =
    | { status: 'pdf'; bytes: Uint8Array; url: string; host: string | null }
    | { status: 'failed'; reason: LibraryFailure; host: string | null }
    | { status: 'cancelled' };

/** A window in the library's container, and the redirect chain its pages made. */
export interface LibraryWindow {
    window: CheckWindow;
    chain: RedirectChain;
}

/** How a sign-in window ended. */
export type SignInOutcome = 'signed_in' | 'unconfirmed' | 'closed' | 'timed_out';

export interface LibraryAttemptInput {
    prefix: string;
    doi: string;
    /** The base domain of the DOI's registered target, for article recognition. */
    targetBase: string | null;
    signal: AbortSignal;
    /** Whether the attempt may still navigate: same link, and the paper still allowed to leave the computer. */
    mayLoad(): boolean;
}

/** The library link as saved: `confirmed` once a sign-in through it was. */
export interface LibraryConfig {
    prefix: string;
    name: string;
    confirmed: boolean;
}

export interface LibraryAccessDeps {
    /** The saved library link, if any. */
    config(): LibraryConfig | null;
    saveConfig(config: LibraryConfig | null): void;
    /** One paper's attempt in a hidden browser in the library's container. */
    attempt(input: LibraryAttemptInput): Promise<LibraryAttemptResult>;
    /** The base domain of a DOI's registered target, from doi.org's handle API. */
    targetBase(doi: string): Promise<string | null>;
    /** Open a window in the library's container on `url`. */
    openWindow(url: string): LibraryWindow;
    /** Remove everything the library's container holds: its cookies, and with them the sign-in. */
    clearContainer(): void;
    /** The day's attempt count, as stored. */
    readDaily(): { date: string; count: number } | null;
    writeDaily(value: { date: string; count: number }): void;
    /** Today's local date (`YYYY-MM-DD`). */
    today(): string;
    publish(snapshot: LibraryAccessSnapshot): void;
    now(): number;
    delay(ms: number): Promise<void>;
}

/** Who a paper's fetch is for. */
export interface LibraryFetchOptions {
    doi: string;
    /** A click on the card: it doesn't count toward the run's limit. */
    attended: boolean;
    /** The run whose import asked, for its limit. */
    runId?: string;
    signal: AbortSignal;
    /**
     * Throws once the paper's DOI may no longer leave the computer: its
     * Zotero library excluded, or the account changed. Checked before the DOI
     * lookup and again when its turn comes.
     */
    assertAccess?: () => void;
}

interface Waiting {
    key: string;
    done: boolean;
    resolve(result: LibraryFetchResult): void;
}

const refKey = (ref: { libraryId: number; itemKey: string }) => `${ref.libraryId}-${ref.itemKey}`;

export class LibraryAccess {
    private libraryState: LibraryState = 'unknown';
    /** A sign-in window is open: papers don't queue behind it. */
    private signingIn = false;
    /** Settles when the latest queued turn ends. */
    private turn: Promise<void> = Promise.resolve();
    private waiting: Waiting[] = [];
    private running: string | null = null;
    private outcomes = new Map<string, LibraryItemOutcome>();
    private runCounts = new Map<string, number>();
    /** Base domain → when its next attempt may start. */
    private nextAt = new Map<string, number>();
    /** The library's window, while one is open. */
    private window: LibraryWindow | null = null;
    private disposed = false;
    /** Changes when the link is connected or disconnected: an attempt under the previous link ends unused. */
    private session = 0;
    /** The running attempt, aborted by a (dis)connect. */
    private active: AbortController | null = null;

    constructor(private readonly deps: LibraryAccessDeps) {}

    /** Whether a library is connected: its link saved and a sign-in through it confirmed. */
    connected(): boolean {
        return !this.disposed && !!this.deps.config()?.confirmed;
    }

    name(): string | null {
        return this.deps.config()?.name ?? null;
    }

    /** The paper's link through the connected library. */
    articleLink(doi: string): string | null {
        const config = this.deps.config();
        return config?.confirmed ? libraryArticleLink(config.prefix, doi) : null;
    }

    /** The test article's link through the library, where a sign-in window opens. */
    signInLink(): string | null {
        return this.articleLink(LIBRARY_TEST_DOI);
    }

    state(): LibraryState {
        return this.libraryState;
    }

    /** A paper's last library outcome this session. The daily limit lasts only the day it was reached. */
    outcome(ref: { libraryId: number; itemKey: string }): LibraryItemOutcome | undefined {
        return this.current(this.outcomes.get(refKey(ref)));
    }

    private current(outcome: LibraryItemOutcome | undefined): LibraryItemOutcome | undefined {
        return outcome === 'daily_limit' && !this.dailyLimitReached() ? undefined : outcome;
    }

    snapshot(): LibraryAccessSnapshot {
        return {
            connected: this.connected(),
            name: this.name(),
            state: this.libraryState,
            waiting: this.waiting.map((entry) => entry.key),
            running: this.running,
            outcomes: Object.fromEntries([...this.outcomes].filter(([, outcome]) => this.current(outcome))),
            dailyLimitReached: this.dailyLimitReached(),
        };
    }

    /** Whether today's attempts reached the daily limit. */
    dailyLimitReached(): boolean {
        return this.dailyCount() >= LIBRARY_DAILY_LIMIT;
    }

    /**
     * Get a paper's PDF through the library, in its turn. Ends at once, without
     * queueing, while the library needs a sign-in or a limit is reached.
     */
    async fetch(ref: { libraryId: number; itemKey: string }, options: LibraryFetchOptions): Promise<LibraryFetchResult> {
        const key = refKey(ref);
        const refused = this.refusal(options);
        if (refused) return this.refuse(key, refused);
        if (!this.allowed(options)) return { status: 'cancelled' };
        let targetBase: string | null = null;
        try {
            targetBase = await this.deps.targetBase(options.doi);
        } catch { /* recognised by its DOI alone */ }
        if (options.signal.aborted) return { status: 'cancelled' };
        const refusedLater = this.refusal(options);
        if (refusedLater) return this.refuse(key, refusedLater);

        return new Promise<LibraryFetchResult>((resolve) => {
            const cancel = () => this.settle(entry, { status: 'cancelled' });
            const entry: Waiting = {
                key,
                done: false,
                resolve: (result) => {
                    options.signal.removeEventListener('abort', cancel);
                    resolve(result);
                },
            };
            this.waiting.push(entry);
            this.publish();
            options.signal.addEventListener('abort', cancel, { once: true });
            void this.exclusive(async () => {
                this.waiting = this.waiting.filter((other) => other !== entry);
                if (entry.done) return;
                this.running = key;
                this.publish();
                try {
                    this.settle(entry, await this.attemptAtTurn(options, targetBase, this.deps.attempt, true));
                } finally {
                    this.running = null;
                    this.publish();
                }
            });
        });
    }

    /**
     * A paper's attempt in the caller's turn (`exclusive`), in `browse`: the
     * library's window, where the user can pass a check, so with no budget of
     * its own. Admitted, counted and paced like a queued attempt; a click, so
     * not counted toward a run's limit.
     */
    async attemptHere(
        ref: { libraryId: number; itemKey: string },
        options: Omit<LibraryFetchOptions, 'attended' | 'runId'>,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
    ): Promise<LibraryFetchResult> {
        const key = refKey(ref);
        if (!this.allowed(options)) return { status: 'cancelled' };
        let targetBase: string | null = null;
        try {
            targetBase = await this.deps.targetBase(options.doi);
        } catch { /* recognised by its DOI alone */ }
        const result = await this.attemptAtTurn({ ...options, attended: true }, targetBase, browse, false);
        if (result.status === 'pdf') this.outcomes.set(key, 'added');
        this.record(key, result);
        this.publish();
        return result;
    }

    /** Run `task` in the queue's next turn: one library browser at a time. */
    exclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.turn.then(task);
        this.turn = run.then(() => undefined, (error) => {
            logger(`libraryAccess: a queued task failed: ${error}`, 1);
        });
        return run;
    }

    /**
     * Stop papers from queueing: a sign-in is about to hold the queue. Papers
     * already waiting end as `needs_sign_in`. Ends when `signInHere` does.
     */
    holdForSignIn(): void {
        this.signingIn = true;
        this.endWaiting('needs_sign_in');
        this.publish();
    }

    /** Let papers queue again after `holdForSignIn`, when no sign-in followed. */
    releaseSignIn(): void {
        if (!this.signingIn) return;
        this.signingIn = false;
        this.publish();
    }

    /**
     * Sign in through the library in a window on `url`, in the caller's turn
     * (`exclusive`). Waits until the sign-in completes, the user closes the
     * window, or its time runs out. The window stays open after a sign-in,
     * for the caller to use and close; otherwise it is closed.
     */
    async signInHere(url: string): Promise<{ outcome: SignInOutcome; window: LibraryWindow | null }> {
        this.holdForSignIn();
        let opened: LibraryWindow | null = null;
        try {
            opened = this.openWindow(url);
            const outcome = await this.waitForSignIn(opened);
            if (outcome === 'signed_in') this.setState('live');
            // The article loaded without a sign-in: the next attempt finds out.
            else if (outcome === 'unconfirmed' && this.libraryState === 'needs_sign_in') this.setState('unknown');
            if (outcome !== 'signed_in') opened.window.close();
            return { outcome, window: outcome === 'signed_in' ? opened : null };
        } catch (error) {
            opened?.window.close();
            throw error;
        } finally {
            this.signingIn = false;
            this.publish();
        }
    }

    /** Sign in through the library in a window on `url`, in the queue's next turn; the window closes when it ends. */
    signIn(url: string): Promise<SignInOutcome> {
        this.holdForSignIn();
        return this.exclusive(async () => {
            const { outcome, window } = await this.signInHere(url);
            window?.window.close();
            return outcome;
        });
    }

    /**
     * Connect a library link: save it, clear the container, so a leftover
     * publisher session can't let the chain skip OpenAthens, then sign in on
     * the test article. The link counts as connected once that sign-in went
     * through OpenAthens; otherwise it stays saved, not connected.
     */
    async connect(prefix: string, name: string): Promise<SignInOutcome> {
        this.endSession();
        this.endWaiting(null);
        this.deps.saveConfig({ prefix, name, confirmed: false });
        this.deps.clearContainer();
        this.outcomes.clear();
        this.setState('unknown');
        const outcome = await this.signIn(libraryArticleLink(prefix, LIBRARY_TEST_DOI));
        const saved = this.deps.config();
        if (outcome === 'signed_in' && saved?.prefix === prefix) this.deps.saveConfig({ ...saved, confirmed: true });
        this.publish();
        return outcome;
    }

    /** Rename the connected library. */
    rename(name: string): void {
        const saved = this.deps.config();
        if (saved && name.trim()) this.deps.saveConfig({ ...saved, name: name.trim() });
        this.publish();
    }

    /** Open the library's window on `url`, in the caller's turn (`exclusive`). */
    openWindow(url: string): LibraryWindow {
        this.window = this.deps.openWindow(url);
        return this.window;
    }

    /** Close the library's window, if one is open. */
    closeWindow(): void {
        this.window?.window.close();
    }

    /** Bring the library's window to the front. */
    focusWindow(): void {
        this.window?.window.focus();
    }

    /** Disconnect: remove the link, close the library's window, forget the session and clear the container. */
    disconnect(): void {
        this.endSession();
        this.window?.window.close();
        this.window = null;
        this.endWaiting(null);
        this.deps.saveConfig(null);
        this.deps.clearContainer();
        this.outcomes.clear();
        this.libraryState = 'unknown';
        this.publish();
    }

    dispose(): void {
        this.disposed = true;
        this.endSession();
        this.window?.window.close();
        this.endWaiting(null);
    }

    /** End the running attempt: the link it used is gone. */
    private endSession(): void {
        this.session += 1;
        this.active?.abort();
    }

    private setState(state: LibraryState): void {
        this.libraryState = state;
        if (state === 'needs_sign_in') this.endWaiting('needs_sign_in');
        this.publish();
    }

    /** Whether the paper may still leave the computer: its Zotero library searchable, the account the same. */
    private allowed(options: Pick<LibraryFetchOptions, 'assertAccess'>): boolean {
        try {
            options.assertAccess?.();
            return true;
        } catch {
            return false;
        }
    }

    /** Why a paper can't have an attempt now, if it can't. */
    private refusal(options: LibraryFetchOptions): LibraryFetchResult | null {
        if (!this.connected()) return { status: 'cancelled' };
        if (this.libraryState === 'needs_sign_in' || this.signingIn) return { status: 'failed', reason: 'needs_sign_in', host: null };
        if (this.dailyLimitReached() || (!options.attended && !!options.runId && (this.runCounts.get(options.runId) ?? 0) >= LIBRARY_RUN_LIMIT)) {
            return { status: 'failed', reason: 'library_limit', host: null };
        }
        return null;
    }

    /** One attempt in `browse`, within `LIBRARY_ATTEMPT_BUDGET_MS` when `budgeted`. */
    private async attemptAtTurn(
        options: LibraryFetchOptions,
        targetBase: string | null,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
        budgeted: boolean,
    ): Promise<LibraryFetchResult> {
        if (options.signal.aborted) return { status: 'cancelled' };
        const refused = this.refusal(options);
        if (refused) return refused;
        const config = this.deps.config();
        if (!config?.confirmed) return { status: 'cancelled' };
        const session = this.session;
        // Spaced per publisher, or it starts refusing them.
        const pace = targetBase ?? '';
        const wait = (this.nextAt.get(pace) ?? 0) - this.deps.now();
        if (wait > 0) await this.deps.delay(wait);
        if (options.signal.aborted || session !== this.session || !this.allowed(options)) return { status: 'cancelled' };
        if (!options.attended && options.runId) this.runCounts.set(options.runId, (this.runCounts.get(options.runId) ?? 0) + 1);
        this.deps.writeDaily({ date: this.deps.today(), count: this.dailyCount() + 1 });

        const budget = new AbortController();
        this.active = budget;
        const stop = () => budget.abort();
        options.signal.addEventListener('abort', stop, { once: true });
        let expired = false;
        if (budgeted) {
            void this.deps.delay(LIBRARY_ATTEMPT_BUDGET_MS).then(() => {
                expired = true;
                budget.abort();
            });
        }
        try {
            const mayLoad = () => !budget.signal.aborted && session === this.session && this.allowed(options);
            const result = await browse({ prefix: config.prefix, doi: options.doi, targetBase, signal: budget.signal, mayLoad });
            if (session !== this.session) {
                // Its pages may have set cookies after the container was cleared.
                this.deps.clearContainer();
                return { status: 'cancelled' };
            }
            if (options.signal.aborted || !this.allowed(options)) return { status: 'cancelled' };
            if (result.status === 'pdf') {
                this.setState('live');
                return result;
            }
            if (result.reason === 'needs_sign_in') this.setState('needs_sign_in');
            // A check still up when time ran out is one the window can pass.
            return expired && result.reason !== 'needs_sign_in' && result.reason !== 'needs_check' ? { ...result, reason: 'no_pdf' } : result;
        } catch (error) {
            if (session !== this.session) this.deps.clearContainer();
            if (options.signal.aborted || session !== this.session) return { status: 'cancelled' };
            logger(`libraryAccess: attempt failed: ${error instanceof Error ? error.name : 'error'}`, 2);
            return { status: 'failed', reason: 'no_pdf', host: null };
        } finally {
            if (this.active === budget) this.active = null;
            this.nextAt.set(pace, this.deps.now() + LIBRARY_PACE_MS);
            options.signal.removeEventListener('abort', stop);
            budget.abort();
        }
    }

    /** Wait for a sign-in window to reach the publisher again through OpenAthens. */
    private async waitForSignIn({ window, chain }: LibraryWindow): Promise<SignInOutcome> {
        for (;;) {
            if (window.signal.aborted) return window.endedBy() === 'timeout' ? 'timed_out' : 'closed';
            const quiet = window.quietFor();
            if (chain.enteredOpenAthens && chain.phase === 'returned' && quiet >= SIGNED_IN_QUIET_MS) return 'signed_in';
            const host = hostOf(window.location());
            if (!chain.enteredOpenAthens && host && !isOpenAthensHost(host) && quiet >= UNCONFIRMED_QUIET_MS
                && !isCheckPage(window.lastResponse(), window.location(), window.title())) {
                return 'unconfirmed';
            }
            await this.deps.delay(POLL_MS);
        }
    }

    /** Note a failed paper's outcome; the caller publishes. */
    private record(key: string, result: LibraryFetchResult): LibraryFetchResult {
        if (result.status === 'failed') {
            this.outcomes.set(key, result.reason === 'library_limit' && this.dailyLimitReached() ? 'daily_limit' : result.reason);
        }
        return result;
    }

    private refuse(key: string, result: LibraryFetchResult): LibraryFetchResult {
        this.record(key, result);
        this.publish();
        return result;
    }

    private settle(entry: Waiting, result: LibraryFetchResult): void {
        if (entry.done) return;
        entry.done = true;
        this.waiting = this.waiting.filter((other) => other !== entry);
        if (result.status === 'pdf') this.outcomes.set(entry.key, 'added');
        this.record(entry.key, result);
        this.publish();
        entry.resolve(result);
    }

    /** End every paper still waiting: as `reason`, or cancelled. */
    private endWaiting(reason: 'needs_sign_in' | null): void {
        for (const entry of [...this.waiting]) {
            this.settle(entry, reason ? { status: 'failed', reason, host: null } : { status: 'cancelled' });
        }
    }

    private dailyCount(): number {
        const stored = this.deps.readDaily();
        return stored && stored.date === this.deps.today() ? stored.count : 0;
    }

    private publish(): void {
        if (this.disposed) return;
        try {
            this.deps.publish(this.snapshot());
        } catch (error) {
            logger(`libraryAccess: publish failed: ${error}`, 2);
        }
    }
}
