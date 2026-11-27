/**
 * Answering a chat's pending approvals from a button that answers them all
 * (the composer's Approve/Reject, the run status popup).
 *
 * The answer belongs to the chat on screen when the user clicked. The note
 * preview is torn down before the answer goes out, which can take over a
 * second, and the window may show another chat by then; so the chat's session
 * port is taken at the click and used for the claim, the answer and the
 * release alike.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import { dismissActiveEditNotePreview } from '../host/zotero/editNotePreviewLifecycle';

export interface ApprovalVerdict {
    /** The cards the user answered, taken at the click. */
    actionIds: readonly string[];
    approved: boolean;
    /** What the user typed, sent with the verdict. */
    userInstructions?: string | null;
}

/**
 * Answer `verdict` in the chat this window shows now. Returns false, doing
 * nothing, when another verdict of that chat is still on its way. Otherwise
 * claims the chat's verdict at once, answers once the note preview is gone,
 * and calls `onAnswered` with how many of the cards the chat took (none when
 * they were answered meanwhile or its run ended).
 */
export function answerApprovalsAtClick(verdict: ApprovalVerdict, onAnswered?: (answered: number) => void): boolean {
    const port: SessionPort = getSessionPort();
    // Synchronous, so the first of two quick clicks is the one that decides.
    if (!port.set('beginApprovalVerdict')) return false;
    void (async () => {
        try {
            await dismissActiveEditNotePreview();
            const answered = port.set('answerPendingApprovals', verdict) as number;
            onAnswered?.(answered);
        } catch (error) {
            logger(`answerApprovalsAtClick: answering failed: ${error}`, 1);
        } finally {
            port.set('releaseApprovalVerdict');
        }
    })();
    return true;
}

/**
 * Set the run's permission mode once the note preview is gone, in the chat
 * this window shows now (`setRunPermissionMode`): granting full access
 * answers the cards it covers. Resolves to how many it answered.
 */
export async function setPermissionModeAtClick(runId: string, fullAccess: boolean): Promise<number> {
    const port = getSessionPort();
    // The grant is applied even when the teardown fails: the user has decided.
    await dismissActiveEditNotePreview().catch((error) => logger(`setPermissionModeAtClick: closing the note preview failed: ${error}`, 1));
    return port.set('setRunPermissionMode', { runId, fullAccess }) as number;
}
