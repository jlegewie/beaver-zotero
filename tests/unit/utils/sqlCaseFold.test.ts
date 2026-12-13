import { describe, expect, it } from 'vitest';
import { containsFoldedSql } from '../../../src/utils/sqlCaseFold';

describe('containsFoldedSql', () => {
    it('uppercases an ASCII needle in JavaScript so SQL calls no function per row', () => {
        expect(containsFoldedSql('folded', 'neuroscience')).toEqual({
            sql: 'instr(folded, ?) > 0',
            param: 'NEUROSCIENCE',
        });
    });

    it('leaves a non-ASCII needle to SQLite UPPER(), the mapping the column was folded with', () => {
        expect(containsFoldedSql('folded', 'kırsal')).toEqual({
            sql: 'instr(folded, UPPER(?)) > 0',
            param: 'kırsal',
        });
    });

    it('keeps LIKE for a needle holding a LIKE wildcard so it matches as before', () => {
        expect(containsFoldedSql('folded', 'my_host.example')).toEqual({
            sql: 'folded LIKE ?',
            param: '%my_host.example%',
        });
    });

    it('keeps LIKE for a needle holding U+0000, which LIKE reads as its escape', () => {
        expect(containsFoldedSql('folded', 'alpha\u0000beta').sql).toBe('folded LIKE ?');
    });
});
