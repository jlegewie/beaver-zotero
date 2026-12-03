/**
 * Emit an `attachment_resolved` ws event to the backend when a background PDF
 * fetch (scheduled by `applyCreateItemData` or `createZoteroItem`) finishes.
 * While the `create_items` call that created the item is still open, the
 * backend folds the outcome into that call's result; later outcomes are not
 * reported to the model.
 *
 * Sent on the transport of the run session the operation belongs to. Dropped
 * silently when it is not connected or when no `threadId` is available.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { AgentService } from '@beaver/agent-core/transport/agentService';
import { attachmentResolvedReport, type AttachmentResolvedPayload } from '../attachmentResolved';

export function emitAttachmentResolved(transport: AgentService, payload: AttachmentResolvedPayload): void {
    if (!payload.threadId) return;
    if (!transport.isConnected()) {
        logger(
            `emitAttachmentResolved: ws not connected; dropping event for ${payload.libraryId}-${payload.zoteroKey}`,
            2,
        );
        return;
    }
    transport.send({ type: 'attachment_resolved', ...attachmentResolvedReport(payload), thread_id: payload.threadId });
}
