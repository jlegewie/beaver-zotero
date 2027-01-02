// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { usePdfHistory } from '../../../react/host/zotero/components/importCard/usePdfHistory';
import { PDF_FETCH_SAVED_EVENT } from '../../../src/services/pdfFetchHistory';
import { PDF_HISTORY_CHANGED } from '../../../src/services/pdfHistoryStore';

const summaries = vi.hoisted(() => vi.fn());
vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
    agentActionsService: { pdfFetchSummaries: summaries },
}));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => ({}) }));
vi.mock('../../../react/atoms/profile', () => ({ accountGenerationAtom: 1, searchableLibraryIdsAtom: [1] }));
vi.mock('jotai', () => ({ useAtomValue: (atom: unknown) => atom }));

it('invalidates only the changed paper when a confirmed write is followed by an offline refresh', async () => {
    const keys = ['PAPER222', 'PAPER333'];
    const actions = keys.map(id => ({ id, status: 'applied' as const, result_data: { library_id: 1, library_ref: 'u', zotero_key: id } }));
    const hooks = new Map<string, (value: unknown) => void>();
    const read = vi.fn().mockResolvedValueOnce(new Map(keys.map(key => ['1-' + key, []]))).mockRejectedValue(new Error('offline'));
    summaries.mockResolvedValueOnce({ summaries: keys.map(id => ({
        action_id: id, zotero_key: id, library_ref: 'u', saved_attachments: [], last_failure: { reason: 'timeout' },
    })) }).mockRejectedValue(new Error('offline'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Zotero', {
        Libraries: { userLibraryID: 1 },
        Beaver: {
            db: { pdfHistory: { read } }, account: { getGeneration: () => 1 },
            searchableLibraryIds: [1], libraryScopeInitialized: true,
            runtime: { subscribeWindow: (_: unknown, event: string, callback: (value: unknown) => void) => {
                hooks.set(event, callback);
                return () => hooks.delete(event);
            } },
        },
    });
    const root = createRoot(document.createElement('div'));
    let evidence: ReturnType<typeof usePdfHistory>;
    function Probe() {
        evidence = usePdfHistory(actions as any, new Map(keys.map(key => ['1-' + key, { fetching: false }])) as any, 'route');
        return null;
    }
    const rows = () => keys.map(key => evidence?.get(key));
    try {
        await act(async () => root.render(React.createElement(Probe)));
        expect(rows()).toMatchObject([{ newRoute: true }, { newRoute: true }]);
        await act(async () => hooks.get(PDF_HISTORY_CHANGED)!({ libraryId: 1, itemKey: keys[0] }));
        expect(summaries).toHaveBeenCalledTimes(1);
        expect(rows()).toMatchObject([{ newRoute: false, known: true }, { newRoute: true }]);
        await act(async () => hooks.get(PDF_FETCH_SAVED_EVENT)!(keys[0]));
        expect(rows()).toMatchObject([{ known: false }, { known: true, newRoute: true }]);
    } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
    }
});
