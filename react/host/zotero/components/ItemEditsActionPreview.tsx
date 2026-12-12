import React, { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { toolResultAtom } from '@beaver/agent-core/run-state/atoms';
import {
    asItemEditsView,
    countItemEditTargets,
    type ItemEditsView,
} from '@beaver/agent-core/run-state/toolResultViews';
import { ItemEditsResultView } from '../../../components/agentRuns/toolResultViews/ItemEditsResultView';
import {
    appliedItemEditsView,
    type ItemEditsDisplayStatus,
    type ItemEditsResultFields,
} from '../../../components/agentRuns/toolResultViews/itemEditsDisplay';

/** A tool call id no tool result is stored under, for components without one. */
const NO_TOOL_CALL = '';

/**
 * The view an item-edit card renders: the live approval request's, else the
 * one on the call's tool return. Null while neither has arrived (arguments
 * still streaming) or for a thread whose return carries none.
 *
 * Once the action carries a result, a view built before the apply (an
 * approval answered later, "Apply later") shows what the apply recorded.
 */
export function useItemEditsView(
    toolcallId: string | null | undefined,
    approvalView?: ItemEditsView | null,
    resultData?: ItemEditsResultFields | null,
): ItemEditsView | null {
    const result = useAtomValue(useMemo(() => toolResultAtom(toolcallId ?? NO_TOOL_CALL), [toolcallId]));
    const view = approvalView ?? (result?.part_kind === 'tool-return' ? asItemEditsView(result.metadata?.view) : null);
    return useMemo(() => (view ? appliedItemEditsView(view, resultData) : null), [view, resultData]);
}

/**
 * The body of an `edit_item_tags` / `edit_item_collections` card. It renders
 * from the view model only; the frame around it (status, Apply / Reject /
 * Undo) is the agent-action card's.
 */
export const ItemEditsActionPreview: React.FC<{
    /** Resolved by the card that owns the preview (see `useItemEditsView`). */
    view?: ItemEditsView | null;
    actionData: Record<string, any>;
    status: ItemEditsDisplayStatus;
    isStreaming?: boolean;
}> = ({ view, actionData, status, isStreaming }) => {
    if (view) return <ItemEditsResultView view={view} status={status} />;
    const count = countItemEditTargets(actionData);
    const items = count ? `${count} item${count === 1 ? '' : 's'}` : 'items';
    return (
        <div className="item-edits-empty" role="status">
            {isStreaming ? `Preparing changes for ${items}…` : `Changes for ${items}`}
        </div>
    );
};

export default ItemEditsActionPreview;
