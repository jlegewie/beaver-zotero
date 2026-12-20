import type { ActionCategory } from '@beaver/agent-core/types/actions';

export interface HomeShortcut {
    id: string;
    title: string;
    shortTitle?: string | null;
    description?: string | null;
    category?: ActionCategory;
}

export type ShortcutEdit =
    | { type: 'add' | 'remove'; id: string }
    | { type: 'move'; id: string; offset: -1 | 1 }
    | { type: 'reset' };

/** Apply to the latest visible IDs. Removing the last shortcut deliberately leaves an empty list. */
export function editShortcuts(ids: readonly string[], edit: ShortcutEdit, defaults: readonly string[], limit: number): string[] {
    if (edit.type === 'reset') return [...new Set(defaults)].slice(0, limit);
    if (edit.type === 'remove') return ids.filter(id => id !== edit.id);
    const next = [...ids];
    const index = next.indexOf(edit.id);
    if (edit.type === 'add') {
        if (index === -1 && next.length < limit) next.push(edit.id);
    } else if (edit.type === 'move') {
        const to = index + edit.offset;
        if (index >= 0 && to >= 0 && to < next.length) {
            [next[index], next[to]] = [next[to], next[index]];
        }
    }
    return next;
}

/**
 * Split buttons into rows of at most `perRow`, as evenly as possible, longer
 * rows first: five in rows of three is 3 + 2, four is 2 + 2.
 */
export function balancedRows<T>(items: readonly T[], perRow: number): T[][] {
    if (items.length === 0) return [];
    const rowCount = Math.ceil(items.length / Math.max(1, perRow));
    const base = Math.floor(items.length / rowCount);
    const longer = items.length % rowCount;
    const rows: T[][] = [];
    let start = 0;
    for (let row = 0; row < rowCount; row++) {
        const size = base + (row < longer ? 1 : 0);
        rows.push(items.slice(start, start + size));
        start += size;
    }
    return rows;
}
