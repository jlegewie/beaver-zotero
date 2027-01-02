// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { backgroundProcessingStatusAtom, type BackgroundProcessingStatus } from '../../../react/atoms/backgroundProcessing';
import { cloudConsentAtom, hasSearchIndexAccessAtom, ocrOnReadStateAtom } from '../../../react/atoms/profile';
import BackgroundProcessingSection from '../../../react/components/preferences/BackgroundProcessingSection';
import { OCR_CONSENT_DISCLOSURE } from '../../../react/components/cloudFeatures/cloudFeatures';

const { refresh, prefs, prepareCache, access } = vi.hoisted(() => ({
    refresh: vi.fn().mockResolvedValue(undefined),
    prepareCache: vi.fn().mockResolvedValue(1),
    prefs: { backgroundProcessingEnabled: true },
    access: { search: false },
}));
vi.mock('../../../src/services/backgroundProcessing/cachePreparation', () => ({ prepareUncachedFiles: prepareCache }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    const searchOverride = atom<boolean | null>(null);
    return {
        cloudConsentAtom: atom('pending'),
        accountGenerationAtom: atom(1),
        ocrOnReadStateAtom: atom<'on' | 'needs_consent' | 'unavailable'>('unavailable'),
        ocrMaxPagesAtom: atom<number | null>(500),
        hasSearchIndexAccessAtom: atom((get) => get(searchOverride) ?? access.search,
            (_get, set, value: boolean) => set(searchOverride, value)),
        cloudProductNameAtom: atom('Beaver Search'),
        localZoteroLibrariesAtom: atom([]),
        searchableLibraryIdsAtom: atom([]),
    };
});
vi.mock('../../../react/hooks/useBackgroundProcessingStatus', () => ({
    useBackgroundProcessingStatus: () => refresh,
}));
// Stand-in for the issue list: one group-level and one row-level retry control.
vi.mock('../../../react/components/preferences/ProcessingIssueList', async () => {
    const React = await import('react');
    return {
        default: ({ group, onRetry }: any) => React.createElement(
            'div',
            { 'data-issue-reason': group.reason },
            React.createElement('button', { 'data-retry': 'group', onClick: () => onRetry?.(group.reason, null) }, 'Retry all'),
            React.createElement('button', {
                'data-retry': 'row',
                onClick: () => onRetry?.(group.reason, [{ libraryId: 1, zoteroKey: 'CCCCCCCC' }]),
            }, 'Retry'),
        ),
    };
});
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs[key as keyof typeof prefs] === true,
    setPref: vi.fn(),
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
    vi.clearAllMocks();
    prefs.backgroundProcessingEnabled = true;
    access.search = false;
});

it('starts one pending file without rechecking five settled failures or rebuilding cached text', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 6, unreadable: 5 },
        issues: [{ reason: 'file_unavailable', count: 5 }],
        worker: { available: 1, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
    });
    const reconcileNow = vi.fn();
    const requestImmediateDrain = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        processingReconciler: { reconcileNow },
        backgroundExtractor: { requestImmediateDrain },
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Start now');
        expect(button).toBeDefined();
        await act(async () => button!.click());
        expect(reconcileNow).not.toHaveBeenCalled();
        const headline = container.querySelector<HTMLElement>('[role="status"]')!;
        expect(headline.textContent).toBe('1 file waiting');
        const substatus = headline.parentElement!.parentElement!.nextElementSibling as HTMLElement;
        expect(substatus.textContent).toBe('Starts after about 30 seconds without keyboard or mouse activity on your computer.');
        expect(substatus.style.whiteSpace).toBe('normal');
        expect(substatus.style.textOverflow).not.toBe('ellipsis');
        expect(requestImmediateDrain).toHaveBeenCalledOnce();
        expect(refresh).toHaveBeenCalledOnce();
        // Missing cached text must not expand the scope of Start now.
        expect(prepareCache).not.toHaveBeenCalled();
    } finally {
        act(() => root.unmount());
        Zotero.Beaver = previousBeaver;
    }
});

it('shows Start now disabled while a dispatcher blocker is set', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 1 },
        worker: { available: 1, deferred: 0, inFlight: 0, dispatchBlocker: 'sync_in_progress', drainNow: false, backlogGateOpen: false },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Start now') as HTMLButtonElement | undefined;
        expect(button).toBeDefined();
        expect(button!.disabled).toBe(true);
    } finally {
        act(() => root.unmount());
    }
});

it('cancels a Start now drain from Stop without touching the reconciler', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 3 },
        worker: { available: 2, deferred: 0, inFlight: 1, dispatchBlocker: null, drainNow: true, backlogGateOpen: true },
    });
    const cancelImmediateDrain = vi.fn();
    const reconcileNow = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        processingReconciler: { reconcileNow },
        backgroundExtractor: { cancelImmediateDrain },
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        const buttons = Array.from(container.querySelectorAll('button')).map((node) => node.textContent);
        expect(buttons).toContain('Stop');
        expect(buttons).not.toContain('Start now');
        const stop = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Stop');
        await act(async () => stop!.click());
        expect(cancelImmediateDrain).toHaveBeenCalledOnce();
        expect(reconcileNow).not.toHaveBeenCalled();
        expect(refresh).toHaveBeenCalledOnce();
        // The refreshed snapshot: drain off, gate shut, the current file still running.
        await act(async () => store.set(backgroundProcessingStatusAtom, {
            ...store.get(backgroundProcessingStatusAtom),
            worker: { available: 2, deferred: 0, inFlight: 1, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Finishing current file…');
        expect(Array.from(container.querySelectorAll('button')).map((node) => node.textContent)).not.toContain('Stop');
    } finally {
        act(() => root.unmount());
        Zotero.Beaver = previousBeaver;
    }
});

it('renders service progress unchanged across remounts, pauses, errors and discovery', async () => {
    const store = createStore();
    const progress = { runId: 1, startedAt: 1, finishedAt: null, total: 4000, pending: 3000,
        succeeded: 1000, problems: 0, removed: 0, discovering: false, discovered: 0 };
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom), updatedAt: 1, progress,
        worker: { available: 2999, deferred: 0, inFlight: 1, dispatchBlocker: null, drainNow: false, backlogGateOpen: true },
    });
    const assertProgress = (container: HTMLElement, done = 1000, total = 4000) => {
        const bar = container.querySelector('[role="progressbar"]')!;
        expect(bar.getAttribute('aria-valuenow')).toBe(String(done));
        expect(bar.getAttribute('aria-valuemax')).toBe(String(total));
    };
    await withView(store, async container => {
        assertProgress(container);
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing files…');
        const labels = Array.from(container.querySelectorAll('button')).map(node => node.textContent);
        expect(labels).not.toContain('Start now');
        expect(labels).not.toContain('Stop');
        for (const worker of [
            { available: 3000, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
            { available: 0, deferred: 3000, inFlight: 0, dispatchBlocker: null, drainNow: true, backlogGateOpen: true },
            { available: 3000, deferred: 0, inFlight: 0, dispatchBlocker: 'sync_in_progress', drainNow: true, backlogGateOpen: false },
        ]) {
            await act(async () => store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), worker }));
            assertProgress(container);
        }
        await act(async () => store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), error: 'temporary' }));
        assertProgress(container);
    });
    await withView(store, async container => {
        assertProgress(container);
        await act(async () => store.set(backgroundProcessingStatusAtom, {
            ...store.get(backgroundProcessingStatusAtom), error: null, progress: { ...progress, discovering: true },
        }));
        assertProgress(container);
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Checking for additional files…');
        await act(async () => store.set(backgroundProcessingStatusAtom, {
            ...store.get(backgroundProcessingStatusAtom), progress: { ...progress, total: 4003, pending: 3003, discovered: 3 },
        }));
        assertProgress(container, 1000, 4003);
        expect(container.textContent).not.toContain('additional attachments found');
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    });
});

it('shows cumulative problems instead of last-run outcomes or a completed progress bar', async () => {
    access.search = true;
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), updatedAt: 1,
        issues: [{ reason: 'file_unavailable', count: 3 }, { reason: 'index_failed', count: 2 }],
        progress: { runId: 1, startedAt: 1, finishedAt: 2, total: 4, pending: 0,
            succeeded: 2, problems: 1, removed: 1, discovering: false, discovered: 1 },
    });
    await withView(store, async container => {
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
        expect(container.textContent).toContain('5 files could not be read or indexed. See Problems');
        expect(container.textContent).not.toContain('See Problems below');
        expect(container.textContent).not.toContain('3 files could not be read.');
        expect(container.textContent).toContain('5 attachments could not be read or indexed.');
        expect(container.textContent).not.toContain('attachments ready');
        expect(container.textContent).not.toContain('attachment needs attention');
        expect(container.textContent).not.toContain('no longer included');
        expect(container.textContent).not.toContain('additional attachment');
        await act(async () => store.set(backgroundProcessingStatusAtom, {
            ...store.get(backgroundProcessingStatusAtom), error: 'temporary',
        }));
        expect(container.textContent).toContain('Last reported: 5 files could not be read or indexed.');
    });
});

it('replaces discovery with a settled status once the discovered file finishes', async () => {
    const store = createStore();
    const progress = { runId: 1, startedAt: 1, finishedAt: null, total: 1, pending: 0,
        succeeded: 1, problems: 0, removed: 0, discovering: true, discovered: 1 };
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom), updatedAt: 1, progress,
    });
    await withView(store, async container => {
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Checking for additional files…');
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
        await act(async () => store.set(backgroundProcessingStatusAtom, {
            ...store.get(backgroundProcessingStatusAtom), progress: { ...progress, discovering: false, finishedAt: 2 },
        }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
        expect(container.textContent).not.toContain('additional attachment');
        expect(container.textContent).not.toContain('1 of 1');
    });
});

it('leaves unreadable files to the issue list instead of a red status headline', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 3, readable: 2, unreadable: 1 },
        issues: [{ reason: 'file_unavailable', count: 1 }],
        updatedAt: Date.now(),
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(Array.from(container.querySelectorAll('button')).some((node) => node.textContent === 'Start now')).toBe(false);
        expect(container.textContent).toContain('1 attachment could not be read or indexed');
        expect(container.textContent).not.toContain('Libraries to Process');
    } finally {
        act(() => root.unmount());
    }
});

it.each(['group', 'row'])('routes a %s retry through the reconciler and refreshes', async (level) => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 1, unreadable: 1 },
        issues: [{ reason: 'extract_failed', count: 1 }],
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
    });
    const groupRefs = [{ libraryId: 1, zoteroKey: 'AAAAAAAA' }, { libraryId: 1, zoteroKey: 'BBBBBBBB' }];
    const rowRefs = [{ libraryId: 1, zoteroKey: 'CCCCCCCC' }];
    const getProcessingIssueRefs = vi.fn(async () => groupRefs);
    const retryAttachments = vi.fn(async () => 1);
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        db: { getProcessingIssueRefs },
        processingReconciler: { retryAttachments },
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        const button = container.querySelector<HTMLButtonElement>(`button[data-retry="${level}"]`);
        expect(button).not.toBeNull();
        await act(async () => button!.click());
        if (level === 'group') {
            expect(getProcessingIssueRefs).toHaveBeenCalledWith(
                { hasOcrAccess: false, hasSearchIndexAccess: false }, 'extract_failed',
            );
            expect(retryAttachments).toHaveBeenCalledWith(groupRefs);
        } else {
            expect(getProcessingIssueRefs).not.toHaveBeenCalled();
            expect(retryAttachments).toHaveBeenCalledWith(rowRefs);
        }
        expect(refresh).toHaveBeenCalledOnce();
    } finally {
        act(() => root.unmount());
        Zotero.Beaver = previousBeaver;
    }
});

async function withView(store: ReturnType<typeof createStore>, check: (container: HTMLDivElement) => Promise<void> | void) {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(BackgroundProcessingSection))));
        await check(container);
    } finally {
        act(() => root.unmount());
    }
}
const cacheStats = {
    cached_document_count: 2, metadata_count: 4, payload_count: 3,
    payload_total_bytes: 1024 * 1024, payload_budget_bytes: 2 * 1024 * 1024,
    payload_cache_dir: '/cache',
};
it('keeps known problems visible with background processing off, without status, cache, or schedule controls', async () => {
    prefs.backgroundProcessingEnabled = false;
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        documentCache: cacheStats, updatedAt: Date.now(), issues: [{ reason: 'file_unavailable', count: 1 }],
    });
    await withView(store, (container) => {
        expect(container.textContent).toContain('Process files ahead of time while your computer is idle for faster responses.');
        expect(container.textContent).not.toContain('documents cached');
        expect(container.textContent).not.toContain('Clear local cache');
        expect(container.textContent).toContain('Of the files Beaver has processed so far, 1 attachment could not be read or indexed.');
        expect(container.textContent).not.toContain('Full-text Search');
        expect(container.querySelector('[role="status"]')).toBeNull();
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
        expect(container.querySelector('[aria-label="Also run while Zotero is in use"]')).toBeNull();
        expect(container.querySelector('[data-retry="group"]')).not.toBeNull();
    });
});
it('lists server indexing problems in one line and keeps the settled headline neutral', async () => {
    const store = createStore();
    access.search = true;
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 2, readable: 2 },
        issues: [{ reason: 'index_failed', count: 2 }],
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        coverage: { namespace_exists: true, approx_row_count: 1000, documents: [] },
        coverageUpdatedAt: Date.now(),
    });
    await withView(store, (container) => {
        expect(container.textContent).not.toContain('Full-text Search');
        expect(container.textContent).toContain('Keep Full-Text Search Up to Date');
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(container.textContent).toContain('2 files could not be indexed. See Problems');
        expect(container.textContent).not.toContain('files could not be read');
        expect(container.textContent).not.toContain('Last checked');
        expect(container.textContent).not.toContain('index available');
        expect(container.textContent).not.toContain('Updates paused.');
        expect(container.textContent).toContain('2 attachments could not be read or indexed');
        expect(container.querySelector('[data-issue-reason="index_failed"]')).not.toBeNull();
    });
});
it('hides stale indexing issues immediately when search access is revoked', async () => {
    const store = createStore();
    access.search = true;
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 3, readable: 2, unreadable: 1 },
        issues: [{ reason: 'index_failed', count: 2 }, { reason: 'file_unavailable', count: 1 }],
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
    });
    await withView(store, async (container) => {
        expect(container.textContent).toContain('3 files could not be read or indexed. See Problems');
        const link = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'See Problems')!;
        const heading = Array.from(container.querySelectorAll('[role="heading"]')).find((node) => node.textContent === 'Problems')!.firstElementChild as HTMLElement;
        const scroll = vi.fn();
        heading.scrollIntoView = scroll;
        const focus = vi.spyOn(heading, 'focus');
        await act(async () => link.click());
        expect(scroll).toHaveBeenCalledWith({ block: 'start' });
        expect(focus).toHaveBeenCalledWith({ preventScroll: true });
        await act(async () => store.set(hasSearchIndexAccessAtom as any, false));
        expect(container.textContent).not.toContain('could not be indexed');
        expect(container.textContent).toContain('1 file could not be read. See Problems');
        expect(container.querySelector('[data-issue-reason="index_failed"]')).toBeNull();
        expect(container.querySelector('[data-issue-reason="file_unavailable"]')).not.toBeNull();
        expect(container.textContent).toContain('1 attachment could not be read or indexed.');
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(store.get(backgroundProcessingStatusAtom).issues).toHaveLength(2);
    });
});

it('never displays indexing problems from a stale snapshot without search access', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(), issues: [{ reason: 'index_failed', count: 2 }],
    });
    await withView(store, (container) => {
        expect(container.textContent).not.toContain('could not be indexed');
        expect(container.querySelector('[data-issue-reason="index_failed"]')).toBeNull();
        expect(container.textContent).toContain('No problems found');
    });
});

function settledSearch(store: ReturnType<typeof createStore>, overrides: Partial<BackgroundProcessingStatus>) {
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 2, readable: 2 },
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        coverage: { namespace_exists: true, approx_row_count: 1000, documents: [] },
        coverageUpdatedAt: Date.now(),
        ...overrides,
    });
}

it('promises full-text search is current only when the index answered and holds every file', async () => {
    const store = createStore();
    access.search = true;
    settledSearch(store, {});
    await withView(store, async (container) => {
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Full-text search is up to date');
        expect(container.textContent).not.toContain('Last checked');
        expect(container.textContent).not.toContain('could not be checked');
        await act(async () => settledSearch(store, { issues: [{ reason: 'index_failed', count: 1 }] }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        await act(async () => settledSearch(store, { coverage: { namespace_exists: false, approx_row_count: 0, documents: [] } }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(container.textContent).not.toContain('not built yet');
    });
});

it('reports a failed index check under the status instead of a stale last-known line', async () => {
    const store = createStore();
    access.search = true;
    settledSearch(store, { coverageError: 'Could not check search coverage.' });
    await withView(store, async (container) => {
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(container.textContent).toContain('The search index could not be checked. Beaver will try again.');
        expect(container.textContent).not.toContain('Last known status');
        await act(async () => settledSearch(store, { coverageError: null }));
        expect(container.textContent).not.toContain('could not be checked');
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Full-text search is up to date');
    });
});

it('never mentions the search index without search access', async () => {
    const store = createStore();
    settledSearch(store, { coverageError: 'Could not check search coverage.' });
    await withView(store, (container) => {
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing finished');
        expect(container.textContent).not.toContain('search index');
        expect(container.textContent).not.toContain('Full-text search');
    });
});

it('restores evicted cached text from a separate Cached text row once the backlog is settled', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 2, readable: 2 },
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
    });
    const reconcileNow = vi.fn(async () => undefined);
    const requestImmediateDrain = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        processingReconciler: { reconcileNow },
        backgroundExtractor: { requestImmediateDrain },
    };
    try {
        await withView(store, async (container) => {
            expect(container.textContent).not.toContain('Process uncached files');
            expect(container.textContent).not.toContain('Prepare previously processed files');
            // The status row stays about processing; the cache gets its own row.
            const headline = container.querySelector<HTMLElement>('[role="status"]')!;
            expect(headline.textContent).toBe('Processing finished');
            expect(headline.parentElement!.parentElement!.nextElementSibling!.textContent)
                .toBe('Beaver processes new and changed files automatically.');
            expect(container.textContent).toContain('Cached text');
            expect(container.textContent).toContain('Some processed files are no longer cached.');
            const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Rebuild cache')!;
            expect(button).toBeDefined();
            await act(async () => button.click());
            expect(reconcileNow).not.toHaveBeenCalled();
            expect(prepareCache).toHaveBeenCalledOnce();
            expect(requestImmediateDrain).toHaveBeenCalledOnce();
            expect(refresh).toHaveBeenCalledOnce();
            await act(async () => store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
                documentCache: { ...cacheStats, can_prepare_uncached_files: false },
            }));
            expect(Array.from(container.querySelectorAll('button')).some((node) => node.textContent === 'Rebuild cache')).toBe(false);
            expect(container.textContent).not.toContain('Cached text');
        });
    } finally {
        Zotero.Beaver = previousBeaver;
    }
});

it('withholds the Cached text row while files are still waiting or running', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 3, readable: 2 },
        worker: { available: 1, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
    });
    await withView(store, async (container) => {
        expect(container.querySelector('[role="status"]')?.textContent).toBe('1 file waiting');
        expect(container.textContent).not.toContain('Cached text');
        await act(async () => store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
            worker: { available: 1, deferred: 0, inFlight: 1, dispatchBlocker: null, drainNow: true, backlogGateOpen: true },
        }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Processing files…');
        expect(container.textContent).not.toContain('Cached text');
        await act(async () => store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
            ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 3, readable: 3 },
            worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        }));
        expect(container.textContent).toContain('Cached text');
    });
});

it('does not restore cached text while background processing is off', async () => {
    prefs.backgroundProcessingEnabled = false;
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
    });
    await withView(store, (container) => {
        expect(Array.from(container.querySelectorAll('button')).some((node) => node.textContent === 'Rebuild cache')).toBe(false);
        expect(container.textContent).not.toContain('Cached text');
    });
});

it('surfaces a failed cache restoration on the page and still drains what was queued', async () => {
    prepareCache.mockRejectedValueOnce(new Error('No room in the cache.'));
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 2, readable: 2 },
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
    });
    const requestImmediateDrain = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        processingReconciler: { reconcileNow: vi.fn(async () => undefined) },
        backgroundExtractor: { requestImmediateDrain },
    };
    try {
        await withView(store, async (container) => {
            const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Rebuild cache')!;
            await act(async () => button.click());
            expect(container.querySelector('[role="alert"]')?.textContent).toContain('No room in the cache.');
            expect(requestImmediateDrain).toHaveBeenCalledOnce();
        });
    } finally {
        Zotero.Beaver = previousBeaver;
    }
});

it('rebuilds cached text independently of reconciliation', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 2, readable: 2 },
        worker: { available: 0, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
        documentCache: { ...cacheStats, can_prepare_uncached_files: true },
    });
    const requestImmediateDrain = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        processingReconciler: { reconcileNow: vi.fn(async () => { throw new Error('ledger locked'); }) },
        backgroundExtractor: { requestImmediateDrain },
    };
    try {
        await withView(store, async (container) => {
            const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.startsWith('Rebuild cache'))!;
            await act(async () => button.click());
            expect(prepareCache).toHaveBeenCalledOnce();
            expect(requestImmediateDrain).toHaveBeenCalledOnce();
            expect(refresh).toHaveBeenCalledOnce();
            expect(container.querySelector('[role="alert"]')).toBeNull();
        });
    } finally {
        Zotero.Beaver = previousBeaver;
    }
});

it('disables Start now until the status refresh completes', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, {
        ...store.get(backgroundProcessingStatusAtom),
        ledger: { ...store.get(backgroundProcessingStatusAtom).ledger, total: 1 },
        worker: { available: 1, deferred: 0, inFlight: 0, dispatchBlocker: null, drainNow: false, backlogGateOpen: false },
    });
    let finishRefresh!: () => void;
    refresh.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
    const requestImmediateDrain = vi.fn();
    const previousBeaver = Zotero.Beaver;
    (Zotero as any).Beaver = {
        backgroundExtractor: { requestImmediateDrain },
    };
    try {
        await withView(store, async (container) => {
            const find = () => Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.startsWith('Start now')) as HTMLButtonElement;
            expect(find().disabled).toBe(false);
            await act(async () => find().click());
            expect(find().disabled).toBe(true);
            await act(async () => find().click());
            expect(requestImmediateDrain).toHaveBeenCalledOnce();
            await act(async () => finishRefresh());
            expect(find().disabled).toBe(false);
        });
    } finally {
        Zotero.Beaver = previousBeaver;
    }
});

it('lists metadata search failures under Problems with a Rebuild action and a summary that agrees', async () => {
    const reindex = vi.fn();
    (Zotero as any).Beaver = { ...Zotero.Beaver, background: { reindex } };
    const { embeddingIndexStateAtom } = await import('../../../react/atoms/embeddingIndex');
    const store = createStore();
    store.set(embeddingIndexStateAtom, { ...store.get(embeddingIndexStateAtom), failedItems: 3 });
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), updatedAt: Date.now() });
    await withView(store, async (container) => {
        expect(container.textContent).toContain('3 items missing from metadata search');
        expect(container.textContent).toContain('Metadata search needs attention.');
        expect(container.textContent).not.toContain('No problems found');
        const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Rebuild')!;
        expect(button).toBeDefined();
        await act(async () => button.click());
        expect(reindex).toHaveBeenCalledTimes(1);
        await act(async () => store.set(embeddingIndexStateAtom, { ...store.get(embeddingIndexStateAtom), failedItems: 0 }));
        expect(container.textContent).not.toContain('missing from metadata search');
        expect(container.textContent).toContain('No problems found in the files Beaver has processed so far.');
    });
});

it('unregisters its pref observer when the page unmounts', async () => {
    const token = Symbol('enabled-pref');
    const registerObserver = vi.fn(() => token);
    const unregisterObserver = vi.fn();
    const previousPrefs = (Zotero as any).Prefs;
    (Zotero as any).Prefs = { ...previousPrefs, registerObserver, unregisterObserver };
    try {
        const store = createStore();
        store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), updatedAt: Date.now() });
        await withView(store, () => {
            expect(registerObserver).toHaveBeenCalledWith('extensions.zotero.beaver.backgroundProcessingEnabled', expect.any(Function), true);
            expect(unregisterObserver).not.toHaveBeenCalled();
        });
        expect(unregisterObserver).toHaveBeenCalledWith(token);
    } finally {
        (Zotero as any).Prefs = previousPrefs;
    }
});

it('keeps previously reported problems listed when the status read itself fails', async () => {
    const store = createStore();
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom),
        updatedAt: Date.now(), error: 'db locked', issues: [{ reason: 'extract_failed', count: 2 }],
    });
    await withView(store, (container) => {
        expect(container.textContent).toContain('Could not update the list of problems. Previously reported problems are shown below.');
        expect(container.querySelector('[data-issue-reason="extract_failed"]')).not.toBeNull();
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Status unavailable');
    });
});

it('reports a metadata index error without failed items, and disables Rebuild while indexing', async () => {
    const { embeddingIndexStateAtom } = await import('../../../react/atoms/embeddingIndex');
    const store = createStore();
    store.set(embeddingIndexStateAtom, { ...store.get(embeddingIndexStateAtom), status: 'error', error: 'quota exceeded' });
    store.set(backgroundProcessingStatusAtom, { ...store.get(backgroundProcessingStatusAtom), updatedAt: Date.now() });
    await withView(store, async (container) => {
        expect(container.textContent).toContain('Metadata search index needs attention');
        expect(container.textContent).toContain('The last index update failed: quota exceeded');
        expect(container.textContent).toContain('Metadata search needs attention.');
        await act(async () => store.set(embeddingIndexStateAtom, { ...store.get(embeddingIndexStateAtom), status: 'indexing', failedItems: 1 }));
        const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.startsWith('Rebuilding…')) as HTMLButtonElement;
        expect(button).toBeDefined();
        expect(button.disabled).toBe(true);
    });
});

it.each(['pending', 'declined', 'accepted'] as const)('locks accepted cloud preparation and leaves consent %s to the Libraries & Files banner', async consent => {
    access.search = true;
    const store = createStore();
    store.set(cloudConsentAtom, consent);
    await withView(store, async container => {
        const toggle = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
        expect(toggle.disabled).toBe(consent === 'accepted');
        expect(container.textContent).not.toContain('Accept and turn on');
        expect(container.textContent).toContain(consent === 'accepted'
            ? 'Required for full-text search.'
            : 'Process files ahead of time');
        expect(container.textContent).not.toContain('Use Start now');
    });
});

it('locks background processing for full-text search only; OCR access does not lock it', async () => {
    const store = createStore();
    store.set(cloudConsentAtom, 'accepted');
    store.set(ocrOnReadStateAtom as any, 'on');
    await withView(store, async container => {
        expect(container.textContent).toContain('Process Files in the Background');
        expect(container.textContent).not.toContain('Required for');
        expect((container.querySelector('input[aria-label="Process files in the background"]') as HTMLInputElement).disabled).toBe(false);
        await act(async () => store.set(hasSearchIndexAccessAtom as any, true));
        expect(container.textContent).toContain('Keep Full-Text Search Up to Date');
        expect(container.textContent).toContain('Required for full-text search.');
    });
});

it('offers "Read scanned PDFs" to accounts that may OCR and saves the answer on the backend', async () => {
    const updateOcrConsent = vi.fn(async () => undefined);
    (Zotero.Beaver as any).account = { ...(Zotero.Beaver as any).account, updateOcrConsent };
    const store = createStore();
    await withView(store, async container => {
        expect(container.textContent).not.toContain('Read scanned PDFs');
        await act(async () => store.set(ocrOnReadStateAtom as any, 'needs_consent'));
        expect(container.textContent).toContain('Read scanned PDFs');
        expect(container.textContent).toContain(OCR_CONSENT_DISCLOSURE);
        expect(container.textContent).toContain('Works for scans of up to 500 pages.');
        expect(container.textContent).toContain('Powered by Datalab');
        const toggle = container.querySelector('input[aria-label="Read scanned PDFs"]') as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        await act(async () => toggle.click());
        expect(updateOcrConsent).toHaveBeenCalledWith(true);
        await act(async () => store.set(ocrOnReadStateAtom as any, 'on'));
        expect((container.querySelector('input[aria-label="Read scanned PDFs"]') as HTMLInputElement).checked).toBe(true);
    });
});
