import React, { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { PendingBatchApproval } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import type { BatchApprovalDecision } from '@beaver/agent-core/run-state/batchApprovalAnswers';
import { isRunReconnectingAtom, sendBatchApprovalResponseAtom } from '../../atoms/agentRunAtoms';
import { useStopRun } from '../../hooks/useStopRun';
import { useIsOpenParkedCard } from '../../hooks/useIsOpenParkedCard';
import BatchApprovalCard from '@beaver/agent-ui/chat/BatchApprovalCard';
import { RECONNECT_HELD_CAPTION } from '@beaver/agent-core/transport/connectionFailure';
import { useRunReconnectShown } from '../../hooks/useVisibleReconnect';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';

interface BatchApprovalPanelProps {
    approval: PendingBatchApproval;
}

/**
 * Sends a batch approval decision over the run's connection, correlated on
 * the approval id. Shared by every surface that draws the card — this panel
 * and the closed-sidebar status popup — so the wire binding exists once.
 * A no-op without an id, for a surface whose card may not be up. `port`
 * names the chat's session at the click (the popup's card of another chat);
 * without it, the decision goes to the chat the window shows.
 */
export function useBatchApprovalSubmit(
    approvalId: string | null,
    port?: () => SessionPort | null,
): (decision: BatchApprovalDecision) => void {
    const sendResponse = useSetAtom(sendBatchApprovalResponseAtom);
    return useCallback((decision: BatchApprovalDecision) => {
        if (!approvalId) return;
        const response = {
            approvalId,
            approved: decision.approved,
            mode: decision.mode,
            userInstructions: decision.user_instructions,
        };
        if (port) port()?.set('sendBatchApprovalResponse', response);
        else sendResponse(response);
    }, [sendResponse, approvalId, port]);
}

/**
 * Composer takeover for a pending batch approval.
 *
 * Rendered by Sidebar INSTEAD of InputArea while the run blocks on the user's
 * decision, so the card sits where the user is already looking and cannot be
 * scrolled away. The user's draft message is untouched — this panel never
 * reads or writes currentMessageContentAtom, so the composer restores the
 * draft when the card goes away.
 *
 * The decision travels back over the run's WebSocket connection, correlated on
 * the approval id the request arrived with. Both answers leave the run alive:
 * cancelling cancels the batch and lets the run continue with the user's
 * instructions in hand, so this panel never closes the connection.
 *
 * While the run's connection is being recovered the card holds both answers
 * back and offers Stop instead, since this panel replaces the composer and
 * its Stop button.
 *
 * The card owns the draft, the coverage mode and the one-shot guard; this
 * panel only binds send and stop.
 */
export const BatchApprovalPanel: React.FC<BatchApprovalPanelProps> = ({ approval }) => {
    const handleSubmit = useBatchApprovalSubmit(approval.approvalId);
    const isReconnecting = useAtomValue(isRunReconnectingAtom);
    const reconnectShown = useRunReconnectShown();
    const handleStop = useStopRun('BatchApprovalPanel');
    const isParkedCard = useIsOpenParkedCard(approval.toolcallId);

    return (
        <BatchApprovalCard
            approval={approval}
            onSubmit={handleSubmit}
            disabled={isReconnecting}
            heldCaption={reconnectShown ? RECONNECT_HELD_CAPTION : undefined}
            onStop={isParkedCard ? undefined : handleStop}
        />
    );
};

export default BatchApprovalPanel;
