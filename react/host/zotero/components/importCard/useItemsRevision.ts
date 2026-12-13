import { registerWindowNotifierObserver } from '../../../../utils/windowNotifierObserver';
import { useEffect, useState } from 'react';
import { subscribeToTasks } from '../../../../runtime/backgroundTasks';

/** How long a burst of library changes is let settle before the items are read again. */
const SETTLE_MS = 250;

/**
 * A number that changes when one of these items (by key) or one of its child
 * items changes in the library, or a PDF download for one of them changes
 * state: a dependency for effects that read the items. Bursts are coalesced.
 *
 * @param keys The items' keys; pass a stable array, the observers re-register when it changes.
 */
export function useItemsRevision(keys: readonly string[]): number {
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        if (keys.length === 0) return;
        const watched = new Set(keys);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = () => {
            clearTimeout(timer);
            timer = setTimeout(() => setRevision((value) => value + 1), SETTLE_MS);
        };
        const concerns = (id: number, extra?: { key?: string }): boolean => {
            // Erased items can already be gone from the object cache.
            if (extra?.key && watched.has(extra.key)) return true;
            const item = Zotero.Items.get(id) as Zotero.Item | false;
            if (!item) return false;
            if (watched.has(item.key)) return true;
            const parent = item.parentItemID ? Zotero.Items.get(item.parentItemID) as Zotero.Item | false : false;
            return !!parent && watched.has(parent.key);
        };
        const unregister = registerWindowNotifierObserver(
            {
                // `refresh` included: erasing an attachment refreshes its parent.
                notify: (_event: string, _type: string, ids: Array<number | string>, extraData: Record<string, any>) => {
                    try {
                        if (ids.some((id) => concerns(Number(id), extraData?.[id]))) changed();
                    } catch {
                        // A notifier may run before the item or its parent is loaded.
                        changed();
                    }
                },
            },
            ['item'],
            'beaver-import-items',
        );
        const unsubscribeTasks = subscribeToTasks((task) => {
            if (task.type === 'pdf_fetch' && task.itemKey && watched.has(task.itemKey)) changed();
        });
        return () => {
            clearTimeout(timer);
            unregister();
            unsubscribeTasks();
        };
    }, [keys]);
    return revision;
}
