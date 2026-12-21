import { describe, expect, it } from 'vitest';
import { attentionMessage, CHECK_ATTENTION_MS, countdown, lastText, libraryPanelView } from '../../../src/services/pdfRecovery/library/panelView';
import type { LibraryAccessSnapshot, LibraryActivity, LibraryResult } from '../../../src/services/pdfRecovery/library/types';

const NOW = 1_000_000;
const NO_TIMERS = { closingIn: null, givesUpIn: null };
const DONE = { closingIn: 5_000, givesUpIn: null };

function snapshot(activity: LibraryActivity | null, results: LibraryResult[] = [], total = results.length, signedIn = false): LibraryAccessSnapshot {
    return {
        connected: true,
        name: 'Harvard Library',
        state: 'live',
        waiting: [],
        running: null,
        outcomes: {},
        details: {},
        dailyLimitReached: false,
        connectOutcome: null,
        activity,
        session: { total, results, signedIn },
    };
}

const paper = (step: LibraryActivity['step'], extra: Partial<LibraryActivity> = {}): LibraryActivity => ({
    title: 'Organizational Consolidation',
    step,
    since: NOW,
    host: null,
    ...extra,
});
const got = (title: string): LibraryResult => ({ title, outcome: 'added' });
const missed = (title: string): LibraryResult => ({ title, outcome: 'no_pdf', detail: 'pdf_link_refused' });

describe('libraryPanelView', () => {
    it('counts the papers done among every paper Beaver knows it will try, one bar segment each', () => {
        const view = libraryPanelView(snapshot(paper('opening'), [got('A')], 3), NOW, NO_TIMERS);
        expect(view).toMatchObject({
            mode: 'working',
            headline: 'Getting PDFs through Harvard Library',
            count: '1 of 3 done',
            tally: '1 PDF so far',
            subject: { text: 'Organizational Consolidation', paper: true },
            status: 'Opening the paper through Harvard Library…',
            detail: null,
            footer: 'Closing this window stops getting PDFs.',
            timer: null,
        });
        expect(view.segments).toEqual([
            { state: 'added', label: '“A”: Got the PDF.' },
            { state: 'current', label: '“Organizational Consolidation”: being tried now.' },
            { state: 'pending', label: 'Paper 3: not tried yet.' },
        ]);
    });

    it('says what the page is doing; the address strip, not the card, says where', () => {
        const view = (activity: LibraryActivity) => libraryPanelView(snapshot(activity, [], 1), NOW, NO_TIMERS);
        expect(view(paper('check', { host: 'journals.sagepub.com' }))).toMatchObject({
            status: 'The publisher is checking this browser…',
            detail: null,
        });
        expect(view(paper('pdf', { link: { index: 2, count: 3 } })).status).toBe('Opening PDF link 2 of 3…');
        expect(view(paper('pdf', { link: { index: 1, count: 1 } })).status).toBe('Opening the PDF link…');
        expect(view(paper('downloading')).status).toBe('Downloading the PDF…');
        expect(libraryPanelView(snapshot(null, [got('A')], 2), NOW, NO_TIMERS)).toMatchObject({
            status: 'Waiting for the next paper…',
            count: '1 of 2 done',
            subject: null,
        });
    });

    it('asks about a check only once it has stayed up a while, and never claims a box is there', () => {
        const check = (age: number) => libraryPanelView(snapshot(paper('check', { since: NOW - age }), [], 1), NOW, { closingIn: null, givesUpIn: 250_000 });
        expect(check(CHECK_ATTENTION_MS - 1)).toMatchObject({ mode: 'working' });
        const asked = check(CHECK_ATTENTION_MS);
        // The status stays put; the card turns to attention and says what the user can do.
        expect(asked).toMatchObject({
            mode: 'attention',
            status: 'The publisher is checking this browser…',
            detail: 'If a box appears in the page below, tick it. Otherwise this usually clears by itself.',
            timer: 'Closes in 4:10 if no new page loads.',
        });
    });

    it('says when the window gives up once a page has stayed put a minute, without claiming why', () => {
        const timer = (givesUpIn: number) => libraryPanelView(snapshot(paper('opening'), [], 1), NOW, { closingIn: null, givesUpIn }).timer;
        expect(timer(4 * 60_000 + 1_000)).toBeNull();
        expect(timer(3 * 60_000)).toBe('Closes in 3:00 if no new page loads.');
    });

    it('asks the user to confirm a consent page at once', () => {
        const view = libraryPanelView(snapshot(paper('consent', { host: 'www.pnas.org' }), [], 1), NOW, NO_TIMERS);
        expect(view).toMatchObject({
            mode: 'attention',
            status: 'The publisher asks you to confirm first',
            detail: 'Review the request below. Continue only if you agree.',
        });
    });

    it('shows a sign-in as such, with the papers waiting for it, and only says "if prompted"', () => {
        const view = libraryPanelView(snapshot({ title: null, step: 'sign_in', since: NOW, host: null }, [], 2), NOW, NO_TIMERS);
        expect(view).toMatchObject({
            mode: 'attention',
            headline: 'Getting PDFs through Harvard Library',
            count: '2 papers',
            subject: { text: 'Beaver tries them once you are signed in.', paper: false },
            status: 'Signing in to Harvard Library',
            detail: expect.stringMatching(/if prompted/),
        });
        expect(view.segments.map((segment) => segment.state)).toEqual(['pending', 'pending']);
        // A paper's redirect reaching the sign-in may go on by itself: no claim that it asks.
        expect(libraryPanelView(snapshot(paper('sign_in'), [], 1), NOW, NO_TIMERS)).toMatchObject({
            subject: { text: 'Organizational Consolidation', paper: true },
            status: 'Signing in to Harvard Library',
            detail: expect.stringMatching(/if prompted/),
        });
        expect(libraryPanelView(snapshot({ title: null, step: 'sign_in', since: NOW, host: null }), NOW, NO_TIMERS))
            .toMatchObject({ headline: 'Harvard Library', count: null, subject: null, segments: [], footer: 'Closing this window cancels sign-in.' });
    });

    it('says how it went and when it closes once nothing is left', () => {
        const done = libraryPanelView(snapshot(null, [got('A'), missed('B'), got('C')]), NOW, { closingIn: 4_200, givesUpIn: null });
        expect(done).toMatchObject({
            mode: 'partial',
            count: '3 of 3 done',
            tally: null,
            subject: null,
            status: 'Got PDFs for 2 of 3 papers.',
            detail: "The publisher didn't send a PDF: “B”",
            footer: null,
            timer: 'This window closes in 5 s.',
        });
        // The pointer on the banner holds the window open, still saying how it went.
        expect(libraryPanelView(snapshot(null, [got('A')]), NOW, { closingIn: 'paused', givesUpIn: null }))
            .toMatchObject({ mode: 'done', status: 'Got the PDF.', timer: 'This window stays open while the pointer is on it.' });
        const view = (results: LibraryResult[]) => libraryPanelView(snapshot(null, results), NOW, DONE);
        expect(view([got('A')])).toMatchObject({ status: 'Got the PDF.', detail: 'It is saved in Zotero.' });
        expect(view([got('A'), got('B')]).status).toBe('Got both PDFs.');
        expect(view([got('A'), got('B'), got('C')])).toMatchObject({ status: 'Got all 3 PDFs.', detail: 'They are saved in Zotero.' });
        expect(view([missed('A')])).toMatchObject({ mode: 'done_empty', status: 'No PDF for the paper.', detail: "The publisher didn't send a PDF." });
        expect(view([missed('A'), missed('B')])).toMatchObject({
            status: 'No PDF for these 2 papers.',
            detail: 'See each result on the import card in your chat.',
        });
        // A library already signed in, with nothing tried in the window: no sign-in to claim.
        expect(libraryPanelView(snapshot(null, [], 0, false), NOW, DONE)).toMatchObject({ mode: 'done_empty', headline: 'Harvard Library', status: null });
    });

    it('puts the countdown under a successful sign-in only when there are no paper results', () => {
        const signedIn = snapshot(null, [], 0, true);
        expect(libraryPanelView(signedIn, NOW, DONE)).toMatchObject({
            mode: 'done', status: 'Signed in to Harvard Library.',
            detail: 'This window will close in 5 seconds.', footer: null, timer: null,
        });
        // A tick just before a whole second should not repeat the previous number.
        expect(libraryPanelView(signedIn, NOW, { closingIn: 4_001, givesUpIn: null }).detail)
            .toBe('This window will close in 4 seconds.');
        expect(libraryPanelView(signedIn, NOW, { closingIn: 900, givesUpIn: null }).detail)
            .toBe('This window will close in 1 second.');
        expect(libraryPanelView(snapshot(null, [got('A')], 1, true), NOW, DONE)).toMatchObject({
            status: 'Got the PDF.', detail: 'It is saved in Zotero.', timer: 'This window closes in 5 s.',
        });
    });

    it('words how each paper ended', () => {
        expect(lastText('needs_check', 'consent_page', 'Harvard Library')).toBe('Stopped: the publisher asks you to confirm first.');
        expect(lastText('needs_check', 'check_not_cleared', 'Harvard Library')).toBe("Stopped at the publisher's check.");
        expect(lastText('no_pdf', 'pdf_link_refused', 'Harvard Library')).toBe("The publisher didn't send a PDF.");
        expect(lastText('library_limit', undefined, 'Harvard Library')).toContain('import card');
        expect(lastText('daily_limit', undefined, 'Harvard Library')).toContain('daily limit');
        expect(lastText('no_pdf', 'not_saved', 'Harvard Library')).toBe("The PDF couldn't be saved in Zotero.");
        expect(lastText('no_pdf', 'not_provided', 'Cambridge Public Library')).toBe("Cambridge Public Library doesn't offer this publisher.");
        expect(lastText('no_pdf', 'publisher_sign_in', 'Harvard Library')).toBe('The publisher showed its sign-in page instead of the article.');
        expect(lastText('no_pdf', 'other_article', 'Harvard Library')).toBe("The link led to another paper's page.");
        expect(lastText('no_pdf', 'off_publisher', 'Harvard Library')).toBe("The link ended outside the publisher's site.");
        expect(lastText('no_pdf', 'publisher_page', 'Harvard Library')).toBe("Beaver reached the publisher’s site but couldn’t confirm the article.");
        expect(lastText('no_pdf', 'page_unverified', 'Harvard Library')).toBe("Beaver couldn't confirm that the page was the article.");
        // An older attempt's catch-all claims nothing about the page.
        expect(lastText('no_pdf', 'not_article', 'Harvard Library')).toBe("Beaver couldn't get the PDF through Harvard Library.");
        expect(countdown(65_000)).toBe('1:05');
        expect(countdown(900)).toBe('1 s');
    });
});

describe('PDF attention notifications', () => {
    it.each(['sign_in', 'check'] as const)('waits for a persistent %s', step => {
        const activity = { step, since: NOW };
        expect(attentionMessage(activity, NOW + 7999, NOW)).toBeNull();
        expect(attentionMessage(activity, NOW + 8000, NOW)).toBeTruthy();
    });

    it('immediately flags consent and gives a stalled navigation time after each response', () => {
        expect(attentionMessage({ step: 'consent', since: NOW }, NOW, NOW)).toContain('Review');
        const page = { step: 'opening' as const, since: NOW };
        expect(attentionMessage(page, NOW + 50_000, NOW + 6000)).toBeNull();
        expect(attentionMessage(page, NOW + 51_000, NOW + 6000)).toContain('longer');
        for (const step of ['saving', 'downloading'] as const) {
            expect(attentionMessage({ step, since: NOW }, NOW + 90_000, NOW)).toBeNull();
        }
    });
});
