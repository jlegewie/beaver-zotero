import { withTimeout } from '../itemImport/zoteroApis';
import type { PdfRecoveryItemRef } from './service';
import { accessIssue, type Selection } from './selection';

/** Snapshot the invocation before Zotero's selection can change. */
export function selectedItems(items: Zotero.Item[]): Selection {
    const snapshot = [...items];
    const single = snapshot.length === 1;
    return {
        label: single ? 'Selected paper' : 'Selected items',
        intent: single ? 'single' : 'batch',
        async *read() { yield snapshot; },
    };
}

/** Read direct members on each check. Even a one-paper collection needs review. */
export function collectionItems(collections: Zotero.Collection[]): Selection {
    const snapshot = [...collections];
    return {
        label: snapshot.length === 1 ? snapshot[0].name : `${snapshot.length} collections`,
        intent: 'batch',
        async *read(generation, signal) {
            for (const collection of snapshot) {
                if (signal.aborted) return;
                const issue = accessIssue(collection.libraryID, generation);
                if (issue) { yield { reason: issue }; continue; }
                try {
                    await withTimeout(collection.loadDataType('childItems'), 15_000, 'Collection');
                    if (collection.deleted) yield { reason: 'Collection in Trash' };
                    else yield collection.getChildItems(false);
                } catch {
                    yield { reason: 'Could not check collection', retry: true };
                }
            }
        },
    };
}

/** Resolve import or retry references locally, retaining the intent of the original click. */
export function paperReferences(refs: PdfRecoveryItemRef[], label = refs.length === 1 ? 'Imported paper' : 'Imported papers'): Selection {
    return {
        label,
        intent: refs.length === 1 ? 'single' : 'batch',
        async *read(generation, signal) {
            for (let i = 0; i < refs.length && !signal.aborted; i += 50) {
                const items = [];
                for (const { libraryId, itemKey } of refs.slice(i, i + 50)) {
                    if (signal.aborted) return;
                    const issue = accessIssue(libraryId, generation);
                    if (issue) { yield { reason: issue }; continue; }
                    try {
                        const item = await withTimeout(Zotero.Items.getByLibraryAndKeyAsync(libraryId, itemKey), 15_000, 'Paper');
                        if (item) items.push(item);
                        else yield { reason: 'No longer available' };
                    } catch {
                        yield { reason: 'Could not check paper', retry: true };
                    }
                }
                yield items;
            }
        },
    };
}
