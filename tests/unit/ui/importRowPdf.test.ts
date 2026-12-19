// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { pdfHistoryEvidence } from '../../../src/services/pdfRecovery/historyEvidence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImportRowPdf } from '../../../react/host/zotero/components/importCard/ImportRowPdf';
import { ImportPdfTray } from '../../../react/host/zotero/components/importCard/ImportPdfTray';
import { pdfRecoveryCardModel } from '../../../react/host/zotero/components/pdfRecovery/pdfRecoveryCardModel';
import { rowPdfView, type RowPdfView } from '../../../react/host/zotero/components/importCard/importCardRows';
import { viewAttachment } from '../../../react/runtime/navigation';

vi.mock('../../../react/runtime/navigation', () => ({ viewAttachment: vi.fn() }));
vi.mock('../../../src/services/pdfRecovery/itemPage', () => ({ itemDoi: () => '10.1234/example', itemPageUrl: () => 'https://doi.org/10.1234/example' }));

const paper = { libraryId: 1, itemKey: 'K', siteHost: 'library', needsPdf: true, hasPdf: false, library: { waiting: false } };
const onFetch = vi.fn();
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
const button = () => container.querySelector('button')!;
const status = () => container.querySelector('[role="status"]')!;
async function render(view: RowPdfView | null, vpn = false, needsSignIn = false) {
    await act(async () => root.render(React.createElement(ImportRowPdf, { view, vpn, needsSignIn, onFetch })));
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
});

it('explains the library limit alongside a Find PDF button for another site', async () => {
    const getPdfs = vi.fn();
    vi.stubGlobal('Zotero', { Beaver: { pdfRecovery: { getPdfs } } });
    const other = { ...paper, itemKey: 'B', siteHost: 'www.sciencedirect.com', library: undefined };
    const model = pdfRecoveryCardModel([
        { ...paper, needsPdf: false, library: { outcome: 'daily_limit', waiting: false } },
        other,
    ], null)!;
    await act(async () => root.render(React.createElement(ImportPdfTray, { model, cardKey: 'run-1' })));
    expect(container.textContent).toContain('40 PDF requests through your institution');
    expect(container.textContent).toContain('ScienceDirect blocked 1 PDF');
    expect(button().textContent).toBe('Find PDF');
    await act(async () => button().click());
    expect(getPdfs).toHaveBeenCalledExactlyOnceWith('run-1', [other]);
});

it('hands the full Find PDFs offer to the review window with its original references', async () => {
    const getPdfs = vi.fn();
    vi.stubGlobal('Zotero', { Beaver: { pdfRecovery: { getPdfs } } });
    const batch = [paper, { ...paper, itemKey: 'B', actionId: 'action-b' }];
    const model = pdfRecoveryCardModel(batch, null, { name: 'Library', state: 'live' })!;
    await act(async () => root.render(React.createElement(ImportPdfTray, { model, cardKey: 'run' })));
    expect(button().textContent).toBe('Find PDFs');
    await act(async () => button().click());
    expect(getPdfs).toHaveBeenCalledExactlyOnceWith('run', batch);
});

it('preserves the status and action nodes from request through progress and completion', async () => {
    await render(null);
    expect(status().textContent).toBe('PDF status unknown');
    await render({ kind: 'get', paper });
    const action = button();
    const label = status();
    await act(async () => action.click());
    expect(onFetch).toHaveBeenCalledWith({ kind: 'get', paper });
    await render({ kind: 'status', label: 'Getting PDF…', busy: true });
    expect(action.disabled).toBe(true);
    expect(action.style.visibility).toBe('hidden');
    expect(label.textContent).toBe('Getting PDF…');
    await render(rowPdfView({ recovery: { paper, state: 'failed', actionable: true }, library: { attachmentId: 7, fetching: false } }));
    expect(button()).toBe(action);
    expect(status()).toBe(label);
    expect(label.textContent).toBe('PDF saved');
    expect(action.textContent).toBe('Open PDF');
    await act(async () => action.click());
    expect(viewAttachment).toHaveBeenCalledWith(7);
});

it('shows the reason without hover and reports an unavailable article in place', async () => {
    const articleLink = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('https://example.org/article');
    const launchURL = vi.fn();
    vi.stubGlobal('Zotero', {
        Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) },
        Beaver: { pdfRecovery: { library: { articleLink } } },
        launchURL,
    });
    await render(rowPdfView({ recovery: {
        paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail: 'no_pdf_link' } },
        state: 'library_ended', actionable: true,
    } }));
    expect(status().textContent).toBe('No PDF link found');
    expect(button().textContent).toBe('Open article');
    await act(async () => button().click());
    expect(status().textContent).toBe('Couldn’t open article');
    expect(launchURL).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(launchURL).toHaveBeenCalledWith('https://example.org/article');
    expect(status().textContent).toBe('No PDF link found');
    await render(rowPdfView({ recovery: {
        paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail: 'not_provided' } },
        state: 'library_ended', actionable: true,
    } }));
    await act(async () => button().click());
    expect(launchURL).toHaveBeenLastCalledWith('https://doi.org/10.1234/example');
    expect(articleLink).toHaveBeenCalledTimes(2);
});

it.each([false, true])('offers another attempt for a DOI lookup failure (sign-in prompt %s)', async (needsSignIn) => {
    const view = rowPdfView({ recovery: {
        paper: { ...paper, library: { waiting: false, outcome: 'no_pdf', detail: 'doi_lookup_failed' } },
        state: 'failed', actionable: true,
    } });
    await render(view, false, needsSignIn);
    expect(status().textContent).toBe('DOI lookup failed');
    expect(button().textContent).toBe('Try again');
    await act(async () => button().click());
    expect(onFetch).toHaveBeenLastCalledWith(view);
});

it.each([
    ['publisher_sign_in', 'Publisher sign-in page'],
    ['page_unverified', 'Article not confirmed'],
] as const)('offers another attempt through the library after %s', async (detail, label) => {
    const view = rowPdfView({ recovery: {
        paper: { ...paper, library: { waiting: false, outcome: 'no_pdf', detail } },
        state: 'failed', actionable: true,
    } });
    await render(view);
    expect(status().textContent).toBe(label);
    expect(button().textContent).toBe('Try again');
});

it.each([
    ['other_article', 'Led to another paper', "The link led to another paper's page"],
    ['off_publisher', 'Outside publisher’s site', "The link ended outside the publisher's site"],
    ['publisher_page', 'Reached publisher’s site', "Beaver reached the publisher’s site but couldn’t confirm the article"],
    // An older attempt's catch-all claims nothing about the page.
    ['not_article', 'No PDF from library', "Beaver couldn't get the PDF through your institution"],
] as const)('ends the library offer after %s, naming only what Beaver knows', async (detail, label, tooltip) => {
    const view = rowPdfView({ recovery: {
        paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail } },
        state: 'library_ended', actionable: true,
    } });
    expect(view).toMatchObject({ kind: 'article', label: tooltip });
    await render(view);
    expect(status().textContent).toBe(label);
    expect(button().textContent).toBe('Open article');
    expect(container.textContent).not.toContain('Article not found');
});

it.each([
    ['no_direct_link', 'No university sign-in link'],
    ['not_set_up', 'Publisher didn’t start sign-in'],
    ['other_article', 'Led to another paper'],
    ['off_publisher', 'Outside publisher’s site'],
    ['sign_in_refused', 'Sign-in refused publisher'],
] as const)('opens the DOI directly for %s', async (detail, label) => {
    const launchURL = vi.fn();
    vi.stubGlobal('Zotero', {
        Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) },
        launchURL,
    });
    await render(rowPdfView({ recovery: {
        paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail } },
        state: 'library_ended', actionable: true,
    } }));
    expect(status().textContent).toBe(label);
    await act(async () => button().click());
    expect(launchURL).toHaveBeenCalledWith('https://doi.org/10.1234/example');
});

it('keeps the labels consistent with the group action for VPN, retries and sign-in', async () => {
    await render({ kind: 'get', paper }, true);
    expect(button().textContent).toBe('Find PDF');
    await render({ kind: 'retry', paper }, true);
    expect(button().textContent).toBe('Try again');
    await render({ kind: 'retry', paper }, false, true);
    expect(button().textContent).toBe('Sign in');
    await render({ kind: 'get', paper: { ...paper, library: { waiting: false, outcome: 'needs_sign_in' } } });
    expect(button().textContent).toBe('Sign in');
});

it('keeps the same PDF area when a pending paper joins a group download', async () => {
    await act(async () => root.render(React.createElement(ImportRowPdf, {
        view: null, fallback: 'PDF not checked', vpn: false, needsSignIn: false, onFetch,
    })));
    const label = status();
    const control = button();
    expect(label.textContent).toBe('PDF not checked');
    await act(async () => root.render(React.createElement(ImportRowPdf, {
        view: { kind: 'get', paper }, vpn: false, needsSignIn: true, onFetch,
    })));
    expect(status()).toBe(label);
    expect(label.textContent).toBe('Sign-in needed');
    expect(button()).toBe(control);
    expect(control.disabled).toBe(false);
    expect(control.textContent).toBe('Sign in');
    await render({ kind: 'open', attachmentId: 7 });
    expect(button()).toBe(control);
    expect(control.textContent).toBe('Open PDF');
    expect(control.disabled).toBe(false);
});

describe('expanded rows after reopening', () => {
    const current = { id: 'a', ref: 'u', item: 'K', key: null, libraryConfigId: 'active', canRetry: true };
    const summary = { action_id: 'a', library_ref: 'u', zotero_key: 'K', saved_attachments: [] };
    const attempt = { library_config_id: 'active', outcome: 'no_pdf', detail: 'timed_out' };
    const recovery = { paper, state: 'blocked', actionable: true } as const;

    async function expectArticleClick(route: 'direct' | 'library', outcome: 'daily_limit' | 'no_pdf') {
        const url = 'https://proxy.example.edu/login?url=https://doi.org/10.1234/example';
        const articleLink = vi.fn().mockResolvedValue(url);
        const launchURL = vi.fn();
        vi.stubGlobal('Zotero', {
            Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) },
            Beaver: { pdfRecovery: { library: { articleLink } } },
            launchURL,
        });
        await act(async () => button().click());
        expect(launchURL).toHaveBeenCalledExactlyOnceWith(route === 'direct' ? 'https://doi.org/10.1234/example' : url);
        if (route === 'library') expect(articleLink).toHaveBeenCalledExactlyOnceWith('10.1234/example', outcome);
        else expect(articleLink).not.toHaveBeenCalled();
    }

    it.each([
        [attempt, 'Request timed out', 'Try again'],
        [{ ...attempt, detail: 'no_pdf_link' }, 'No PDF link found', 'Open article'],
        [{ ...attempt, outcome: 'needs_check', detail: 'check_on_pdf_link' }, 'Site check needed', 'Find PDF'],
        [{ ...attempt, library_config_id: 'previous' }, 'No PDF yet', 'Try MIT'],
        [{ ...attempt, detail: 'pdf_link_refused', library_config_id: 'previous' }, 'No PDF yet', 'Try MIT'],
        [{ ...attempt, detail: 'pdf_link_refused', skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, detail: 'no_direct_link', skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, detail: 'doi_lookup_failed', skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'needs_check', detail: 'not_set_up', skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, detail: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, detail: 'pdf_link_refused', outcome: 'cancelled' }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, detail: 'unknown_detail' }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, library_config_id: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'needs_sign_in', detail: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'sign_in_failed', detail: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'daily_limit', detail: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'daily_limit', detail: 'not_set_up' }, 'No PDF yet', 'Find PDF'],
        [undefined, 'No PDF yet', 'Find PDF'],
    ] as const)('uses the current route and ignores stale gates (%o)', async (last, reason, action) => {
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: last });
        await render(rowPdfView({ recovery, history, libraryName: 'MIT' }));
        expect([status().textContent, button().textContent]).toEqual([reason, action]);
    });

    it.each([
        ['pdf_link_refused', 'Publisher sent no PDF', 'library'],
        ['pdf_link_not_pdf', 'Publisher sent no PDF', 'library'],
        ['no_pdf_link', 'No PDF link found', 'library'],
        ['publisher_page', 'Reached publisher’s site', 'library'],
        ['other_article', 'Led to another paper', 'direct'],
        ['off_publisher', 'Outside publisher’s site', 'direct'],
        ['not_article', 'No PDF from library', 'direct'],
        ['not_set_up', 'Publisher didn’t start sign-in', 'direct'],
        ['not_provided', 'Library link failed', 'direct'],
    ] as const)('keeps the same article destination for %s after reopening', async (detail, reason, route) => {
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail } });
        const live = rowPdfView({ recovery: {
            paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail } },
            state: 'library_ended', actionable: true,
        } });
        for (const view of [live, rowPdfView({ recovery, history })]) {
            await render(view);
            expect([status().textContent, button().textContent]).toEqual([reason, 'Open article']);
            await expectArticleClick(route, 'no_pdf');
        }
    });

    it.each(['timed_out', 'load_stalled', 'page_not_loaded', 'pdf_link_no_answer', 'not_saved',
        'publisher_sign_in', 'page_unverified'] as const)(
        'keeps an explicit retry for %s after reopening', async detail => {
            const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail } });
            expect(history.retry).toBe('suggest');
            const live = rowPdfView({ recovery: {
                paper: { ...paper, library: { waiting: false, outcome: 'no_pdf', detail } },
                state: 'failed', actionable: true,
            } });
            onFetch.mockClear();
            await render(live);
            const reason = status().textContent;
            expect(button().textContent).toBe('Try again');
            const reopened = rowPdfView({ recovery, history });
            await render(reopened);
            expect([status().textContent, button().textContent]).toEqual([reason, 'Try again']);
            expect(onFetch).not.toHaveBeenCalled();
            await act(async () => button().click());
            expect(onFetch).toHaveBeenCalledExactlyOnceWith(reopened);
        },
    );

    it.each(['no_pdf_link', 'pdf_link_refused', 'other_article'])('allows a fresh search after a saved PDF was removed (%s)', async detail => {
        const history = pdfHistoryEvidence(current, {
            ...summary, saved_attachments: [{ attachment_key: 'old' }], last_library_attempt: { ...attempt, detail },
        });
        await render(rowPdfView({ recovery, history }));
        expect(button().textContent).toBe('Find PDF');
    });

    it.each([
        [attempt, 'Request timed out', 'Try again'],
        [{ ...attempt, outcome: 'needs_check', detail: 'check_on_pdf_link' }, 'Site check needed', 'Find PDF'],
    ] as const)('keeps retry guidance after removal (%o)', async (last, reason, action) => {
        const history = pdfHistoryEvidence(current, {
            ...summary, saved_attachments: [{ attachment_key: 'old' }], last_library_attempt: last,
        });
        await render(rowPdfView({ recovery, history }));
        expect([status().textContent, button().textContent]).toEqual([reason, action]);
    });

    it('names a long new library in the tooltip, and waits for explicit user action', async () => {
        const libraryName = 'Massachusetts Institute of Technology';
        const history = pdfHistoryEvidence(current, { ...summary, last_failure: { reason: 'no_pdf_found' } });
        const view = rowPdfView({ recovery, history, libraryName });
        onFetch.mockClear();
        await render(view);
        expect(onFetch).not.toHaveBeenCalled();
        expect(button().textContent).toBe('Find PDF');
        expect(button().title).toContain(libraryName);
        await act(async () => button().click());
        expect(onFetch).toHaveBeenCalledExactlyOnceWith(view);
    });

    it.each([
        { detail: 'not_set_up', route: 'direct' },
        { last: { ...attempt, detail: 'other_article' }, route: 'direct' },
        { last: { ...attempt, detail: 'other_article', library_config_id: 'old' }, route: 'library' },
        { last: { ...attempt, detail: 'not_set_up', outcome: 'daily_limit' }, route: 'library' },
        { last: { ...attempt, detail: 'pdf_link_refused' }, route: 'library' },
        { last: attempt, route: 'library' },
        { last: { ...attempt, detail: 'other_article' }, removed: true, route: 'library' },
    ] as const)('keeps the daily limit and opens the appropriate article (%o)', async scenario => {
        const { detail, last, route, removed } = { detail: undefined, last: undefined, removed: false, ...scenario };
        const history = pdfHistoryEvidence(current, {
            ...summary, last_library_attempt: last, saved_attachments: removed ? [{ attachment_key: 'old' }] : [],
        });
        const limited = { ...paper, needsPdf: false, library: { waiting: false, outcome: 'daily_limit' as const, detail } };
        const view = rowPdfView({ recovery: { ...recovery, paper: limited, state: 'library_ended' }, history });
        await render(view);
        expect(status().textContent).toBe('Daily limit reached');
        await expectArticleClick(route, 'daily_limit');
    });

    it('clears a failed library link when history supplies a direct route for the same limited paper', async () => {
        const limited = { ...paper, needsPdf: false, library: { waiting: false, outcome: 'daily_limit' as const } };
        const row = { ...recovery, state: 'library_ended' as const, paper: limited };
        vi.stubGlobal('Zotero', {
            Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) },
            Beaver: { pdfRecovery: { library: { articleLink: async () => null } } },
        });
        await render(rowPdfView({ recovery: row }));
        await act(async () => button().click());
        expect(status().textContent).toBe('Couldn’t open article');
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail: 'other_article' } });
        await render(rowPdfView({ recovery: row, history }));
        expect(status().textContent).toBe('Daily limit reached');
        await expectArticleClick('direct', 'daily_limit');
    });

    it('prefers a current check to a saved article route', async () => {
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail: 'other_article' } });
        const checked = { ...paper, library: { waiting: false, outcome: 'needs_check' as const } };
        await render(rowPdfView({ recovery: { ...recovery, paper: checked }, history }));
        expect(container.textContent).toBe('Site check neededFind PDF');
    });

    it('lets a live sign-in, active download and a later save override a previous missing link', async () => {
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail: 'no_pdf_link' } });
        await render(rowPdfView({ recovery, history, needsSignIn: true }), false, true);
        expect(container.textContent).toBe('Sign-in neededSign in');
        await render(rowPdfView({ recovery, history, library: { fetching: true } }));
        expect(button().disabled).toBe(true);
        await render(rowPdfView({ recovery, history, library: { fetching: false, attachmentId: 31 } }));
        expect(container.textContent).toBe('PDF savedOpen PDF');
        expect(status().title).toBe('PDF saved');
    });
});
