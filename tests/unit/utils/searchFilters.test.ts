import { describe, expect, it } from 'vitest';
import {
    matchesPublicationYear,
    matchesCreatorName,
    titleLabelFilter,
    titleTermFilter,
} from '../../../src/utils/searchFilters';

describe('title label boundaries', () => {
    it.each([
        ['Vitamin D', 'Vitamin D3 levels in calves', true],
        ['Vitamin D', 'Vitamin D<sub>3</sub> in milk', true],
        ['Vitamin D', 'Vitamin D₃ in milk', true],
        ['Vitamin B', 'Vitamin B12 deficiency', true],
        ['Plan B', 'Plan B2', true],
        ['Hepatitis C', 'Hepatitis C4', true],
        ['Hepatitis C', 'Hepatitis C in children', true],
        ['ビタミン C', 'ビタミン C2の効果', true],
        ['Vitamin B1', 'Vitamin B1 status', true],
        ['Hepatitis C', 'Hepatitis Care', false],
        ['Vitamin B1', 'Vitamin B12 deficiency', false],
        ['Report 6', 'Report 16', false],
        ['Report 1', 'Report 16', false],
        ['Volume II', 'Volume III', false],
        ['Plan B', 'Plan 2B', false],
        ['D vitamin', '3D vitamin', false],
    ] as const)('checks "%s" against "%s" as a phrase and as terms', (query, title, matches) => {
        expect(titleLabelFilter(query)?.(title)).toBe(matches);
        expect(titleTermFilter(query.split(' '))?.(title)).toBe(matches);
    });

    it('allows a later label to satisfy a term but not the original phrase', () => {
        const title = 'Vitamin Deficiency and D3';
        expect(titleLabelFilter('Vitamin D')?.(title)).toBe(false);
        expect(titleTermFilter(['Vitamin', 'D'])?.(title)).toBe(true);
    });
});

describe('publication-year bounds', () => {
    it.each(['', null, 'undated', '0000-00-00'])(
        'excludes unknown date %s when bounded',
        (date) => {
            expect(matchesPublicationYear(date, 2020)).toBe(false);
            expect(matchesPublicationYear(date, undefined, 2010)).toBe(false);
            expect(matchesPublicationYear(date)).toBe(true);
        },
    );
    it.each(['2016', '2016-00-00', '2016-01', '2016-01-01', 'June 2016'])(
        'uses inclusive years for %s',
        (date) => {
            expect(matchesPublicationYear(date, undefined, 2015)).toBe(false);
            expect(matchesPublicationYear(date, 2017)).toBe(false);
            expect(matchesPublicationYear(date, 2016, 2016)).toBe(true);
        },
    );
});

describe('creator-name matching', () => {
    const creators = [
        { firstName: 'Joscha', lastName: 'Legewie' },
        { firstName: 'Jeffrey', lastName: 'Fagan' },
    ];
    it.each(['joscha', 'LEGEWIE', 'Joscha Legewie', 'Legewie, Joscha'])(
        'matches %s',
        (query) => {
            expect(matchesCreatorName(creators, query)).toBe(true);
        },
    );
    it('requires the tokens to belong to one creator', () => {
        expect(matchesCreatorName(creators, 'Joscha Fagan')).toBe(false);
        expect(matchesCreatorName(creators, '')).toBe(false);
    });
    it('supports institutional creators', () => {
        expect(
            matchesCreatorName(
                [{ lastName: 'World Health Organization' }],
                'world health',
            ),
        ).toBe(true);
    });
});
