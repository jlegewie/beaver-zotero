// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import ProcessingIssueGroupRow from '../../../react/components/preferences/ProcessingIssueList';

// The expanded page resolves items through Zotero; the header is what these tests cover.
const { hydrateItemListRows } = vi.hoisted(() => ({
    hydrateItemListRows: vi.fn(async () => []),
}));
vi.mock('../../../react/compat/legacyToolResults', () => ({ hydrateItemListRows }));
vi.mock('../../../react/components/agentRuns/toolResultViews/ItemListResultView', async () => {
    const React = await import('react');
    return { default: () => React.createElement('div', { 'data-item-list': true }) };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

async function render(props: Partial<React.ComponentProps<typeof ProcessingIssueGroupRow>>, check: (container: HTMLDivElement) => Promise<void> | void) {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store: createStore() }, React.createElement(ProcessingIssueGroupRow, {
            group: { reason: 'scanned', count: 3 },
            hasOcrAccess: false,
            ocrOnRead: 'unavailable',
            hasSearchAccess: false,
            issuesUpdatedAt: Date.now(),
            ...props,
        }))));
        await check(container);
    } finally {
        act(() => root.unmount());
    }
}
const buttonLabels = (container: HTMLElement) => Array.from(container.querySelectorAll('button')).map((node) => node.textContent?.trim());

it('marks scans without OCR access with a passive badge rather than a disabled action', async () => {
    await render({}, (container) => {
        expect(container.textContent).toContain('Scanned files without a text layer');
        expect(container.textContent).toContain('Coming soon');
        expect(buttonLabels(container)).not.toContain('Coming soon');
        expect(buttonLabels(container)).not.toContain('Supported soon');
        expect(buttonLabels(container)).not.toContain('Retry all');
    });
});

it('points a user without a plan to the plans, without the badge, once OCR is offered', async () => {
    await render({ ocrOnRead: 'unavailable', ocrMaxPages: 50 }, (container) => {
        expect(container.textContent).toContain('Beaver plans include OCR, which reads scans of up to 50 pages.');
        expect(container.textContent).not.toContain('Coming soon');
    });
});

it('drops the badge once the account may read scans with OCR', async () => {
    await render({ ocrOnRead: 'on' }, (container) => {
        expect(container.textContent).toContain('Beaver recognizes their text with OCR when it reads them.');
        expect(container.textContent).not.toContain('Coming soon');
    });
    await render({ ocrOnRead: 'needs_consent' }, (container) => {
        expect(container.textContent).toContain('Turn on "Read scanned PDFs"');
        expect(container.textContent).not.toContain('Coming soon');
    });
});

it('states the OCR page limit for scans, since scans over it stay unread', async () => {
    await render({ ocrOnRead: 'on', ocrMaxPages: 50 }, (container) => {
        expect(container.textContent).toContain('Scans of up to 50 pages are read with OCR. Longer scans can only be viewed.');
    });
    await render({ ocrOnRead: 'needs_consent', ocrMaxPages: 50 }, (container) => {
        expect(container.textContent).toContain('Turn on "Read scanned PDFs" to read scans of up to 50 pages.');
    });
    // A recorded rejection may predate the current limit, so that copy names no number.
    await render({ group: { reason: 'ocr_page_cap', count: 1 }, ocrOnRead: 'on', ocrMaxPages: 50 }, (container) => {
        expect(container.textContent).toContain('These scans exceeded the OCR page limit');
        expect(container.textContent).not.toContain('50-page');
    });
});

it('offers Retry all only for retryable reasons and routes it to the group', async () => {
    const onRetry = vi.fn(async () => undefined);
    await render({ group: { reason: 'file_unavailable', count: 2 }, onRetry }, async (container) => {
        const retry = Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.trim() === 'Retry all')!;
        expect(retry).toBeDefined();
        await act(async () => retry.click());
        expect(onRetry).toHaveBeenCalledWith('file_unavailable', null);
    });
    await render({ group: { reason: 'encrypted', count: 1 }, onRetry }, async (container) => {
        const retry = Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.trim() === 'Retry all')!;
        expect(retry).toBeDefined();
        await act(async () => retry.click());
        expect(onRetry).toHaveBeenCalledWith('encrypted', null);
    });
    await render({ group: { reason: 'unsupported', count: 1 }, onRetry }, (container) => {
        expect(buttonLabels(container)).not.toContain('Retry all');
    });
});

it('explains that unavailable OCR is temporary and retryable', async () => {
    const onRetry = vi.fn(async () => undefined);
    await render({ group: { reason: 'ocr_unavailable', count: 1 }, onRetry }, (container) => {
        expect(container.textContent).toContain('OCR temporarily unavailable');
        expect(container.textContent).toContain('retry automatically');
        expect(buttonLabels(container)).toContain('Retry all');
    });
});

it('keeps the current page visible while an issue refresh is in flight', async () => {
    let finishRefresh!: (items: Array<{ libraryId: number; zoteroKey: string }>) => void;
    const getProcessingIssuePage = vi.fn()
        .mockResolvedValueOnce([{ libraryId: 1, zoteroKey: 'AAAAAAAA' }])
        .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = { db: { getProcessingIssuePage } };
    const container = document.createElement('div');
    const root = createRoot(container);
    const props: React.ComponentProps<typeof ProcessingIssueGroupRow> = {
        group: { reason: 'no_text', count: 1 },
        hasOcrAccess: false,
        ocrOnRead: 'unavailable',
        hasSearchAccess: false,
        issuesUpdatedAt: 1,
    };
    try {
        await act(async () => root.render(React.createElement(ProcessingIssueGroupRow, props)));
        const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Show files: No readable text"]')!;
        await act(async () => toggle.click());
        expect(container.querySelector('[data-item-list]')).not.toBeNull();
        expect(container.textContent).not.toContain('Loading…');

        await act(async () => root.render(React.createElement(ProcessingIssueGroupRow, {
            ...props,
            issuesUpdatedAt: 2,
        })));
        expect(getProcessingIssuePage).toHaveBeenCalledTimes(2);
        expect(container.querySelector('[data-item-list]')).not.toBeNull();
        expect(container.textContent).not.toContain('Loading…');

        await act(async () => finishRefresh([{ libraryId: 1, zoteroKey: 'BBBBBBBB' }]));
        expect(container.querySelector('[data-item-list]')).not.toBeNull();
    } finally {
        act(() => root.unmount());
        Zotero.Beaver = previousBeaver;
    }
});
