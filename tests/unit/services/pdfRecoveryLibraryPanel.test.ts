import { describe, expect, it } from 'vitest';
import { CHECK_ATTENTION_MS, countdown, lastText, libraryPanelView } from '../../../src/services/pdfRecovery/library/panelView';
import type { LibraryAccessSnapshot, LibraryActivity, LibrarySession } from '../../../src/services/pdfRecovery/library/types';

const NOW = 1_000_000;
const NO_TIMERS = { closingIn: null, givesUpIn: null };

function snapshot(activity: LibraryActivity | null, session: Partial<LibrarySession> = {}, state: LibraryAccessSnapshot['state'] = 'live'): LibraryAccessSnapshot {
    return {
        connected: true,
        name: 'Harvard Library',
        state,
        waiting: [],
        running: null,
        outcomes: {},
        dailyLimitReached: false,
        activity,
        session: { done: 0, added: 0, total: 0, last: null, ...session },
    };
}

const paper = (step: LibraryActivity['step'], extra: Partial<LibraryActivity> = {}): LibraryActivity => ({
    title: 'Organizational Consolidation',
    step,
    since: NOW,
    host: null,
    ...extra,
});

describe('libraryPanelView', () => {
    it('counts the paper being tried among every paper Beaver knows it will try', () => {
        const view = libraryPanelView(snapshot(paper('opening'), { done: 1, added: 1, total: 3 }), NOW, NO_TIMERS);
        expect(view).toMatchObject({
            mode: 'working',
            headline: 'Getting PDFs through Harvard Library',
            progress: { text: 'Paper 2 of 3', done: 1, total: 3 },
            tally: '1 PDF so far',
            paper: 'Organizational Consolidation',
            step: 'Opening the paper through Harvard Library…',
            needsYou: null,
            footer: 'Closing this window stops getting PDFs.',
        });
    });

    it('says what the page is doing, naming the publisher and the PDF link once known', () => {
        const step = (activity: LibraryActivity) => libraryPanelView(snapshot(activity), NOW, NO_TIMERS).step;
        expect(step(paper('check', { host: 'journals.sagepub.com' }))).toBe('The publisher is checking this browser (journals.sagepub.com)…');
        expect(step(paper('pdf', { link: { index: 2, count: 3 } }))).toBe('Opening PDF link 2 of 3…');
        expect(step(paper('pdf', { link: { index: 1, count: 1 } }))).toBe('Opening the PDF link…');
        expect(step(paper('downloading'))).toBe('Downloading the PDF…');
        expect(libraryPanelView(snapshot(null, { done: 1, total: 2 }), NOW, NO_TIMERS).step).toBe('Waiting for the next paper…');
    });

    it('asks about a check only once it has stayed up a while, and never claims a box is there', () => {
        const check = (age: number) => libraryPanelView(snapshot(paper('check', { since: NOW - age })), NOW, { closingIn: null, givesUpIn: 250_000 });
        expect(check(CHECK_ATTENTION_MS - 1)).toMatchObject({ mode: 'working', needsYou: null });
        const asked = check(CHECK_ATTENTION_MS);
        expect(asked.mode).toBe('attention');
        expect(asked.needsYou?.text).toBe('This usually clears by itself. If a box appears in the page below, tick it.');
        // Neutral: the check may yet clear by itself.
        expect(asked.footer).toBe('If no new page loads, this window closes in 4:10.');
    });

    it('says when the window gives up once a page has stayed put a minute, without claiming why', () => {
        const view = (givesUpIn: number) => libraryPanelView(snapshot(paper('opening')), NOW, { closingIn: null, givesUpIn }).footer;
        expect(view(4 * 60_000 + 1_000)).toBe('Closing this window stops getting PDFs.');
        expect(view(3 * 60_000)).toBe('Closing this window stops getting PDFs. If no new page loads, this window closes in 3:00.');
    });

    it('asks the user to confirm a consent page at once', () => {
        const view = libraryPanelView(snapshot(paper('consent', { host: 'www.pnas.org' })), NOW, NO_TIMERS);
        expect(view).toMatchObject({ mode: 'attention', needsYou: { title: 'Confirm in the page below' } });
    });

    it('shows a sign-in as such, without paper progress, and only says "if it asks"', () => {
        const view = libraryPanelView(snapshot({ title: null, step: 'sign_in', since: NOW, host: null }, { total: 2 }), NOW, NO_TIMERS);
        expect(view).toMatchObject({ mode: 'attention', headline: 'Signing in to Harvard Library', progress: null, step: null });
        expect(view.needsYou).toEqual({ title: 'Sign in to Harvard Library', text: expect.stringMatching(/if it asks/) });
    });

    it('says how it went and when it closes once nothing is left', () => {
        const done = libraryPanelView(snapshot(null, { done: 3, added: 2, total: 3, last: { title: 'A paper', outcome: 'added' } }), NOW, { closingIn: 4_200, givesUpIn: null });
        expect(done).toMatchObject({
            mode: 'done',
            headline: 'Done getting PDFs through Harvard Library',
            step: 'Got PDFs for 2 of 3 papers.',
            last: '“A paper”: Got the PDF.',
            footer: 'This window closes in 5 s.',
        });
        const summary = (done: number, added: number) => libraryPanelView(snapshot(null, { done, added, total: done }), NOW, { closingIn: 5_000, givesUpIn: null }).step;
        expect(summary(1, 1)).toBe('Got the PDF.');
        expect(summary(2, 2)).toBe('Got both PDFs.');
        expect(summary(3, 3)).toBe('Got all 3 PDFs.');
        expect(summary(1, 0)).toBe('No PDF for the paper.');
        expect(summary(2, 0)).toBe('No PDF for these 2 papers.');
        expect(libraryPanelView(snapshot(null), NOW, { closingIn: 5_000, givesUpIn: null }).step).toBe('Signed in to Harvard Library.');
        expect(libraryPanelView(snapshot(null, {}, 'unknown'), NOW, { closingIn: 5_000, givesUpIn: null }).step).toBeNull();
    });

    it('words how each paper ended', () => {
        expect(lastText('needs_check', 'consent_page', 'Harvard Library')).toBe('Stopped: the publisher asks to confirm sharing your sign-in.');
        expect(lastText('needs_check', 'check_not_cleared', 'Harvard Library')).toBe("Stopped at the publisher's check.");
        expect(lastText('no_pdf', 'pdf_link_refused', 'Harvard Library')).toBe("The publisher didn't send a PDF.");
        expect(lastText('cancelled', undefined, 'Harvard Library')).toBe('Stopped.');
        expect(lastText('no_pdf', 'not_saved', 'Harvard Library')).toBe("The PDF couldn't be saved in Zotero.");
        expect(lastText('no_pdf', 'page_not_loaded', 'Harvard Library')).toBe("The publisher's page didn't finish loading.");
        expect(countdown(65_000)).toBe('1:05');
        expect(countdown(900)).toBe('1 s');
    });
});
