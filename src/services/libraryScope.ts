import type { BackgroundJobInput } from './database';

/**
 * The instance account service publishes this fail-closed access boundary before
 * notifying any renderer. Background work reads the same authority as chat data handlers.
 */

/**
 * True once the instance holds a resolved scope that can back allow/deny
 * decisions. Callers that would otherwise deny should usually retry later
 * instead of failing a job permanently, because this is also the startup state.
 */
export function isLibraryScopeKnown(): boolean {
    return Zotero.Beaver?.libraryScopeInitialized === true
        && Array.isArray(Zotero.Beaver?.searchableLibraryIds);
}

/** True when `libraryId` is known to be inside the searchable set. */
export function isLibraryInScope(libraryId: number): boolean {
    if (Zotero.Beaver?.libraryScopeInitialized !== true) return false;
    const searchableLibraryIds = Zotero.Beaver?.searchableLibraryIds;
    return Array.isArray(searchableLibraryIds)
        && searchableLibraryIds.includes(libraryId);
}

/** A removed group can still need cleanup. Check its stored identity against
 * the profile even if Zotero no longer has a corresponding library. */
export function canSendIndexCleanup(
    job: Pick<BackgroundJobInput, 'libraryId' | 'payload'>,
    snapshot = Zotero.Beaver?.account?.getSnapshot(),
): boolean {
    if (!isLibraryScopeKnown()) return false;
    const ref = job.payload?.index_scope_ref;
    if (ref && snapshot?.data?.profile.excluded_libraries?.some(
        entry => entry.type === 'group' ? ref === `g${entry.group_id}` : ref.startsWith('l'),
    )) return false;
    // Rejoining a group can assign another local ID to the same remote scope.
    const restricted = snapshot?.testExcludedLibraryIds;
    if (ref && restricted && snapshot?.libraries.some(lib =>
        restricted.includes(lib.library_id)
        && (lib.is_group ? ref === `g${lib.group_id}` : ref.startsWith('l')),
    )) return false;
    if (isLibraryInScope(job.libraryId)) return true;
    return !!snapshot?.data && !!ref?.startsWith('g')
        && snapshot.libraries?.some(lib => lib.library_id === job.libraryId) === false
        && !snapshot.testExcludedLibraryIds?.includes(job.libraryId);
}
