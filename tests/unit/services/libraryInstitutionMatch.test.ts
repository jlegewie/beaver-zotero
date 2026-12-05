import { describe, expect, it } from 'vitest';
import {
    buildInstitutionIndex,
    foldName,
    suggestInstitutions,
} from '../../../src/services/pdfRecovery/library/institutionMatch';
import type { InstitutionEntry } from '../../../src/services/pdfRecovery/library/lookup';

const LIST: InstitutionEntry[] = [
    { name: 'Harvard University', country: 'United States' },
    { name: 'Harvard Medical School', country: 'United States' },
    { name: 'Massachusetts Institute of Technology', country: 'United States' },
    { name: 'University College London', country: 'United Kingdom' },
    { name: "King's College London", country: 'United Kingdom' },
    { name: 'Trinity College', country: 'United States' },
    { name: 'Trinity College Dublin', country: 'Ireland' },
    { name: 'Ruprecht-Karls-Universität Heidelberg', country: 'Germany' },
    { name: 'University of Michigan', country: 'United States' },
    { name: 'Michigan State University', country: 'United States' },
    { name: 'National University of Singapore', country: 'Singapore' },
];

const names = (text: string, list = LIST) => suggestInstitutions(buildInstitutionIndex(list), text).map((e) => e.name);

describe('foldName', () => {
    it('ignores case, accents, apostrophes and punctuation', () => {
        expect(foldName("King's College, London")).toBe('kings college london');
        expect(foldName('Ruprecht-Karls-Universität')).toBe('ruprecht karls universitat');
        expect(foldName('  École  Normale ')).toBe('ecole normale');
    });

    it('keeps letters of other scripts', () => {
        expect(foldName('東京大学')).toBe('東京大学');
    });
});

describe('suggestInstitutions', () => {
    it('suggests names that start with the typed text first', () => {
        expect(names('Harv')).toEqual(['Harvard University', 'Harvard Medical School']);
    });

    it('ranks initials above names that start with the same letters, and reads them before a comma', () => {
        const list: InstitutionEntry[] = [
            { name: 'Mitchell College', country: 'United States' },
            { name: 'MIT Art, Design and Technology University', country: 'India' },
            { name: 'Massachusetts Institute of Technology', country: 'United States' },
            { name: 'University College London, University of London', country: 'United Kingdom' },
            { name: "King's College London, University of London", country: 'United Kingdom' },
        ];
        expect(names('MIT', list)[0]).toBe('Massachusetts Institute of Technology');
        expect(names('ucl', list)[0]).toBe('University College London, University of London');
        expect(names('KCL', list)[0]).toBe("King's College London, University of London");
    });

    it('matches initials', () => {
        expect(names('MIT')[0]).toBe('Massachusetts Institute of Technology');
        expect(names('ucl')[0]).toBe('University College London');
        expect(names('KCL')[0]).toBe("King's College London");
        expect(names('NUS')[0]).toBe('National University of Singapore');
    });

    it('matches typed words in any order, country words included', () => {
        expect(names('college trinity')).toEqual(['Trinity College', 'Trinity College Dublin']);
        expect(names('trinity ireland')).toEqual(['Trinity College Dublin']);
    });

    it('ignores accents in the typed text and the names', () => {
        expect(names('universitat heidelberg')).toEqual(['Ruprecht-Karls-Universität Heidelberg']);
        expect(names('Universität Heid')).toEqual(['Ruprecht-Karls-Universität Heidelberg']);
    });

    it('ranks the exact name above longer names that contain it', () => {
        expect(names('Trinity College')).toEqual(['Trinity College', 'Trinity College Dublin']);
        expect(names('michigan')).toEqual(['Michigan State University', 'University of Michigan']);
    });

    it('suggests nothing for one character or for text no name has', () => {
        expect(names('h')).toEqual([]);
        expect(names('Deep Springs')).toEqual([]);
    });

    it('returns at most eight suggestions', () => {
        const many = Array.from({ length: 20 }, (_, i) => ({ name: `College ${i}`, country: null }));
        expect(names('college', many)).toHaveLength(8);
    });
});
