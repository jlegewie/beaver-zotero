import { isSharedAttachment, type MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { resolveLibraryRef, resolveObjectIdReference } from '../../utils/libraryIdentity';

export function canAccessProjectSources(attachments: MessageAttachment[], libraries: readonly number[]): boolean {
    const allowed = new Set(libraries);
    for (const attachment of attachments) {
        if (!isSharedAttachment(attachment)) return false;
        if (attachment.type === 'external_file') continue;
        const ref = attachment.type === 'table' ? resolveObjectIdReference(attachment.reference.key)
            : attachment.type === 'quote' ? attachment.source : attachment;
        if (!ref || !allowed.has(resolveLibraryRef(ref) ?? -1)) return false;
    }
    return true;
}

/** Check again on each dispatch, including a request retried after token refresh. */
export function assertProjectAccess(attachments: MessageAttachment[]): void {
    const libraries = Zotero.Beaver?.libraryScopeInitialized ? Zotero.Beaver.searchableLibraryIds ?? [] : [];
    if (!canAccessProjectSources(attachments, libraries)) {
        throw new Error('Remove unavailable or excluded sources before saving this project.');
    }
}
