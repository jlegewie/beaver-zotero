import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { pdfHistoryEvidence } from '../../../../../src/services/pdfRecovery/historyEvidence';
import { PDF_FETCH_SAVED_EVENT } from '../../../../../src/services/pdfFetchHistory';
import { libraryRefForLibraryID, resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { accountGenerationAtom, searchableLibraryIdsAtom } from '../../../../atoms/profile';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import type { ItemPdf } from './useImportedPdfs';

/** Look up only the PDFs the expanded card can open. An attachment replacement invalidates its credit. */
export function usePdfAttribution(actions: ItemCreatingAgentAction[], pdfs?: Map<string, ItemPdf>) {
    const generation = useAtomValue(accountGenerationAtom);
    const searchable = useAtomValue(searchableLibraryIdsAtom);
    const rows = actions.flatMap(action => {
        const result = action.result_data;
        if (!pdfs || action.status !== 'applied' || !result?.zotero_key) return [];
        const libraryId = resolveLibraryRef(result);
        if (!libraryId || !searchable.includes(libraryId)) return [];
        const ref = libraryRefForLibraryID(libraryId);
        const key = pdfs.get(`${libraryId}-${result.zotero_key}`)?.attachmentKey;
        return ref && key ? [{ id: action.id, libraryId, ref, item: result.zotero_key, key }] : [];
    });
    const signature = JSON.stringify([generation, rows]);
    const stable = useMemo(() => rows, [signature]);
    const [result, setResult] = useState<{ rows: typeof rows; names: Map<string, string> }>();
    useEffect(() => {
        if (!stable.length) return;
        let revision = 0;
        const refresh = async () => {
            const request = ++revision;
            const names = new Map<string, string>();
            for (let i = 0; i < stable.length; i += 100) {
                const batch = stable.slice(i, i + 100);
                const assertDispatch = () => {
                    const owner = Zotero.Beaver;
                    if (revision !== request || owner.account?.getGeneration() !== generation || !owner.libraryScopeInitialized
                        || batch.some(row => !owner.searchableLibraryIds?.includes(row.libraryId)
                            || libraryRefForLibraryID(row.libraryId) !== row.ref)) throw new Error('PDF out of scope');
                };
                assertDispatch();
                const { summaries } = await agentActionsService.pdfFetchSummaries(batch.map(row => row.id), { assertDispatch, timeoutMs: 15000 });
                assertDispatch();
                for (const row of batch) {
                    const summary = summaries.find(entry => entry.action_id === row.id);
                    const { retrievedThrough } = pdfHistoryEvidence(row, summary);
                    if (retrievedThrough) names.set(row.id, retrievedThrough);
                }
            }
            setResult({ rows: stable, names });
        };
        const read = () => { void refresh().catch(() => {}); };
        const runtime = tryGetWindowRuntime();
        const unsubscribe = runtime && Zotero.Beaver.runtime.subscribeWindow(runtime, PDF_FETCH_SAVED_EVENT, (id: string) => {
            if (stable.some(row => row.id === id)) read();
        });
        read();
        return () => { revision++; unsubscribe?.(); };
    }, [stable, generation]);
    return result?.rows === stable ? result.names : undefined;
}
