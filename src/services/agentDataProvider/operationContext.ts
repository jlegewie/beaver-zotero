import type { DeferredToolPreference, WSAgentActionExecuteRequest, WSAgentActionValidateRequest } from '@beaver/agent-core/protocol/agentProtocol';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';

/** Captured by the originating client; absent grants never borrow another chat's policy. */
export interface OperationContext {
    owner?: string;
    accountGeneration?: number;
    userId?: string;
    /** Counts only, so a caller can acknowledge saved items if the batch is interrupted. */
    onAnnotationProgress?: (created: number) => void;
    onAttachmentResolved?: (payload: import("../attachmentResolved").AttachmentResolvedPayload) => void;
    threadId?: string | null;
    runId?: string;
    fullAccess?: boolean;
    preference?: (tool: string, data?: Record<string, any>) => DeferredToolPreference;
    externalRefs?: ExternalRefContext['externalRefs'];
    externalItemMapping?: ExternalRefContext['externalItemMapping'];
    grantCreatedNote?: (libraryId: number, key: string) => void;
}

export type ActionExecuteRequest = WSAgentActionExecuteRequest & { operation?: OperationContext };
export type ActionValidateRequest = WSAgentActionValidateRequest & { operation?: OperationContext };
