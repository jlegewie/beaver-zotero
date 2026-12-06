import { describe, expect, it } from 'vitest';
import { lookupView, optionView, suggestionDetail } from '../../../react/components/preferences/libraryAccess/lookupView';
import type { LibraryLookupResponse } from '../../../src/services/pdfRecovery/library/lookup';

const OA = (domain: string, verified = true) => ({
    kind: 'openathens' as const,
    prefix: `https://go.openathens.net/redirector/${domain}?url=`,
    verified,
});
const EZ = (host: string) => ({ kind: 'ezproxy' as const, prefix: `https://${host}/login?url=`, verified: true });

function response(overrides: Partial<LibraryLookupResponse>): LibraryLookupResponse {
    return { status: 'found', institution_name: null, country: null, candidates: [], options: [], ...overrides };
}

describe('lookupView', () => {
    it('offers the first OpenAthens link of a found institution', () => {
        expect(lookupView(response({
            institution_name: 'Harvard University',
            country: 'United States',
            candidates: [OA('harvard.edu'), EZ('ezp.lib.harvard.edu')],
        }))).toEqual({
            kind: 'found',
            name: 'Harvard University',
            country: 'United States',
            prefix: 'https://go.openathens.net/redirector/harvard.edu?url=',
            domain: 'harvard.edu',
            verified: true,
        });
    });

    it('prefers OpenAthens even when an EZproxy link comes first', () => {
        const view = lookupView(response({ institution_name: 'X', candidates: [EZ('proxy.x.edu'), OA('x.edu', false)] }));
        expect(view).toMatchObject({ kind: 'found', domain: 'x.edu', verified: false });
    });

    it('says an EZproxy-only library is not supported yet', () => {
        expect(lookupView(response({ institution_name: 'University of Michigan', candidates: [EZ('proxy.lib.umich.edu')] })))
            .toEqual({ kind: 'unsupported', name: 'University of Michigan', country: null, host: 'proxy.lib.umich.edu' });
    });

    it('reports no link, with the recognised name when there is one', () => {
        expect(lookupView(response({ status: 'not_found', institution_name: 'Deep Springs College', country: 'United States' })))
            .toEqual({ kind: 'not_found', name: 'Deep Springs College', country: 'United States' });
        expect(lookupView(response({ status: 'not_found' }))).toEqual({ kind: 'not_found', name: null, country: null });
    });

    it('skips a link the plugin cannot read', () => {
        const view = lookupView(response({
            institution_name: 'X',
            candidates: [{ kind: 'openathens', prefix: 'https://example.org/not-a-redirector', verified: true }],
        }));
        expect(view.kind).toBe('not_found');
    });

    it('lists the institutions an ambiguous name could mean, each with its answer', () => {
        const view = lookupView(response({
            status: 'ambiguous',
            options: [
                { institution_name: 'Washington University in St. Louis', country: 'United States', candidates: [EZ('libproxy.wustl.edu')] },
                { institution_name: 'University of Washington', country: 'United States', candidates: [OA('uw.edu')] },
            ],
        }));
        expect(view.kind).toBe('choose');
        if (view.kind !== 'choose') return;
        expect(view.options.map((o) => [o.institution_name, optionView(o).kind])).toEqual([
            ['Washington University in St. Louis', 'unsupported'],
            ['University of Washington', 'found'],
        ]);
    });

    it('names a known OpenAthens link in a suggestion\'s second line, not a link Beaver can\'t use', () => {
        expect(suggestionDetail({ name: 'Harvard University', country: 'United States', access: 'openathens' })).toBe('United States · OpenAthens');
        expect(suggestionDetail({ name: 'University of Michigan', country: 'United States', access: 'ezproxy' })).toBe('United States');
        expect(suggestionDetail({ name: 'Humboldt-Universität zu Berlin', country: 'Germany' })).toBe('Germany');
        expect(suggestionDetail({ name: 'Somewhere', country: null })).toBeNull();
    });
});
