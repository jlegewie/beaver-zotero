import { withTimeout } from '../itemImport/zoteroApis';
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
