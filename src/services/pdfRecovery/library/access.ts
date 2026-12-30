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
 * A required library sign-in, an explicit sign-in window or a paper signing
 * in through SAML ends waiting and incoming imports as `needs_sign_in`.
 * A proxy can pass through sign-in automatically, so imports keep their
 * turns unless the attempt reports that the library needs a sign-in.
 *
 * A university sign-in (SAML) has a session per publisher: an unattended
 * attempt that reaches the university's sign-in leaves that publisher to the
 * library's window for the session, while papers at other publishers still
 * try their own sessions. A publisher's direct link always starts its sign-in
 * at the university, so once a publisher gave a PDF this session, unattended
 * attempts there open the article itself, in the publisher's own session, and
 * retry through sign-in on signs of a lapsed session. A publisher that isn't set up for the sign-in, or
 * one Beaver has no direct link for, ends its papers at once, untried. So does, for the session,
 * a publisher the university's sign-in turned away.
 *
 * Only the chosen method syncs. Sign-in confirmation and cookies stay local.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { LibrarySettings } from './settings';
import type { LibraryWindowHandle } from './panel';
import { isCheckPage } from '../pageResponses';
import { isCheckPageHtml, isElsevierSignInError, isOpenAthensAccessDenied, isSignInForm, libraryPageType } from './article';
import { hostOf, isRedirectorRefusal, libraryGateway, type LibraryGateway, type RedirectChain } from './chain';
import { libraryLinkKind, libraryPaperLink, type LibraryLinkKind } from './link';
import type { LibraryAttemptOptions, LibraryStepDetails } from './attempt';
import {
    canTryPapers,
    type ConnectFailure,
    LIBRARY_DAILY_LIMIT,
    LIBRARY_RUN_LIMIT,
    type LibraryAccessSnapshot,
    type LibraryActivity,
    type LibraryFailure,
    type LibraryFailureDetail,
    type LibraryPage,
    type LibraryItemOutcome,
    type LibraryKind,
    type LibraryResult,
    type LibrarySession,
    type LibraryState,
    type LibraryStep,
    type SignInOutcome,
    type SignInTrial,
} from './types';

/**
 * The article a sign-in window opens on: open access at a large publisher
 * that libraries generally configure (Springer Nature).
 */
export const LIBRARY_TEST_DOI = '10.1038/s41586-020-2649-2';
/** The test article's registered address, which an EZproxy server is given instead of its DOI link. */
export const LIBRARY_TEST_URL = 'https://www.nature.com/articles/s41586-020-2649-2';
/** Another open-access test article, at Oxford University Press, whose sign-in starts without a bot check. */
export const LIBRARY_FALLBACK_TEST_DOI = '10.1093/nar/gkaa1100';
export const LIBRARY_FALLBACK_TEST_URL = 'https://academic.oup.com/nar/article/49/D1/D480/6006196';
/** And at Elsevier, which university sign-in hubs accept more often than Oxford University Press. */
export const LIBRARY_ELSEVIER_TEST_DOI = '10.1016/j.cell.2020.02.052';
export const LIBRARY_ELSEVIER_TEST_URL = 'https://www.sciencedirect.com/science/article/pii/S0092867420302294';

type SignInPage = Omit<SignInTrial, 'publisher' | 'outcome'>;

const ELSEVIER_SIGN_IN_HOST = 'id.elsevier.com';

interface TestArticle { publisher: SignInTrial['publisher']; doi: string; url: string }
const SPRINGER_TEST: TestArticle = { publisher: 'springer', doi: LIBRARY_TEST_DOI, url: LIBRARY_TEST_URL };
const ELSEVIER_TEST: TestArticle = { publisher: 'elsevier', doi: LIBRARY_ELSEVIER_TEST_DOI, url: LIBRARY_ELSEVIER_TEST_URL };
const OUP_TEST: TestArticle = { publisher: 'oup', doi: LIBRARY_FALLBACK_TEST_DOI, url: LIBRARY_FALLBACK_TEST_URL };

/**
 * The articles Connect tries in turn, and the outcomes after which it goes on
 * to the next. A library link reaches every publisher through one service, so
 * only an outage at the first publisher leaves it untested. A university
 * sign-in is set up with each publisher separately: one that doesn't work
 * says nothing about the others.
 */
function connectTests(kind: LibraryLinkKind): { articles: TestArticle[]; goOn: ReadonlySet<SignInOutcome> } {
    return kind === 'saml'
        ? { articles: [SPRINGER_TEST, ELSEVIER_TEST, OUP_TEST], goOn: new Set(['publisher_down', 'refused', 'unconfirmed', 'return_failed']) }
        : { articles: [SPRINGER_TEST, OUP_TEST], goOn: new Set(['publisher_down']) };
}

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
/** How long a page the link reached without the sign-in service must stay put before a sign-in counts as unconfirmed. */
const UNCONFIRMED_QUIET_MS = 3_000;
/** The same for a university sign-in, whose publisher's hand-off can take many seconds to reach the university. */
const SAML_UNCONFIRMED_QUIET_MS = 15_000;
const POLL_MS = 500;

/** What a library attempt in a browser found. */
export type LibraryAttemptResult<Reason extends LibraryFailure = Exclude<LibraryFailure, 'library_limit'>> =
    | { status: 'pdf'; bytes: Uint8Array; url: string; host: string | null; httpStatus?: number }
    | {
        status: 'failed';
        reason: Reason;
        host: string | null;
        detail?: LibraryFailureDetail;
        httpStatus?: number;
        /** The observed page type and its local-only, redacted address. */
        page?: LibraryPage;
    };

/** What a paper's library fetch came to. `host` is the publisher's, never a library or sign-in host. */
export type LibraryFetchResult = LibraryAttemptResult<LibraryFailure> | { status: 'cancelled' };

/** A window in the library's container, and the redirect chain its pages made. */
export interface LibraryWindow {
    window: LibraryWindowHandle;
    chain: RedirectChain;
}

export interface LibraryAttemptInput extends Omit<LibraryAttemptOptions, 'userContextId'> {
    /** Report a step the attempt observes, for the library's window. */
    onStep(step: LibraryStep, details: LibraryStepDetails): void;
}

/** A test article, including localized paths and tracking parameters on the return. */
export function isLibraryTestArticle(url: string): boolean {
    const page = url.split(/[?#]/)[0].replace(/\/$/, '');
    return page === LIBRARY_FALLBACK_TEST_URL || page === LIBRARY_ELSEVIER_TEST_URL
        || page.replace(/^(https:\/\/www\.nature\.com)\/[a-z]{2}(-[a-z]{2})?\//i, '$1/') === LIBRARY_TEST_URL;
}

/** Connect waits for the test article after the university hand-off. PDF access is a separate question. */
function samlSignInOutcome(window: LibraryWindowHandle, chain: RedirectChain, quiet: number): SignInOutcome | null {
    if (quiet < SIGNED_IN_QUIET_MS || (chain.phase === 'idp' && !chain.refusedSignIn)) return null;
    const response = window.lastResponse();
    if (!response || response.file || (response.status >= 300 && response.status < 400)) return null;
    // A response can arrive while the previous page is still visible.
    const location = window.location();
    const page = response.url.split(/[?#]/)[0];
    if (page !== location.split(/[?#]/)[0] || isCheckPage(response, location, window.title())) return null;
    // The university's sign-in turned the test article's publisher away: no sign-in follows.
    if (chain.refusedSignIn) return 'refused';
    if (chain.signedIn && isLibraryTestArticle(page)) return 'signed_in';
    // A successful intermediate page may need the user to review consent.
    if (chain.reachedIdp) return response.status >= 400 || hostOf(page) === ELSEVIER_SIGN_IN_HOST ? 'return_failed' : null;
    if (response.status >= 500 && quiet >= UNCONFIRMED_QUIET_MS) return 'publisher_down';
    return quiet >= SAML_UNCONFIRMED_QUIET_MS ? 'unconfirmed' : null;
}

/**
 * Whether the page itself bears out what its address and status suggest.
 * Elsevier can answer with status 200 throughout: at the article's own address
 * while it still forwards the browser, and on its sign-in host both while it
 * hands over and when it can't use the university's sign-in.
 */
function pageConfirms(outcome: SignInOutcome, status: number, url: string, html: string, chain: RedirectChain): boolean {
    if (status >= 400) return true;
    const host = hostOf(url);
    if (outcome === 'signed_in' && host === hostOf(ELSEVIER_TEST.url)) {
        return libraryPageType({ url, html, doi: ELSEVIER_TEST.doi }, 'sciencedirect.com', chain.gateway) === 'article';
    }
    if (outcome === 'return_failed' && host === ELSEVIER_SIGN_IN_HOST) return isElsevierSignInError(html);
    return true;
}

/**
 * The library as saved: its kind, and for a link kind, the link, `confirmed`
 * once a sign-in through it was. A VPN has no link (`prefix` is empty) and
 * is never confirmed: Beaver makes no attempts through it.
 */
export interface LibraryConfig {
    kind: LibraryKind;
    prefix: string;
    name: string;
    confirmed: boolean;
}

export interface LibraryAccessDeps {
    /** The saved library link, if any. */
    config(): LibraryConfig | null;
    saveConfig(config: LibraryConfig | null): void;
    /** One paper's attempt in the library's window, where it needs nothing from the user. */
    attempt(input: LibraryAttemptInput): Promise<LibraryAttemptResult>;
    /** The base domain of a DOI's registered target, from doi.org's handle API. */
    targetBase(doi: string): Promise<string | null>;
    /** The DOI's registered target, once `targetBase` has looked it up; null when not known. */
    targetUrl?(doi: string): string | null;
    /** Open the library's window for the user on `url`, reading its chain through `gateway`. */
    openWindow(url: string, gateway: LibraryGateway): LibraryWindow;
    /** Close the library's window, whoever holds it. */
    closeAllWindows(): void;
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
    /** The paper's title, for the library's window. */
    title?: string | null;
    /** The run whose import asked, for its limit; none for a click on the card. */
    runId?: string;
    signal: AbortSignal;
    /**
     * Throws once the paper's DOI may no longer leave the computer: its
     * Zotero library excluded, or the account changed. Checked before the DOI
     * lookup and again when its turn comes.
     */
    assertAccess?: () => void;
    /** The DOI target, even if sign-in prevents reaching the article. */
    onPublisher?: (host: string) => void;
    /** Called only when the library browser is actually tried, after admission and pacing. */
    onRequest?: () => void;
    /** A warm publisher session failed and the library link will be tried next. */
    onFallback?: (failure: Extract<LibraryAttemptResult, { status: 'failed' }>) => void;
}

/** When to retry through the sign-in link after opening the article in a publisher session. */
const SIGN_IN_FALLBACK_DETAILS: ReadonlySet<LibraryFailureDetail> = new Set<LibraryFailureDetail>([
    'publisher_sign_in', 'other_article', 'off_publisher', 'pdf_link_not_pdf',
]);

/** A paper's link through the library (`libraryPaperLink`). */
type PaperLink = NonNullable<ReturnType<typeof libraryPaperLink>>;

/**
 * Which sign-in session a university sign-in's paper uses: its publisher's
 * site on the article's host (Springer Link and nature.com keep separate
 * sessions behind one sign-in). Pacing and "not set up" stay per publisher.
 */
const sessionKey = (link: PaperLink): string => `${link.site ?? ''}|${link.article ? hostOf(link.article) ?? '' : ''}`;

interface Waiting {
    key: string;
    doi: string;
    done: boolean;
    resolve(result: LibraryFetchResult): void;
}

const refKey = (ref: { libraryId: number; itemKey: string }) => `${ref.libraryId}-${ref.itemKey}`;
const TEST_KEY = 'library-test';

export class LibraryAccess {
    private libraryState: LibraryState = 'unknown';
    /** A queued or open sign-in blocks unattended fetches until its own turn ends. */
    private readonly signInHolds = new Set<symbol>();
    /** Settles when the latest queued turn ends. */
    private turn: Promise<void> = Promise.resolve();
    private waiting: Waiting[] = [];
    private running: string | null = null;
    private outcomes = new Map<string, LibraryItemOutcome>();
    /** What ended each failed paper's last attempt, when the attempt knows. */
    private details = new Map<string, LibraryFailureDetail>();
    private runCounts = new Map<string, number>();
    /** Base domain → when its next attempt may start. */
    private nextAt = new Map<string, number>();
    /**
     * Base domains whose check (or consent page) stopped an unattended attempt this
     * session: their papers go to the library's window without another try,
     * until a PDF from one gets through the window.
     */
    private checkSites = new Set<string>();
    /** Only a sign-in requirement from a publisher blocks its unattended attempts. */
    private signInSites = new Set<string>();
    /** Paper → publisher session whose success clears this paper's sign-in prompt. */
    private signInPapers = new Map<string, string>();
    private notSetUp = new Set<string>();
    /** University sign-in: publishers (`site`) the university's sign-in turned away this session. */
    private refusedSites = new Set<string>();
    /** University sign-in: publishers that gave a PDF this session, whose own session serves their articles. */
    private publisherSessions = new Set<string>();
    /** The library's window, while one is open. */
    private window: LibraryWindow | null = null;
    private disposed = false;
    /** Changes when the link is connected or disconnected: an attempt under the previous link ends unused. */
    private session = 0;
    /** The running attempt, aborted by a (dis)connect. */
    private active: AbortController | null = null;
    /** What the library's window does now, and the paper it does it for. */
    private activity: LibraryActivity | null = null;
    private activityKey: string | null = null;
    /** The step the window's last paper ended on: whether its time ran out during a sign-in. */
    private lastStep: LibraryStep | null = null;
    /** The window's session: how each finished paper ended. */
    private sessionResults: readonly LibraryResult[] = [];
    private sessionSignedIn = false;
    /** How the last Connect failed, when it didn't sign in, publisher by publisher. */
    private connectFailure: ConnectFailure | null = null;
    /** Which window session an attempt belongs to: `resetSession` starts the next. */
    private windowSession = 0;
    /** Papers a recovery job will try in turn, announced so the window can count them. */
    private expected = new Set<string>();

    constructor(private readonly deps: LibraryAccessDeps, readonly settings?: LibrarySettings) {}

    /** Identifies the library configuration for work that waits for a browser turn. */
    get connectionVersion(): number {
        return this.session;
    }

    /** Whether a library is connected: its link saved and a sign-in through it confirmed. */
    connected(): boolean {
        return !this.disposed && !!this.deps.config()?.confirmed;
    }

    name(): string | null {
        return this.deps.config()?.name ?? null;
    }

    /** How the saved library is reached, if one is saved. */
    kind(): LibraryKind | null {
        return this.deps.config()?.kind ?? null;
    }

    /**
     * The browser link through the connected library. At the daily limit,
     * an untried paper may have no sign-in link, so offer its DOI instead.
     */
    async articleLink(doi: string, outcome?: LibraryItemOutcome): Promise<string | null> {
        const config = this.deps.config();
        if (!config?.confirmed) return null;
        const session = this.session;
        const hasTarget = !!this.deps.targetUrl?.(doi) || !!(await this.targetBase(doi));
        if (session !== this.session || !this.connected()) return null;
        const link = this.paperLink(config.prefix, doi);
        // A sign-in that returns to the publisher's homepage: the article itself.
        if (link) return link.next ?? link.url;
        if (outcome !== 'daily_limit' || !hasTarget) return null;
        return `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`;
    }

    /** The test article's link through the library, where a sign-in window opens. */
    signInLink(): string | null {
        const config = this.deps.config();
        return config?.confirmed ? libraryPaperLink(config.prefix, LIBRARY_TEST_DOI, LIBRARY_TEST_URL)?.url ?? null : null;
    }

    /** The paper's link through `prefix`, from its DOI's registered target once known; null when there is none. */
    private paperLink(prefix: string, doi: string): PaperLink | null {
        return libraryPaperLink(prefix, doi, this.deps.targetUrl?.(doi));
    }

    state(): LibraryState {
        return this.libraryState;
    }

    /** A paper's last library outcome this session. The daily limit lasts only the day it was reached. */
    outcome(ref: { libraryId: number; itemKey: string }): LibraryItemOutcome | undefined {
        return this.current(this.outcomes.get(refKey(ref)));
    }

    private current(outcome: LibraryItemOutcome | undefined, limitReached = this.dailyLimitReached()): LibraryItemOutcome | undefined {
        return outcome === 'daily_limit' && !limitReached ? undefined : outcome;
    }

    snapshot(): LibraryAccessSnapshot {
        const config = this.deps.config();
        const limitReached = this.dailyLimitReached();
        return {
            configId: this.settings?.activeId,
            connected: !this.disposed && !!config?.confirmed,
            name: config?.name ?? null,
            kind: config?.kind ?? null,
            state: this.libraryState,
            waiting: this.waiting.map((entry) => entry.key),
            running: this.running,
            outcomes: Object.fromEntries([...this.outcomes].filter(([, outcome]) => this.current(outcome, limitReached))),
            details: Object.fromEntries([...this.details].filter(([key]) => this.current(this.outcomes.get(key), limitReached))),
            dailyLimitReached: limitReached,
            connectOutcome: this.connectFailure?.outcome ?? null,
            activity: this.activity,
            session: this.session_(),
        };
    }

    /** The window's session; its total counts every paper Beaver knows it will still try there. */
    private session_(): LibrarySession {
        const coming = new Set(this.expected);
        if (this.activityKey) coming.add(this.activityKey);
        return { total: this.sessionResults.length + coming.size, results: this.sessionResults, signedIn: this.sessionSignedIn };
    }

    /** Announce papers a recovery job will try in turn, so the window counts them; `unexpect` when the job ends. */
    expect(refs: Array<{ libraryId: number; itemKey: string }>): void {
        for (const ref of refs) this.expected.add(refKey(ref));
        this.publish();
    }

    unexpect(refs: Array<{ libraryId: number; itemKey: string }>): void {
        for (const ref of refs) this.expected.delete(refKey(ref));
        this.publish();
    }

    /** The library's window closed: its next session counts from zero, without papers still finishing in the old one. */
    resetSession(): void {
        this.windowSession += 1;
        this.sessionResults = [];
        this.sessionSignedIn = false;
        this.publish();
    }


    remainingToday(): number {
        return Math.max(0, LIBRARY_DAILY_LIMIT - this.dailyCount());
    }

    /** Whether today's attempts reached the daily limit. */
    dailyLimitReached(): boolean {
        return this.remainingToday() === 0;
    }

    /**
     * Get a paper's PDF through the library, in its turn, in an attempt that asks nothing of the user.
     * Ends at once, without queueing, while the library needs a sign-in, when
     * its publisher's check stopped an earlier such attempt this session
     * (`needs_check`), or when a limit is reached.
     */
    async fetch(ref: { libraryId: number; itemKey: string }, options: LibraryFetchOptions): Promise<LibraryFetchResult> {
        const key = refKey(ref);
        const refused = this.refusal(options, null, true);
        // A limit waits for the publisher: one whose check stopped an attempt goes to the window instead.
        if (refused && !(refused.status === 'failed' && refused.reason === 'library_limit')) return this.refuse(key, refused, options.doi);
        if (options.signal.aborted || !this.allowed(options)) return { status: 'cancelled' };
        const session = this.session;
        const targetBase = await this.targetBase(options.doi, options.onPublisher);
        if (options.signal.aborted || session !== this.session || !this.allowed(options)) return { status: 'cancelled' };
        const config = this.deps.config();
        const refusedLater = this.refusal(options, targetBase, true, config ? this.paperLink(config.prefix, options.doi) : undefined);
        if (refusedLater) return this.refuse(key, refusedLater, options.doi);

        return new Promise<LibraryFetchResult>((resolve) => {
            const cancel = () => this.settle(entry, { status: 'cancelled' });
            const entry: Waiting = {
                key,
                doi: options.doi,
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
                    this.settle(entry, await this.attemptAtTurn(key, options, targetBase, this.deps.attempt, true));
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
        // Prepared library tests have no item and must not publish an attachment outcome.
        ref: { libraryId: number; itemKey: string } | null,
        options: Omit<LibraryFetchOptions, 'runId'>,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
    ): Promise<LibraryFetchResult> {
        this.lastStep = null;
        const key = ref ? refKey(ref) : TEST_KEY;
        if (!this.connected() || options.signal.aborted || !this.allowed(options)) return { status: 'cancelled' };
        const session = this.session;
        const targetBase = await this.targetBase(options.doi, options.onPublisher);
        if (session !== this.session || !this.allowed(options)) return { status: 'cancelled' };
        const result = await this.attemptAtTurn(key, options, targetBase, browse, false);
        if (ref) this.record(key, result, options.doi);
        this.publish();
        return result;
    }

    /** Run `task` in the queue's next turn: one library browser at a time. */
    exclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.turn.then(task);
        this.turn = run.then(() => undefined, (error) => {
            logger('libraryAccess: a queued task failed', 1);
        });
        return run;
    }

    /**
     * Stop papers from queueing: a sign-in is about to hold the queue. Papers
     * already waiting end as `needs_sign_in`. Ends when `signInHere` does.
     */
    holdForSignIn(): symbol {
        const hold = Symbol();
        this.signInHolds.add(hold);
        this.endWaiting('needs_sign_in');
        this.publish();
        return hold;
    }

    /** Let papers queue again after `holdForSignIn`, when no sign-in followed. */
    releaseSignIn(hold: symbol): void {
        if (this.signInHolds.delete(hold)) this.publish();
    }

    /**
     * Sign in through the library in a window on `url`, in the caller's turn
     * (`exclusive`). Waits until the sign-in completes, the user closes the
     * window, or its time runs out. The window stays open after a sign-in,
     * for the caller to use and close; otherwise it is closed.
     */
    async signInHere(url: string, hold = this.holdForSignIn()): Promise<{
        outcome: SignInOutcome;
        window: LibraryWindow | null;
        closedByBeaver?: boolean;
        /** Where the window's page was at the end. */
        page?: SignInPage;
    }> {
        const session = this.session;
        if (!this.signInHolds.has(hold)) return { outcome: 'closed', window: null };
        let opened: LibraryWindow | null = null;
        try {
            this.activity = { title: null, step: 'sign_in', since: this.deps.now(), host: null };
            // The window opens showing the sign-in, not what it last showed.
            this.publish();
            opened = this.openWindow(url);
            const started = this.deps.now();
            const outcome = await this.waitForSignIn(opened);
            const page: SignInPage = {
                phase: opened.chain.phase, elapsed_ms: this.deps.now() - started, http_status: opened.window.lastResponse()?.status,
            };
            if (session !== this.session) {
                opened.window.close();
                return { outcome: 'closed', window: null };
            }
            if (outcome === 'closed') {
                return { outcome, window: null, page, closedByBeaver: opened.window.endedBy() === 'beaver' };
            }
            // A previously confirmed link can be disabled between sign-ins.
            // Keep it in Settings for inspection, but stop sending papers to it.
            if (outcome === 'not_enabled') {
                const saved = this.deps.config();
                if (saved?.confirmed) this.deps.saveConfig({ ...saved, confirmed: false });
                this.connectFailure = { outcome, trials: [{ publisher: SPRINGER_TEST.publisher, outcome, ...page }] };
                this.setState('unknown');
            } else if (outcome === 'signed_in') {
                this.setState('live');
                this.sessionSignedIn = true;
            }
            // No sign-in followed: the next attempt finds out.
            else if (canTryPapers(outcome) && this.libraryState === 'needs_sign_in') this.setState('unknown');
            if (outcome !== 'signed_in') opened.window.close();
            return { outcome, window: outcome === 'signed_in' ? opened : null, page };
        } catch (error) {
            opened?.window.close();
            throw error;
        } finally {
            this.signInHolds.delete(hold);
            if (!this.activityKey) this.activity = null;
            this.publish();
        }
    }

    /** Sign in through the library in a window on `url`, in the queue's next turn; the window closes when it ends. */
    async signIn(url: string): Promise<SignInOutcome> {
        return (await this.signInAtTurn(url)).outcome;
    }

    private signInAtTurn(url: string): Promise<{ outcome: SignInOutcome; page?: SignInPage }> {
        const hold = this.holdForSignIn();
        return this.exclusive(async () => {
            const { outcome, page, window } = await this.signInHere(url, hold);
            window?.window.close();
            return { outcome, page };
        });
    }

    /**
     * Connect a library link: save it, clear the container, so a leftover
     * publisher session can't let the chain skip the sign-in service, then
     * sign in on the test article. The link counts as connected once that
     * sign-in went through the service; otherwise it stays saved, not connected.
     * When the test article's publisher leaves that open, another publisher's
     * article can confirm the link instead (`connectTests`).
     */
    async connect(prefix: string, name: string): Promise<SignInOutcome> {
        this.replaceConfig({ kind: libraryLinkKind(prefix), prefix, name, confirmed: false });
        const session = this.session;
        const { articles, goOn } = connectTests(libraryLinkKind(prefix));
        const trials: SignInTrial[] = [];
        let outcome: SignInOutcome = 'unconfirmed';
        for (const { publisher, doi, url } of articles) {
            const link = libraryPaperLink(prefix, doi, url);
            if (!link) continue;
            // The account save has already succeeded. A window failure only
            // means this computer could not confirm sign-in.
            const signIn = await this.signInAtTurn(link.url).catch(() => null);
            outcome = signIn?.outcome ?? 'unconfirmed';
            if (outcome === 'signed_in' || session !== this.session) break;
            trials.push({ publisher, outcome, ...(signIn?.page ?? { phase: 'before', elapsed_ms: 0 }) });
            if (!goOn.has(outcome)) break;
        }
        // No publisher settled it. The first is the one libraries set up most
        // often, so its result says more, unless the user got as far as
        // signing in and a publisher then turned them away.
        if (trials.length > 1 && (outcome === 'publisher_down' || outcome === 'refused' || outcome === 'unconfirmed')) {
            outcome = trials.find((trial) => trial.outcome === 'return_failed')?.outcome ?? trials[0].outcome;
        }
        const saved = this.deps.config();
        // Not after a disconnect or another Connect meanwhile, which have their own result.
        if (session === this.session && saved?.prefix === prefix) {
            if (outcome === 'signed_in') this.deps.saveConfig({ ...saved, confirmed: true });
            this.connectFailure = outcome === 'signed_in' ? null : { outcome, trials };
        }
        this.publish();
        return outcome;
    }

    /** How the last Connect failed, publisher by publisher; null when it didn't. */
    failedConnect(): ConnectFailure | null {
        return this.connectFailure;
    }

    /** Open the library's window on `url`, in the caller's turn (`exclusive`). */
    openWindow(url: string): LibraryWindow {
        const prefix = this.deps.config()?.prefix;
        this.lastStep = null;
        this.window = this.deps.openWindow(url, libraryGateway(prefix ?? url));
        return this.window;
    }

    /**
     * Whether the library's window ran out of time while its last paper was at
     * the university's sign-in: a university sign-in signs each paper in
     * through its own link, in the window.
     */
    signInTimedOut(): boolean {
        return this.lastStep === 'sign_in' && this.window?.window.endedBy() === 'timeout';
    }

    /** Close the library's window, if one is open. */
    closeWindow(): void {
        this.window?.window.close();
    }

    /** Bring the library's window to the front. */
    focusWindow(): void {
        this.window?.window.focus();
    }

    /** Disconnect: remove the saved library, close the library's window, forget the session and clear the container. */
    disconnect(): void {
        this.replaceConfig(null);
    }

    /**
     * Save that the user reaches their library through their university's
     * VPN, in place of any library link: nothing to connect, and no library
     * attempts. The card reminds the user to connect the VPN and try again.
     */
    saveVpn(name: string): void {
        const trimmed = name.trim();
        if (trimmed) this.replaceConfig({ kind: 'vpn', prefix: '', name: trimmed, confirmed: false });
    }

    /** Replace the saved library, ending everything the previous one had: its window, attempts, session and container. */
    replaceConfig(config: LibraryConfig | null): void {
        this.endSession();
        // At once, not after the window's closing delay: its page could keep the sign-in alive.
        this.deps.closeAllWindows();
        this.window = null;
        this.activity = null;
        this.activityKey = null;
        this.running = null;
        this.expected.clear();
        this.windowSession++;
        this.sessionResults = [];
        this.endWaiting(null);
        this.deps.saveConfig(config);
        this.deps.clearContainer();
        this.outcomes.clear();
        this.details.clear();
        this.connectFailure = null;
        this.libraryState = 'unknown';
        this.publish();
    }

    dispose(): void {
        this.disposed = true;
        this.settings?.dispose();
        this.endSession();
        this.window?.window.close();
        this.endWaiting(null);
        this.deps.closeAllWindows();
    }

    /** End the running attempt: the link it used is gone. */
    private endSession(): void {
        this.session += 1;
        this.sessionSignedIn = false;
        this.signInHolds.clear();
        this.checkSites.clear();
        this.signInSites.clear();
        this.signInPapers.clear();
        this.notSetUp.clear();
        this.refusedSites.clear();
        this.publisherSessions.clear();
        this.active?.abort();
    }

    private setState(state: LibraryState, publisher?: string): void {
        this.libraryState = state;
        if (state === 'needs_sign_in') this.endWaiting('needs_sign_in');
        if (state === 'live') {
            // A successful sign-in clears stale prompts, except at publishers still waiting for their own.
            for (const [key, outcome] of this.outcomes) {
                if (outcome !== 'needs_sign_in') continue;
                const pending = this.signInPapers.get(key);
                if (pending && pending !== publisher) continue;
                this.outcomes.delete(key);
                this.details.delete(key);
                this.signInPapers.delete(key);
            }
        }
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

    private samlSignInActive(): boolean {
        return this.activity?.step === 'sign_in' && this.kind() === 'saml';
    }

    /**
     * Why a paper can't have an attempt now, if it can't. Unattended (`hidden`),
     * once its publisher (`targetBase`) is known: that publisher's check
     * stopped an unattended attempt this session. Once its link is known
     * (`link`; null when the library has none for it): a university sign-in
     * has no direct link for its publisher, or turned it away this session,
     * or (unattended) a previous attempt there stalled or reached the
     * university's sign-in.
     */
    private refusal(
        options: LibraryFetchOptions,
        targetBase: string | null | undefined,
        hidden: boolean,
        link?: PaperLink | null,
    ): LibraryFetchResult | null {
        if (!this.connected()) return { status: 'cancelled' };
        if (link === null) {
            return { status: 'failed', reason: 'no_pdf', host: null, detail: targetBase === undefined ? 'doi_lookup_failed' : 'no_direct_link' };
        }
        // The university's sign-in turned this publisher away: it does so again, in the window too.
        if (link?.site && this.refusedSites.has(link.site)) return { status: 'failed', reason: 'no_pdf', host: null, detail: 'sign_in_refused' };
        // An earlier hand-off may have stalled. Let the user try this paper in the window.
        if (hidden && link?.site && this.notSetUp.has(link.site)) return { status: 'failed', reason: 'needs_check', host: null, detail: 'not_set_up' };
        const signingIn = this.signInHolds.size > 0 || this.samlSignInActive();
        const pending = link && this.signInSites.has(sessionKey(link));
        if (this.libraryState === 'needs_sign_in' || (hidden && (signingIn || pending))) {
            return { status: 'failed', reason: 'needs_sign_in', host: null };
        }
        if (hidden && targetBase && this.checkSites.has(targetBase)) {
            return { status: 'failed', reason: 'needs_check', host: null, detail: 'check_site' };
        }
        if (this.dailyLimitReached() || (!!options.runId && (this.runCounts.get(options.runId) ?? 0) >= LIBRARY_RUN_LIMIT)) {
            return { status: 'failed', reason: 'library_limit', host: null };
        }
        return null;
    }

    /**
     * One attempt in `browse`: unattended, in a hidden browser within
     * `LIBRARY_ATTEMPT_BUDGET_MS`, or in the library's window for the user,
     * where it is shown as the window's activity and counted in its session.
     */
    private async attemptAtTurn(
        key: string,
        options: LibraryFetchOptions,
        targetBase: string | null | undefined,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
        hidden: boolean,
    ): Promise<LibraryFetchResult> {
        if (options.signal.aborted) return { status: 'cancelled' };
        // Zotero's rich-text title markup (`<i>`, `<b>`) isn't the window's to show; a paper without a title goes by its DOI.
        const title = options.title?.replace(/<[^>]+>/g, '').trim() || options.doi;
        const config = this.deps.config();
        const link = config ? this.paperLink(config.prefix, options.doi) : undefined;
        const refused = this.refusal(options, targetBase, hidden, link);
        if (refused) {
            // A paper the window counts on ends there too, saying why it wasn't tried.
            if (!hidden && key !== TEST_KEY) {
                this.expected.delete(key);
                this.recordResult(title, refused);
                this.publish();
            }
            return refused;
        }
        if (!config?.confirmed || !link) return { status: 'cancelled' };
        const session = this.session;
        // Spaced per publisher, or it starts refusing them.
        const pace = link.site ?? targetBase ?? '';
        const wait = (this.nextAt.get(pace) ?? 0) - this.deps.now();
        if (wait > 0) await this.deps.delay(wait);
        if (options.signal.aborted || session !== this.session || !this.allowed(options)) return { status: 'cancelled' };
        if (options.runId) this.runCounts.set(options.runId, (this.runCounts.get(options.runId) ?? 0) + 1);
        this.deps.writeDaily({ date: this.deps.today(), count: this.dailyCount() + 1 });
        if (!hidden) {
            this.activityKey = key;
            this.expected.delete(key);
            this.activity = { title, step: 'opening', since: this.deps.now(), host: null };
            this.publish();
        }
        const windowSession = this.windowSession;
        let result = await this.attemptIn(options, targetBase ?? null, browse, hidden, config.prefix, link, session);
        // Without the DOI's registered domain (its lookup failed), a page that doesn't name the paper
        // can't be told from the article: the lookup is what failed.
        if (targetBase === undefined && result.status === 'failed' && result.detail === 'page_unverified') {
            result = { ...result, detail: 'doi_lookup_failed' };
        }
        if (hidden) return result;
        if (this.activityKey === key) {
            this.lastStep = this.activity?.step ?? null;
            this.activity = null;
            this.activityKey = null;
            // Timing out at the university says nothing about the publisher's own session.
            if (key !== TEST_KEY && link.site && session === this.session && result.status === 'cancelled' && this.signInTimedOut() && this.allowed(options)) {
                this.record(key, { status: 'failed', reason: 'needs_sign_in', detail: 'timed_out', host: null }, options.doi);
            }
        }
        // Its window closed meanwhile: no window's session counts it as done.
        if (key !== TEST_KEY && windowSession === this.windowSession) this.recordResult(title, result);
        this.publish();
        return result;
    }

    /** Count a paper's end in the window's session; a stopped paper didn't end there. */
    private recordResult(title: string, result: LibraryFetchResult): void {
        if (result.status === 'cancelled') return;
        // A new list, so snapshots already published keep theirs.
        this.sessionResults = [...this.sessionResults, {
            title,
            outcome: result.status === 'pdf' ? 'added' : this.failureOutcome(result.reason),
            ...(result.status === 'failed' && result.detail ? { detail: result.detail } : {}),
        }];
    }

    /** The admitted attempt itself: its budget, its outcome for the library's state, and the publisher's pacing. */
    private async attemptIn(
        options: LibraryFetchOptions,
        targetBase: string | null,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
        hidden: boolean,
        prefix: string,
        link: PaperLink,
        session: number,
    ): Promise<LibraryFetchResult> {
        const pace = link.site ?? targetBase ?? '';
        const budget = new AbortController();
        this.active = budget;
        const stop = () => budget.abort();
        options.signal.addEventListener('abort', stop, { once: true });
        let expired = false;
        if (hidden) {
            void this.deps.delay(LIBRARY_ATTEMPT_BUDGET_MS).then(() => {
                expired = true;
                budget.abort();
            });
        }
        try {
            const mayLoad = () => !budget.signal.aborted && session === this.session && this.allowed(options);
            const onStep = (step: LibraryStep, details: LibraryStepDetails) => {
                if (!this.activity || session !== this.session) return;
                this.activity = { ...this.activity, step, since: this.deps.now(), host: details.host ?? this.activity.host, link: details.link };
                if (this.samlSignInActive()) this.endWaiting('needs_sign_in');
                this.publish();
            };
            const attempt = (sessionArticle?: string) => {
                options.onRequest?.();
                return browse({
                    url: sessionArticle ?? link.url,
                    viaSession: !!sessionArticle,
                    ...(!sessionArticle && link.next ? { next: link.next } : {}),
                    gateway: libraryGateway(prefix),
                    doi: options.doi,
                    targetBase,
                    targetHost: targetBase ? hostOf(this.deps.targetUrl?.(options.doi) ?? '') : null,
                    signal: budget.signal,
                    mayLoad,
                    onStep,
                });
            };
            // Unattended, a publisher signed in this session serves the article in its own session.
            const publisher = sessionKey(link);
            const sessionArticle = hidden && this.publisherSessions.has(publisher) ? link.article : undefined;
            let result = await attempt(sessionArticle);
            // A failed DOI lookup can leave even a password form unverified. Only the form
            // justifies a retry in that case, never the missing metadata alone.
            if (sessionArticle && result.status === 'failed' && (result.reason === 'sign_in_failed'
                || result.page?.type === 'sign_in'
                || (result.detail && SIGN_IN_FALLBACK_DETAILS.has(result.detail)))) {
                this.publisherSessions.delete(publisher);
                if (mayLoad()) {
                    options.onFallback?.(result);
                    result = await attempt();
                }
            }
            if (session !== this.session) {
                // Its pages may have set cookies after the container was cleared.
                this.deps.clearContainer();
                return { status: 'cancelled' };
            }
            if (options.signal.aborted || !this.allowed(options)) return { status: 'cancelled' };
            if (result.status === 'pdf') {
                // Signed in at the publisher: its unattended attempts can use that session now.
                if (link.site) {
                    this.notSetUp.delete(link.site);
                    this.signInSites.delete(publisher);
                    this.publisherSessions.add(publisher);
                }
                this.setState('live', publisher);
                // Past the publisher's check: attempts that ask nothing of the user may get past it now too.
                if (targetBase) this.checkSites.delete(targetBase);
                return result;
            }
            // A university sign-in's session is the publisher's: only its papers need the window.
            if (result.reason === 'needs_sign_in') {
                if (link.site) this.signInSites.add(publisher);
                else this.setState('needs_sign_in');
            }
            if (result.detail === 'sign_in_refused' && link.site) this.refusedSites.add(link.site);
            if (result.detail === 'not_set_up' && link.site) {
                this.notSetUp.add(link.site);
                if (hidden) return { ...result, reason: 'needs_check' };
            }
            if (result.reason === 'needs_check' && hidden && targetBase) this.checkSites.add(targetBase);
            // The window got past the publisher's check (it ended at the publisher for another reason): its
            // clearance serves unattended attempts there too. Not when it never heard from the publisher.
            if (!hidden && targetBase && result.host && result.reason !== 'needs_check') this.checkSites.delete(targetBase);
            // A check still up when time ran out is one the window can pass.
            return expired && result.reason !== 'needs_sign_in' && result.reason !== 'needs_check'
                ? { ...result, reason: 'no_pdf', detail: 'timed_out' }
                : result;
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

    /** Wait for a sign-in window to reach the publisher again through the library's sign-in service. */
    private async waitForSignIn({ window, chain }: LibraryWindow): Promise<SignInOutcome> {
        /** The last EZproxy session page checked for a sign-in form. */
        let readSessionPage: object | null = null;
        for (;;) {
            if (window.signal.aborted) return window.endedBy() === 'timeout' ? 'timed_out' : 'closed';
            const quiet = window.quietFor();
            if (chain.gateway.kind === 'saml') {
                const outcome = samlSignInOutcome(window, chain, quiet);
                if (outcome) {
                    // A response can arrive while the previous challenge is still
                    // visible at the same URL. Reread until the document catches up.
                    const response = window.lastResponse();
                    const location = window.location();
                    const html = await window.html();
                    if (window.signal.aborted || response !== window.lastResponse() || location !== window.location()) continue;
                    if (html && !isCheckPageHtml(html) && pageConfirms(outcome, response?.status ?? 0, location, html, chain)) return outcome;
                }
                await this.deps.delay(POLL_MS);
                continue;
            }
            if (chain.signedIn && quiet >= SIGNED_IN_QUIET_MS) return 'signed_in';
            // The redirector's own refusal: no sign-in follows it.
            if (quiet >= SIGNED_IN_QUIET_MS && isRedirectorRefusal(window.lastResponse())
                && !isCheckPage(window.lastResponse(), window.location(), window.title())) return 'not_enabled';
            // The library doesn't provide the test article's publisher: OpenAthens never returns to it.
            if (chain.gateway.kind === 'openathens' && chain.phase === 'service' && quiet >= SIGNED_IN_QUIET_MS
                && isOpenAthensAccessDenied(await window.html())) return 'unconfirmed';
            // An EZproxy session still good: the server answers with a page of its
            // own that doesn't ask for the sign-in (the test article's site, which
            // it doesn't proxy).
            // Read once the window shows that page, and only while it still does.
            const page = chain.sessionPage;
            if (page && page !== readSessionPage && quiet >= SIGNED_IN_QUIET_MS && window.location() === page.url) {
                const html = await window.html();
                if (html && chain.sessionPage === page && window.location() === page.url) {
                    readSessionPage = page;
                    if (!isSignInForm(html)) return 'signed_in';
                }
            }
            const host = hostOf(window.location());
            // Only a page this sign-in loaded: a reused window may still show the previous one.
            if (host && chain.bypassedSignIn(host) && chain.saw(window.location()) && quiet >= UNCONFIRMED_QUIET_MS
                && !isCheckPage(window.lastResponse(), window.location(), window.title())) {
                return (window.lastResponse()?.status ?? 0) >= 500 ? 'publisher_down' : 'unconfirmed';
            }
            await this.deps.delay(POLL_MS);
        }
    }

    /** Null for a completed lookup with no target, undefined for a failed request. */
    private async targetBase(doi: string, onPublisher?: (host: string) => void): Promise<string | null | undefined> {
        try {
            const base = await this.deps.targetBase(doi);
            if (base && onPublisher) {
                const target = this.deps.targetUrl?.(doi);
                onPublisher((target && hostOf(target)) || base);
            }
            return base;
        } catch {
            return undefined; // A DOI-only link can still be used.
        }
    }

    /** The window and the import card distinguish the daily cap from the unattended run cap. */
    private failureOutcome(reason: LibraryFailure): LibraryItemOutcome {
        return reason === 'library_limit' && this.dailyLimitReached() ? 'daily_limit' : reason;
    }

    /** Note a paper's outcome; the caller publishes. */
    private record(key: string, result: LibraryFetchResult, doi: string): void {
        if (result.status === 'cancelled') return;
        this.signInPapers.delete(key);
        if (result.status === 'failed' && result.reason === 'needs_sign_in') {
            // A queue hold can precede DOI lookup. Use only the DOI and any already cached target.
            const config = this.deps.config();
            const link = config?.kind === 'saml' ? this.paperLink(config.prefix, doi) : null;
            if (link?.site) {
                const publisher = sessionKey(link);
                // Papers held only by another sign-in can resume with their existing session.
                if (result.detail === 'timed_out' || this.signInSites.has(publisher) || !this.publisherSessions.has(publisher)) {
                    this.signInPapers.set(key, publisher);
                }
            }
        }
        if (result.status === 'pdf') this.outcomes.set(key, 'added');
        else this.outcomes.set(key, this.failureOutcome(result.reason));
        if (result.status === 'failed' && result.detail) this.details.set(key, result.detail);
        else this.details.delete(key);
    }

    private refuse(key: string, result: LibraryFetchResult, doi: string): LibraryFetchResult {
        this.record(key, result, doi);
        this.publish();
        return result;
    }

    private settle(entry: Waiting, result: LibraryFetchResult): void {
        if (entry.done) return;
        entry.done = true;
        this.waiting = this.waiting.filter((other) => other !== entry);
        this.record(entry.key, result, entry.doi);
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

    publish(): void {
        if (this.disposed) return;
        try {
            this.deps.publish(this.snapshot());
        } catch (error) {
            logger(`libraryAccess: publish failed: ${error}`, 2);
        }
    }
}
