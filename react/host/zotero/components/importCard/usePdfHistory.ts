import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { agentActionsService, type PdfFetchSummary } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { pdfHistoryEvidence, triedLocally } from '../../../../../src/services/pdfRecovery/historyEvidence';
import { PDF_HISTORY_CHANGED, type PdfParent } from '../../../../../src/services/pdfHistoryStore';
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
        if (!libraryId || !searchable.includes(libraryId) || !pdfs.has(`${libraryId}-${result.zotero_key}`)) return [];
        const ref = libraryRefForLibraryID(libraryId);
        return ref ? [{ id: action.id, libraryId, ref, item: result.zotero_key }] : [];
    });
    const signature = JSON.stringify([generation, rows]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature covers every row field without refetching on each render
    const stable = useMemo(() => rows, [signature]);
    const [local, setLocal] = useState<{ rows: typeof rows; config: string; tried: Map<string, boolean> }>();
    // Standalone completions refresh only the local safeguard, never the action endpoint.
    useEffect(() => {
        if (!stable.length || !libraryConfigId) return;
        const parents = stable.map(row => ({ libraryId: row.libraryId, itemKey: row.item }));
        let revision = 0;
        const read = () => {
            const request = ++revision;
            void Zotero.Beaver.db?.pdfHistory.read(parents, generation).then(history => {
                if (request !== revision) return;
                const tried = new Map<string, boolean>();
                for (const [key, rows] of history) tried.set(key, !!triedLocally(rows, libraryConfigId));
                setLocal({ rows: stable, config: libraryConfigId, tried });
            }).catch(() => {});
        };
        const runtime = tryGetWindowRuntime();
        const unsubscribe = runtime && Zotero.Beaver.runtime.subscribeWindow(runtime, PDF_HISTORY_CHANGED, (item: PdfParent) => {
            if (!parents.some(p => p.libraryId === item.libraryId && p.itemKey === item.itemKey)) return;
            // The changed paper is unknown until read again. Keep the other rows usable offline.
            setLocal(previous => {
                if (previous?.rows !== stable) return previous;
                const tried = new Map(previous.tried);
                tried.delete(`${item.libraryId}-${item.itemKey}`);
                return { ...previous, tried };
            });
            read();
        });
        read();
        return () => { revision++; unsubscribe?.(); };
    }, [stable, generation, libraryConfigId]);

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
            if (!stable.some(row => row.id === id)) return;
            setResult(previous => {
                if (previous?.rows !== stable) return previous;
                const history = new Map(previous.history);
                history.delete(id);
                return { ...previous, history };
            });
            read();
        });
        read();
        return () => { revision++; unsubscribe?.(); };
    }, [stable, generation]);
    return useMemo(() => {
        if (!pdfs || result?.rows !== stable) return;
        const evidence = new Map<string, ReturnType<typeof pdfHistoryEvidence>>();
        for (const row of stable) {
            const key = `${row.libraryId}-${row.item}`;
            const pdf = pdfs.get(key);
            if (!pdf || pdf.problem) continue;
            evidence.set(row.id, pdfHistoryEvidence({
                localAttempt: local?.rows === stable && local.config === libraryConfigId ? local.tried.get(key) ?? null : null,
                ...row, key: pdf.attachmentKey ?? null, libraryConfigId, active: pdf.fetching,
            }, result.history.get(row.id)));
        }
        return evidence;
    }, [result, local, stable, pdfs, libraryConfigId]);
}
