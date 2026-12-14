// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

it('explains the library limit alongside a Get PDF button for another site', async () => {
    const start = vi.fn();
    vi.stubGlobal('Zotero', { Beaver: { pdfRecovery: { start } } });
    const other = { ...paper, itemKey: 'B', siteHost: 'www.sciencedirect.com', library: undefined };
    const model = pdfRecoveryCardModel([
        { ...paper, needsPdf: false, library: { outcome: 'daily_limit', waiting: false } },
        other,
    ], null)!;
    await act(async () => root.render(React.createElement(ImportPdfTray, { model, cardKey: 'run-1' })));
    expect(container.textContent).toContain('40 attempts today');
    expect(container.textContent).toContain('ScienceDirect blocked 1 PDF');
    expect(button().textContent).toBe('Get PDF');
    await act(async () => button().click());
    expect(start).toHaveBeenCalledExactlyOnceWith('run-1', [other]);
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
    ['no_direct_link', 'No university sign-in link'],
    ['not_set_up', 'Publisher didn’t start sign-in'],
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
    expect(button().textContent).toBe('Get PDF');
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
        view: { kind: 'get', paper }, inBatch: true, vpn: false, needsSignIn: true, onFetch,
    })));
    expect(status()).toBe(label);
    expect(label.textContent).toBe('Sign-in needed');
    expect(button()).toBe(control);
    expect(control.disabled).toBe(true);
    expect(control.style.visibility).toBe('hidden');
    await render({ kind: 'open', attachmentId: 7 });
    expect(button()).toBe(control);
    expect(control.textContent).toBe('Open PDF');
    expect(control.disabled).toBe(false);
});
