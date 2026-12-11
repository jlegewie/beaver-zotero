/**
 * Case-insensitive substring tests against a column folded once in SQL.
 *
 * Zotero's SQLite (mozStorage) LIKE compares the uppercase form of each
 * character, and its UPPER() applies the same mapping. So for a column folded
 * with UPPER(), `instr(folded, UPPER(needle)) > 0` is the test
 * `column LIKE '%needle%'` made, without re-folding the column per needle.
 *
 * Esbuild-safe: no imports.
 */

/**
 * SQL testing whether `foldedColumn` (an UPPER()-folded expression) contains
 * `needle`, plus its bound parameter. ASCII needles are uppercased here, which
 * matches UPPER() and keeps the function call out of the row loop; any other
 * needle is uppercased by SQLite. A needle holding a character LIKE treats
 * specially (the `_` and `%` wildcards, and U+0000, which mozStorage's LIKE
 * reads as its escape) keeps the LIKE form, so it matches as it did.
 */
export function containsFoldedSql(foldedColumn: string, needle: string): { sql: string; param: string } {
    if (/[%_\0]/.test(needle)) {
        return { sql: `${foldedColumn} LIKE ?`, param: `%${needle}%` };
    }
    if (!/[^\x20-\x7e]/.test(needle)) {
        return { sql: `instr(${foldedColumn}, ?) > 0`, param: needle.toUpperCase() };
    }
    return { sql: `instr(${foldedColumn}, UPPER(?)) > 0`, param: needle };
}
