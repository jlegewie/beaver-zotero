/** The column widths the table tab remembers, by table. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => prefs.set(key, value),
}));

import { readColumnWidths, saveColumnWidths } from '../../../react/components/tables/tableColumnWidths';

const ref = (key: string, libraryID = 1) => ({ libraryID, key });

beforeEach(() => prefs.clear());

describe('remembered column widths', () => {
    it("gives each table its own widths back, and forgets a table's once they are reset", () => {
        expect(readColumnWidths(ref('AAAA1111'))).toEqual({});
        saveColumnWidths(ref('AAAA1111'), { effect: 400 });
        saveColumnWidths(ref('AAAA1111', 2), { effect: 200 });
        expect(readColumnWidths(ref('AAAA1111'))).toEqual({ effect: 400 });
        expect(readColumnWidths(ref('AAAA1111', 2))).toEqual({ effect: 200 });
        saveColumnWidths(ref('AAAA1111'), {});
        expect(JSON.parse(String(prefs.get('tables.columnWidths')))).toEqual({ '2/AAAA1111': { effect: 200 } });
    });

    it('drops the table changed longest ago past the limit', () => {
        for (let i = 0; i < 50; i++) saveColumnWidths(ref(`KEY${i}`), { effect: 100 + i });
        saveColumnWidths(ref('KEY0'), { effect: 500 });
        saveColumnWidths(ref('NEW'), { effect: 300 });
        expect(readColumnWidths(ref('KEY0'))).toEqual({ effect: 500 });
        expect(readColumnWidths(ref('KEY1'))).toEqual({});
        expect(readColumnWidths(ref('NEW'))).toEqual({ effect: 300 });
    });

    it('reads a damaged preference as no widths', () => {
        for (const value of ['{', '[]', 'null', '{"1/AAAA1111":{"effect":"wide","design":-4}}']) {
            prefs.set('tables.columnWidths', value);
            expect(readColumnWidths(ref('AAAA1111'))).toEqual({});
        }
    });
});
