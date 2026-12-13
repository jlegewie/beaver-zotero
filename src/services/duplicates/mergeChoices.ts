import type { MergeItemsChoices, MergeItemsProposedData } from "@beaver/agent-core/protocol/duplicates";
import type { AgentAction } from "@beaver/agent-core/agents/agentActionTypes";

/**
 * A merge action with the choices the user reviewed folded into its proposal
 * (the kept item, field sources): `choices`, else those its applied result
 * recorded. Throws for choices whose kept item is not a member of the merge.
 */
export function withMergeChoices(
    action: AgentAction,
    choices?: MergeItemsChoices,
): AgentAction {
    if (action.action_type !== "merge_items") return action;
    choices ??= action.result_data?.applied_choices;
    if (!choices) return action;
    const data = action.proposed_data as MergeItemsProposedData;
    const members = [data.master_item_id, ...data.other_item_ids];
    if (!members.includes(choices.master_item_id))
        throw new Error("Selected master is not a member of this merge.");
    return {
        ...action,
        proposed_data: {
            ...data,
            ...choices,
            other_item_ids: members.filter(
                (id) => id !== choices.master_item_id,
            ),
        },
    };
}
