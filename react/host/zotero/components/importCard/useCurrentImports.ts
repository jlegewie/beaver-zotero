import { useMemo } from 'react';
import { useSetAtom } from 'jotai';
import { isImportItemAgentAction, type ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { useCitationMatches } from '../../../../hooks/useCitationMatches';
import { importActionReference } from '../../../../utils/importItemDisplay';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { CITATIONS_TOOLCALL_ID, countImports, importStatus } from './importCardRows';
import { useImportReference } from './useImportActions';
import { importCheckRevisionAtom, useImportedPdfs } from './useImportedPdfs';

/** The library item an import stands for: the one it created, or the one that was already there. */
function importedItemRef(action: ItemCreatingAgentAction): ZoteroItemReference | null {
    const status = importStatus(action);
    if (status === 'imported' && action.result_data?.zotero_key) {
        const { library_id, zotero_key, library_ref } = action.result_data;
        return { library_id, zotero_key, library_ref };
    }
    if (status === 'in_library') {
        const existing = action.error_details?.existing_item as ZoteroItemReference | undefined;
        return existing?.zotero_key ? existing : null;
    }
    return null;
}

/** `${libraryId}-${itemKey}` of a library item, as the PDF states are keyed. */
export function pdfStateKey(ref: ZoteroItemReference | null): string | null {
    const libraryId = ref ? resolveLibraryRef(ref) : null;
    return ref && libraryId != null ? `${libraryId}-${ref.zotero_key}` : null;
}

/**
 * Pending and skipped citations follow the shared library match. An applied action
 * always describes its exact item, including when it is missing or in Trash.
 */
export function useCurrentImports(actions: ItemCreatingAgentAction[], includePdfs = false) {
    const referenceFor = useImportReference();
    const refresh = useSetAtom(importCheckRevisionAtom);
    const citations = useMemo(() => {
        const records = new Map<string, ReturnType<typeof referenceFor>>();
        for (const action of actions) {
            if (action.toolcall_id !== CITATIONS_TOOLCALL_ID) continue;
            if (action.status !== 'pending' && importStatus(action) !== 'skipped') continue;
            const record = isImportItemAgentAction(action)
                ? importActionReference(action.proposed_data, {}) : referenceFor(action);
            if (record.source_id) records.set(action.id, record);
        }
        return records;
    }, [actions, referenceFor]);
    const records = useMemo(() => [...citations.values()], [citations]);
    const { matches, retry } = useCitationMatches(records);
    const candidates = new Map<string, ZoteroItemReference>();
    for (const action of actions) {
        const id = citations.get(action.id)?.source_id;
        const match = id ? matches.get(id) : undefined;
        const ref = id ? includePdfs && match?.status === 'found' && match.item : importedItemRef(action);
        if (ref) candidates.set(action.id, ref);
    }
    const importedPdfs = useImportedPdfs(candidates, includePdfs);
    return useMemo(() => {
        const items = new Map<string, ZoteroItemReference>();
        const unavailable = new Map<string, string>();
        const verifying = new Set<string>();
        const retryable = new Set<string>();
        for (const action of actions) {
            const sourceId = citations.get(action.id)?.source_id;
            const match = sourceId ? matches.get(sourceId) : undefined;
            const exact = importedPdfs?.presence.get(action.id);
            if (match?.status === 'failed' || exact === 'unknown' || (sourceId && typeof exact === 'string')) {
                unavailable.set(action.id, 'Couldn’t verify in Zotero');
                retryable.add(action.id);
            } else if (sourceId) {
                if (match?.status === 'found' && match.item) items.set(action.id, match.item);
                else if (!match || match.status === 'checking') verifying.add(action.id);
            } else if (typeof exact === 'object') {
                items.set(action.id, exact.ref);
            } else if (exact) {
                unavailable.set(action.id, exact === 'trashed' ? 'In Zotero Trash' : 'Not found on this device');
            } else if (importedItemRef(action)) {
                verifying.add(action.id);
            }
        }
        for (const id of verifying) unavailable.set(id, 'Checking Zotero…');
        const counts = countImports(actions, items, unavailable);
        const toDecide = actions.filter((action) => action.status === 'pending' && !items.has(action.id) && !unavailable.has(action.id));
        const failed = actions.filter((action) => importStatus(action) === 'failed');
        const recheck = (action: ItemCreatingAgentAction) => {
            const record = citations.get(action.id);
            if (record?.source_id && matches.get(record.source_id)?.status === 'failed') void retry([record]);
            else refresh((value) => value + 1);
        };
        return { counts, referenceFor, items, unavailable, checking: verifying.size > 0, verifying,
            retryable, recheck, toDecide, failed, importedPdfs };
    }, [actions, citations, importedPdfs, matches, referenceFor, refresh, retry]);
}
