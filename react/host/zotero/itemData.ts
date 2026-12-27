import { type PageLabelsByAttachmentId } from '@beaver/agent-core/citations/atoms';
import { resolveTableDisplay, subscribeTableChanges } from './tables';
import { getBestPDFAttachment } from '../../../src/utils/zoteroItemHelpers';
import { getLibraryByIdOrName, getCollectionByIdOrName } from '../../../src/services/agentDataProvider/utils';
import type { CitationRef } from '@beaver/agent-core/citations/citationGrammar';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { logger } from '@beaver/agent-core/platform/logger';
import { resolveLibraryRef } from '../../../src/utils/libraryIdentity';
import { getContentKind } from '../../../src/services/documentExtraction/attachmentResolution';
import { loadIsTableAttachment } from '../../../src/services/artifacts/tableItemIdentity';
import { registerWindowNotifierObserver } from '../../utils/windowNotifierObserver';
import { getItemDisplayName } from '../../../src/utils/itemDisplayName';
import type { ItemDataHost, LinkedObject, ResolvedItemDisplay } from '@beaver/agent-ui/host/types';

/**
 * The item a row describes: the item itself, or the parent of an attachment,
 * whose identity the attachment borrows. Resolved once, with the fields and
 * creators every display helper below reads already loaded (Zotero lazy-loads
 * both), so the helpers are synchronous and never disagree about which item
 * they describe.
 */
async function displayTarget(item: Zotero.Item): Promise<Zotero.Item> {
    if (item.isNote()) {
        // A note's title lives in itemData: getNoteTitle() reads _noteTitle, which
        // is populated by the itemData load (the 'note' data type only loads the
        // full note body and would leave getNoteTitle() throwing UnloadedDataException).
        await item.loadDataType('itemData').catch(() => {});
        return item;
    }
    let target = item;
    if (item.isAttachment() && item.parentItemID) {
        target = await Zotero.Items.getAsync(item.parentItemID) || item;
    }
    await Zotero.Items.loadDataTypes([target], ['itemData', 'creators']).catch(() => {});
    return target;
}

/**
 * Display name for a tool-call header label, a cited source or a batch row.
 *
 * - Notes → the note's full title (not truncated like a source chip's).
 * - Everything else → the canonical {@link getItemDisplayName} label: "Author
 *   Year", the title when there is no creator, a standalone attachment's own
 *   title. An attachment with a parent arrives here as that parent.
 */
function displayNameOf(target: Zotero.Item): string | undefined {
    if (target.isNote()) {
        const title = target.getNoteTitle?.();
        return title || undefined;
    }
    return getItemDisplayName(target) || undefined;
}

/**
 * The item's title, for lists that need more than "Author Year" to tell items
 * apart. An attachment shows its parent's title, like its display name.
 */
function titleOf(target: Zotero.Item): string | undefined {
    try {
        const title = target.getDisplayTitle?.() || target.getField?.('title', false, true);
        return title || undefined;
    } catch {
        return undefined;
    }
}

/** The first creator, when there is one, and the localized item type. */
function creatorAndTypeOf(target: Zotero.Item): { creator?: string; itemTypeLabel?: string } {
    try {
        const creator = target.isNote() ? undefined : target.firstCreator || undefined;
        const itemTypeLabel = Zotero.ItemTypes?.getLocalizedString?.(target.itemType) || undefined;
        return { creator, itemTypeLabel };
    } catch {
        return {};
    }
}

/** An attachment's broad content kind, for its icon; nothing for other items. */
function contentKindOf(item: Zotero.Item): string | undefined {
    if (!item.isAttachment()) return undefined;
    try {
        return getContentKind(item);
    } catch {
        return undefined;
    }
}

/**
 * Resolve the page-label map (0-based page index -> printed label) for a Zotero
 * item, preferring its best PDF attachment. Returns null when no labels have
 * been preloaded for the attachment.
 *
 * Used both by the item-data host (render-time fallback) and by the Zotero-only
 * click/export paths in the citation component.
 */
export function getPageLabelsForItem(
    item: Zotero.Item,
    labelsByAttachmentId: PageLabelsByAttachmentId,
): Record<number, string> | null {
    const attachment = item.isAttachment() ? item : getBestPDFAttachment(item);
    if (!attachment) return null;
    return labelsByAttachmentId[attachment.id] ?? null;
}

/** Zotero implementation of {@link ItemDataHost}. */
export const zoteroItemData: ItemDataHost = {
    resolveTableDisplay,
    subscribeTableChanges,
    resolvePageLabels(
        ref: CitationRef,
        labelsByAttachmentId: PageLabelsByAttachmentId,
    ): Record<number, string> | null {
        if (ref.kind !== 'zotero') return null;
        // A group citation carries a device-local library_id of
        // UNRESOLVED_LIBRARY_ID — its identity is the portable library_ref.
        // Resolve to this device's local library id (null when the library
        // isn't on this device) so group citations still get page labels.
        // No exclusion gate here: rendering persisted history is not gated on
        // library exclusion, and as a render-time host method this must not
        // read the module-global store (resolveLibraryRef only touches Zotero
        // globals, so it is safe under the isolated note-export store).
        const libraryId = resolveLibraryRef(ref);
        if (!libraryId) return null;
        try {
            const item = Zotero.Items.getByLibraryAndKey(libraryId, ref.zotero_key);
            if (!item || typeof item === 'boolean') return null;
            // Labels come from the active render store (passed in by the caller),
            // so this resolves correctly under the isolated store used for note
            // export as well as the live UI store.
            return getPageLabelsForItem(item, labelsByAttachmentId);
        } catch (e) {
            logger(`zoteroItemData: page label resolution failed: ${e}`);
            return null;
        }
    },

    async resolveItemDisplay(
        ref: ZoteroItemReference,
        options?: { attachment?: boolean },
    ): Promise<ResolvedItemDisplay | null> {
        const libraryId = resolveLibraryRef(ref);
        if (!libraryId) return null;
        try {
            const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, ref.zotero_key);
            if (!item || typeof item === 'boolean') return null;
            let hasReadableAttachment: boolean | undefined = false;
            if (options?.attachment === false) {
                // Not asked for: skip the child-item load and the search, and
                // say nothing rather than "none".
                hasReadableAttachment = undefined;
            } else if (item.isRegularItem()) {
                // getBestAttachment() may inspect the parent item's URL via
                // getField(), so itemData must be loaded as well as childItems.
                await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems']);
                hasReadableAttachment = !!(await item.getBestAttachment());
            } else if (item.isAttachment()) {
                hasReadableAttachment = true;
            }
            const target = await displayTarget(item);
            return {
                itemType: item.itemType,
                contentKind: contentKindOf(item),
                hasReadableAttachment,
                displayName: displayNameOf(target),
                title: titleOf(target),
                ...creatorAndTypeOf(target),
            };
        } catch (e) {
            logger(`zoteroItemData: item display resolution failed: ${e}`);
            return null;
        }
    },

    async resolveLinkedObject(ref: ZoteroItemReference): Promise<LinkedObject | null> {
        // A render-time lookup of persisted history: never gated on library
        // exclusion, and it reads nothing but Zotero.
        const libraryId = resolveLibraryRef(ref);
        if (!libraryId) return null;
        try {
            const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, ref.zotero_key);
            if (item) {
                if (item.isAnnotation()) return { kind: 'annotation' };
                if (item.isNote()) return { kind: 'note' };
                if (item.isAttachment()) {
                    // A research table is stored as an HTML snapshot attachment.
                    if (await loadIsTableAttachment(item)) return { kind: 'table' };
                    return { kind: 'attachment', contentKind: contentKindOf(item) };
                }
                return { kind: 'item' };
            }
            // Items and collections have separate key spaces, as in revealObject.
            const collection = Zotero.Collections.getByLibraryAndKey(libraryId, ref.zotero_key);
            return collection ? { kind: 'collection', name: collection.name } : null;
        } catch (e) {
            logger(`zoteroItemData: linked object resolution failed: ${e}`);
            return null;
        }
    },

    subscribeCollectionChanges(ref: ZoteroItemReference, changed: () => void): () => void {
        const libraryId = resolveLibraryRef(ref);
        // Read now: an erased collection's key no longer leads to its id.
        const collectionId = libraryId && Zotero.Collections.getIDFromLibraryAndKey(libraryId, ref.zotero_key);
        if (!collectionId) return () => {};
        return registerWindowNotifierObserver(
            {
                notify: (_event: string, _type: string, ids: Array<number | string>) => {
                    if (ids.some((id) => Number(id) === collectionId)) changed();
                },
            },
            ['collection'],
            'beaver-collection-citation',
        );
    },

    async resolveLibraryName(libraryParam: number | string): Promise<string | null> {
        try {
            const { library } = getLibraryByIdOrName(libraryParam);
            return library?.name ?? null;
        } catch (e) {
            logger(`zoteroItemData: library name resolution failed: ${e}`);
            return null;
        }
    },

    async resolveCollectionName(keyOrName: string | number, libraryId?: number): Promise<string | null> {
        try {
            const result = getCollectionByIdOrName(keyOrName, libraryId, { access: 'local' });
            return result?.collection.name ?? null;
        } catch (e) {
            logger(`zoteroItemData: collection name resolution failed: ${e}`);
            return null;
        }
    },
};
