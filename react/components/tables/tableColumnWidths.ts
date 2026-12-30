/**
 * The column widths the user set in a table's tab, remembered on this device
 * by table. A width is how the user looks at the table, not part of it: the
 * stored table, its versions and its other readers never see it, and it can
 * be set in a read-only library and while a fill runs.
 */

import type { ColumnWidths } from '@beaver/agent-ui/layouts';
import type { TableRef } from '../../../src/services/artifacts/tableItemIdentity';
import { getPref, setPref } from '../../../src/utils/prefs';

/** Tables remembered; the one changed longest ago goes first. */
const MAX_TABLES = 50;

/** Every remembered table's widths, the one last changed at the end. */
function readAll(): Record<string, ColumnWidths> {
    try {
        const value = JSON.parse(getPref('tables.columnWidths') || '{}');
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

const tableKey = (ref: TableRef) => `${ref.libraryID}/${ref.key}`;

export function readColumnWidths(ref: TableRef): ColumnWidths {
    const stored = readAll()[tableKey(ref)] ?? {};
    return Object.fromEntries(Object.entries(stored).filter(([, width]) => Number.isFinite(width) && width > 0));
}

export function saveColumnWidths(ref: TableRef, widths: ColumnWidths): void {
    const { [tableKey(ref)]: _replaced, ...others } = readAll();
    const entries: Array<[string, ColumnWidths]> = Object.entries(others);
    if (Object.keys(widths).length) entries.push([tableKey(ref), widths]);
    setPref('tables.columnWidths', JSON.stringify(Object.fromEntries(entries.slice(-MAX_TABLES))));
}
