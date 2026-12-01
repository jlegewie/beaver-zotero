// @vitest-environment jsdom

/**
 * Which imported papers the PDF recovery card offers, as the library has them
 * now: follows downloads that settle after the first render and the library's
 * current state, so labels built on it never go stale.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { PdfRecoveryPaper } from '../../../react/host/zotero/components/pdfRecovery/pdfRecoveryCardModel';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    taskListeners: [] as Array<(task: any) => void>,
    pdfKeys: new Set<string>(),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({
    getTasksForItem: () => [],
    subscribeToTasks: (listener: (task: any) => void) => {
        mocks.taskListeners.push(listener);
        return () => { mocks.taskListeners = mocks.taskListeners.filter((l) => l !== listener); };
    },
}));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => undefined }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { searchableLibraryIdsAtom: atom([1, 2]) };
});
vi.mock('../../../src/utils/attachmentFiles', () => ({
    filterPdfAttachments: async (ids: string[]) => ids.filter((id) => mocks.pdfKeys.has(id)),
}));
vi.mock('../../../src/utils/itemDisplayName', () => ({ getItemDisplayName: () => 'Kim 2025' }));
vi.mock('../../../src/services/pdfRecovery/itemPage', () => ({ itemPageUrl: () => 'https://doi.org/10.1016/x' }));

import { useRecoveryPapers } from '../../../react/host/zotero/components/pdfRecovery/usePdfRecoveryCard';

let root: Root | null = null;
let latest: PdfRecoveryPaper[] | null = null;
let blocked: Record<string, string> = {};
let searchable = [1, 2];

const item = (key: string) => ({
    key,
    deleted: false,
    isRegularItem: () => true,
    getAttachments: () => (mocks.pdfKeys.has(key) ? [key] : []),
    getDisplayTitle: () => `Paper ${key}`,
    getField: () => '',
});

function importAction(key: string, libraryId: number, overrides: Record<string, any> = {}): AgentAction {
    return {
        id: `action-${key}`,
        action_type: 'import_item',
        status: 'applied',
        proposed_data: { source: { kind: 'identifier' }, oa_status: 'hybrid', publisher_host: null },
        result_data: { library_id: libraryId, zotero_key: key, attachment_status: 'failed', ...overrides },
    } as unknown as AgentAction;
}

const Harness: React.FC<{ actions: AgentAction[] }> = ({ actions }) => {
    latest = useRecoveryPapers(actions);
    return null;
};

async function render(actions: AgentAction[]) {
    await act(async () => { root!.render(React.createElement(Harness, { actions })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

/** A PDF download for `key` settles in the background task registry. */
async function fetchSettles(key: string) {
    await act(async () => {
        mocks.taskListeners.forEach((listener) => listener({ type: 'pdf_fetch', itemKey: key, status: 'completed' }));
        await new Promise((resolve) => setTimeout(resolve, 300));
    });
}

const offered = () => (latest ?? []).filter((paper) => paper.needsPdf).map((paper) => paper.itemKey);

beforeEach(() => {
    blocked = {};
    searchable = [1, 2];
    mocks.taskListeners = [];
    mocks.pdfKeys = new Set();
    latest = null;
    (globalThis as any).Zotero = {
        VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0' },
        openInViewer: () => null,
        Beaver: {
            get libraryScopeInitialized() { return true; },
            get searchableLibraryIds() { return searchable; },
            pdfRecovery: { blockedHost: (libraryId: number, key: string) => blocked[`${libraryId}-${key}`] },
        },
        Libraries: { get: () => ({ editable: true, filesEditable: true }) },
        Items: {
            getByLibraryAndKeyAsync: async (_libraryId: number, key: string) => item(key),
            loadDataTypes: async () => {},
            get: () => false,
        },
        Notifier: { registerObserver: () => 'observer', unregisterObserver: () => {} },
    };
    root = createRoot(document.createElement('div'));
});

afterEach(() => {
    act(() => root?.unmount());
    root = null;
});

describe('useRecoveryPapers', () => {
    it('picks up a paper whose download is found blocked after the first render', async () => {
        const actions = [importAction('AAAA1111', 1)];
        await render(actions);
        expect(latest).toBeNull();

        blocked['1-AAAA1111'] = 'www.sciencedirect.com';
        await fetchSettles('AAAA1111');
        expect(offered()).toEqual(['AAAA1111']);
    });

    it('offers only papers that still lack a PDF in a library Beaver may write', async () => {
        mocks.pdfKeys.add('BBBB2222');
        searchable = [1];
        await render([
            importAction('AAAA1111', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('BBBB2222', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('CCCC3333', 2, { blocked_host: 'www.sciencedirect.com' }),
        ]);
        // BBBB2222 has its PDF now; CCCC3333's library is excluded: never
        // offered, but still described for the import card.
        expect(offered()).toEqual(['AAAA1111']);
        expect(latest?.map((paper) => [paper.itemKey, paper.hasPdf])).toEqual([['AAAA1111', false], ['BBBB2222', true], ['CCCC3333', false]]);
    });

    it('says which site each paper waits on', async () => {
        await render([
            importAction('AAAA1111', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('BBBB2222', 1, { blocked_host: 'academic.oup.com' }),
        ]);
        expect(latest?.map((paper) => [paper.itemKey, paper.siteHost])).toEqual([
            ['AAAA1111', 'www.sciencedirect.com'],
            ['BBBB2222', 'academic.oup.com'],
        ]);
    });
});
