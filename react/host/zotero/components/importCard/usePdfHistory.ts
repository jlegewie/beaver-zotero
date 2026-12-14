import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { agentActionsService, type PdfFetchSummary } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { pdfHistoryEvidence } from '../../../../../src/services/pdfRecovery/historyEvidence';
import { PDF_FETCH_SAVED_EVENT } from '../../../../../src/services/pdfFetchHistory';
import { libraryRefForLibraryID, resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { accountGenerationAtom, searchableLibraryIdsAtom } from '../../../../atoms/profile';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import type { ItemPdf } from './useImportedPdfs';

/** Read compact history only for the expanded card. Reinterpret it locally when the active library changes. */
export function usePdfHistory(actions: ItemCreatingAgentAction[], pdfs?: Map<string, ItemPdf>, libraryConfigId?: string) {
    const generation = useAtomValue(accountGenerationAtom);
    const searchable = useAtomValue(searchableLibraryIdsAtom);
    const rows = actions.flatMap(action => {
        const result = action.result_data;
        if (!pdfs || action.status !== 'applied' || !result?.zotero_key) return [];
        const libraryId = resolveLibraryRef(result);
        if (!libraryId || !searchable.includes(libraryId)) return [];
        const ref = libraryRefForLibraryID(libraryId);
        return ref ? [{ id: action.id, libraryId, ref, item: result.zotero_key }] : [];
    });
    const signature = JSON.stringify([generation, rows]);
    const stable = useMemo(() => rows, [signature]);
    const [result, setResult] = useState<{ rows: typeof rows; history: Map<string, PdfFetchSummary> }>();
    useEffect(() => {
        if (!stable.length) return;
        let revision = 0;
        const refresh = async () => {
            const request = ++revision;
            const history = new Map<string, PdfFetchSummary>();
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
                    // Older responses lack a list of saved attachments.
                    if (summary && Array.isArray(summary.saved_attachments)) history.set(row.id, summary);
                }
            }
            setResult({ rows: stable, history });
        };
        const read = () => { void refresh().catch(() => {}); };
        const runtime = tryGetWindowRuntime();
        const unsubscribe = runtime && Zotero.Beaver.runtime.subscribeWindow(runtime, PDF_FETCH_SAVED_EVENT, (id: string) => {
            if (stable.some(row => row.id === id)) read();
        });
        read();
        return () => { revision++; unsubscribe?.(); };
    }, [stable, generation]);
    return useMemo(() => {
        if (!pdfs || result?.rows !== stable) return;
        const evidence = new Map<string, ReturnType<typeof pdfHistoryEvidence>>();
        for (const row of stable) {
            const pdf = pdfs.get(`${row.libraryId}-${row.item}`);
            if (!pdf || pdf.problem) continue;
            evidence.set(row.id, pdfHistoryEvidence({
                ...row, key: pdf.attachmentKey ?? null, libraryConfigId, active: pdf.fetching,
            }, result.history.get(row.id)));
        }
        return evidence;
    }, [result, stable, pdfs, libraryConfigId]);
}
