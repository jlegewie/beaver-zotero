import { useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import {
    agentActionsForRunsAtom,
    isImportItemAgentAction,
    liveApprovalActionIdsForRunsAtom,
    type ItemCreatingAgentAction,
} from '../../../../agents/agentActions';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { importActionReference } from '../../../../utils/importItemDisplay';
import { buildImportActions } from './importCardRows';

/** The reference an import stands for: a `create_item` carries its own, an `import_item` resolves its source. */
export function useImportReference(): (action: ItemCreatingAgentAction) => ExternalReference {
    const referenceMapping = useAtomValue(externalReferenceMappingAtom);
    return useCallback((action: ItemCreatingAgentAction): ExternalReference => (
        isImportItemAgentAction(action) ? importActionReference(action.proposed_data, referenceMapping) : action.proposed_data?.item ?? { source_id: '', source: '' }
    ), [referenceMapping]);
}

/**
 * Every item import of one answer, for its import card: the items its
 * `create_items` calls proposed or added and the cited works it offers, from
 * every run the answer spans, in the card's order (`buildImportActions`).
 * Empty when the answer imports nothing.
 */
export function useImportActions(runIds: string[]): ItemCreatingAgentAction[] {
    const referenceMapping = useAtomValue(externalReferenceMappingAtom);
    // Scoped to these runs: an action written elsewhere in the thread leaves this answer's card alone.
    const actionsByRun = useAtomValue(useMemo(() => agentActionsForRunsAtom(runIds), [runIds]));
    const liveApprovalActionIds = useAtomValue(useMemo(() => liveApprovalActionIdsForRunsAtom(runIds), [runIds]));
    const referenceFor = useImportReference();
    const citationCount = useCallback(
        (action: ItemCreatingAgentAction): number => referenceFor(action)?.citation_count ?? 0,
        [referenceFor],
    );
    return useMemo(
        () => buildImportActions(actionsByRun, { liveApprovalActionIds, references: referenceMapping, citationCount }),
        [actionsByRun, liveApprovalActionIds, referenceMapping, citationCount],
    );
}
