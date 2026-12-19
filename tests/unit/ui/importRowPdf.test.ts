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

    it.each([
        [attempt, 'Request timed out', 'Try again'],
        [{ ...attempt, detail: 'no_pdf_link' }, 'No PDF link found', 'Open article'],
        [{ ...attempt, outcome: 'needs_check', detail: 'check_on_pdf_link' }, 'Site check needed', 'Find PDF'],
        [{ ...attempt, library_config_id: 'previous' }, 'No PDF yet', 'Try MIT'],
        [{ ...attempt, library_config_id: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, skipped: true }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'needs_sign_in', detail: null }, 'No PDF yet', 'Find PDF'],
        [{ ...attempt, outcome: 'daily_limit', detail: null }, 'No PDF yet', 'Find PDF'],
        [undefined, 'No PDF yet', 'Find PDF'],
    ] as const)('uses the current route and ignores stale gates (%o)', async (last, reason, action) => {
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: last });
        await render(rowPdfView({ recovery, history, libraryName: 'MIT' }));
        expect([status().textContent, button().textContent]).toEqual([reason, action]);
    });

    it.each([
        ['other_article', 'Led to another paper'],
        ['off_publisher', 'Outside publisher’s site'],
        ['not_article', 'No PDF from library'],
    ])('restores %s and opens the intended DOI without replaying the library link', async (detail, reason) => {
        const launchURL = vi.fn();
        vi.stubGlobal('Zotero', { Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) }, launchURL });
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail } });
        await render(rowPdfView({ recovery, history }));
        expect([status().textContent, button().textContent]).toEqual([reason, 'Open article']);
        await act(async () => button().click());
        expect(launchURL).toHaveBeenCalledWith('https://doi.org/10.1234/example');
    });

    it.each(['current', 'reopened'])('keeps the library link on a %s publisher page row', async source => {
        const url = 'https://proxy.example.edu/login?url=https://doi.org/10.1234/example';
        const articleLink = vi.fn().mockResolvedValue(url);
        const launchURL = vi.fn();
        vi.stubGlobal('Zotero', {
            Items: { getByLibraryAndKeyAsync: async () => ({ loadDataType: vi.fn() }) },
            Beaver: { pdfRecovery: { library: { articleLink } } },
            launchURL,
        });
        const detail = 'publisher_page';
        const history = pdfHistoryEvidence(current, { ...summary, last_library_attempt: { ...attempt, detail } });
        await render(source === 'reopened' ? rowPdfView({ recovery, history }) : rowPdfView({ recovery: {
            paper: { ...paper, needsPdf: false, library: { waiting: false, outcome: 'no_pdf', detail } },
            state: 'library_ended', actionable: true,
        } }));
        expect([status().textContent, button().textContent]).toEqual(['Reached publisher’s site', 'Open article']);
        await act(async () => button().click());
        expect(articleLink).toHaveBeenCalledExactlyOnceWith('10.1234/example', 'no_pdf');
        expect(launchURL).toHaveBeenCalledExactlyOnceWith(url);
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
