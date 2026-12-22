import type { BeaverAgentPrompt } from '../agents/types';
import type { ZoteroApplicationStateInput, ClientContextInput, LibraryContextInput } from './agentProtocol';
import { isSharedAttachment, type MessageAttachment } from '../types/attachments/apiTypes';

/** Check before replacing saved history as well as before sending a prompt. */
export function requiresDocumentClient(prompt: BeaverAgentPrompt): boolean {
    const kind = prompt?.application_state?.kind;
    return prompt?.document != null || (!!kind && kind !== 'zotero')
        || !!prompt?.attachments?.some(attachment => !isSharedAttachment(attachment));
}

/** Retried sources can still carry obsolete content requests from saved history. */
function attachmentForServer(attachment: MessageAttachment): MessageAttachment {
    if (attachment.type !== 'source') return attachment;
    const { type, library_id, library_ref, zotero_key, attachment: stub, parent_item } = attachment;
    return { type, library_id, library_ref, zotero_key, attachment: stub, parent_item };
}

/**
 * Adapt a new or saved prompt at dispatch, after this socket's ready event.
 * A retry can have nested fields, split fields or both. The split snapshot
 * wins as a whole so stale mirrors cannot repopulate an empty scope.
 */
export function promptForServer(prompt: BeaverAgentPrompt, supportsPromptContext?: boolean): BeaverAgentPrompt {
    const result = { ...prompt };
    if (prompt.attachments) result.attachments = prompt.attachments.map(attachmentForServer);
    const state = prompt.application_state;
    if (!state || (state.kind && state.kind !== 'zotero')) return result;

    const { libraries, indexing_status, interface_language, time_zone, ...ui } =
        state as ZoteroApplicationStateInput & LibraryContextInput & ClientContextInput;

    // Legacy snapshots also used [] when enumeration failed. Only a split
    // snapshot can positively report that no libraries are searchable.
    const library = prompt.library_context ?? {
        libraries: libraries?.length ? libraries : undefined,
        indexing_status,
    };
    if (prompt.library_context || library.libraries != null || library.indexing_status != null) {
        result.library_context = {
            ...(library.libraries != null && { libraries: library.libraries }),
            ...(library.indexing_status && { indexing_status: library.indexing_status }),
        };
    }
    const client = prompt.client_context ?? { interface_language, time_zone };
    if (prompt.client_context || client.interface_language || client.time_zone) {
        result.client_context = {
            ...(client.interface_language && { interface_language: client.interface_language }),
            ...(client.time_zone && { time_zone: client.time_zone }),
        };
    }
    result.application_state = {
        ...ui,
        kind: 'zotero',
        ...(supportsPromptContext !== true && result.library_context),
        ...(supportsPromptContext !== true && result.client_context),
    };
    return result;
}
