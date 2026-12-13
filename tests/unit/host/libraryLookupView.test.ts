import { describe, expect, it } from 'vitest';
import { lookupView, optionView, suggestionDetail } from '../../../react/components/preferences/libraryAccess/lookupView';
import type { LibraryLookupResponse } from '../../../src/services/pdfRecovery/library/lookup';

const OA = (domain: string, verified = true) => ({
    kind: 'openathens' as const,
    prefix: `https://go.openathens.net/redirector/${domain}?url=`,
    verified,
    confirmed: true,
});
const EZ = (host: string, verified = true) => ({ kind: 'ezproxy' as const, prefix: `https://${host}/login?url=`, verified, confirmed: true });
/** An EZproxy link the lookup found named on `page` but couldn't tie to the institution. */
const UNCONFIRMED = (host: string, page: string | null, verified = true) => ({ ...EZ(host, verified), confirmed: false, evidence_url: page });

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
            service: 'openathens',
            prefix: 'https://go.openathens.net/redirector/harvard.edu?url=',
            place: 'harvard.edu',
            verified: true,
            unconfirmedSite: null,
            unconfirmedPage: null,
            signIns: [],
        });
    });

    it('prefers OpenAthens among links equally checked, even when an EZproxy link comes first', () => {
        const view = lookupView(response({ institution_name: 'X', candidates: [EZ('proxy.x.edu', false), OA('x.edu', false)] }));
        expect(view).toMatchObject({ kind: 'found', service: 'openathens', place: 'x.edu', verified: false });
    });

    it('prefers a checked EZproxy link to an unchecked OpenAthens one', () => {
        const view = lookupView(response({ institution_name: 'X', candidates: [OA('x.edu', false), EZ('proxy.x.edu')] }));
        expect(view).toMatchObject({ kind: 'found', service: 'ezproxy', place: 'proxy.x.edu', verified: true });
    });

    it("offers an EZproxy-only library, showing the proxy's host and port", () => {
        expect(lookupView(response({ institution_name: 'University of Michigan', candidates: [{ ...EZ('proxy.lib.umich.edu:2443'), prefix: 'https://proxy.lib.umich.edu:2443/login?qurl=' }] })))
            .toEqual({
                kind: 'found',
                name: 'University of Michigan',
                country: null,
                service: 'ezproxy',
                prefix: 'https://proxy.lib.umich.edu:2443/login?qurl=',
                place: 'proxy.lib.umich.edu:2443',
                verified: true,
                unconfirmedSite: null,
                unconfirmedPage: null,
                signIns: [],
            });
    });

    it('offers an unconfirmed EZproxy link with the site of the page that named it', () => {
        expect(lookupView(response({
            institution_name: 'Salem Public Library',
            candidates: [UNCONFIRMED('proxy7.noblenet.org', 'https://www.salempl.org/research/databases')],
        }))).toEqual({
            kind: 'found',
            name: 'Salem Public Library',
            country: null,
            service: 'ezproxy',
            prefix: 'https://proxy7.noblenet.org/login?url=',
            place: 'proxy7.noblenet.org',
            verified: true,
            unconfirmedSite: 'salempl.org',
            unconfirmedPage: 'https://www.salempl.org/research/databases',
            signIns: [],
        });
    });

    it('prefers a confirmed link to an unconfirmed one, whatever else ranks them', () => {
        const view = lookupView(response({
            institution_name: 'X',
            candidates: [UNCONFIRMED('proxy.x.org', 'https://x.org/'), OA('x.org', false), EZ('ezp.x.org', false)],
        }));
        expect(view).toMatchObject({ kind: 'found', service: 'openathens', verified: false, unconfirmedSite: null });
        expect(lookupView(response({ institution_name: 'X', candidates: [UNCONFIRMED('proxy.x.org', 'https://x.org/'), EZ('ezp.x.org', false)] })))
            .toMatchObject({ place: 'ezp.x.org', unconfirmedSite: null });
    });

    it('ranks unconfirmed links among themselves as before', () => {
        const view = lookupView(response({
            institution_name: 'X',
            candidates: [UNCONFIRMED('a.x.org', 'https://x.org/', false), UNCONFIRMED('b.x.org', 'https://lib.x.org/')],
        }));
        expect(view).toMatchObject({ place: 'b.x.org', unconfirmedSite: 'lib.x.org' });
    });

    it('skips an unconfirmed link without a web page that named it', () => {
        for (const page of [null, '', 'not a url', 'javascript:alert(1)', 'file:///etc/passwd']) {
            expect(lookupView(response({ institution_name: 'X', candidates: [UNCONFIRMED('proxy.x.org', page)] })).kind).toBe('not_found');
        }
        expect(lookupView(response({ institution_name: 'X', candidates: [UNCONFIRMED('proxy.x.org', null), UNCONFIRMED('ezp.x.org', 'https://x.org/a')] })))
            .toMatchObject({ place: 'ezp.x.org', unconfirmedSite: 'x.org' });
    });

    it('treats a link without an explicit confirmation as unconfirmed', () => {
        const { confirmed: _, ...unmarked } = EZ('proxy.x.org');
        expect(lookupView(response({ institution_name: 'X', candidates: [unmarked as any] })).kind).toBe('not_found');
        expect(lookupView(response({ institution_name: 'X', candidates: [{ ...unmarked, evidence_url: 'https://x.org/' } as any] })))
            .toMatchObject({ unconfirmedSite: 'x.org' });
    });

    it('skips a link whose kind is not what the backend says', () => {
        const view = lookupView(response({ institution_name: 'X', candidates: [{ kind: 'ezproxy', prefix: 'https://go.openathens.net/redirector/x.edu?url=', verified: true, confirmed: true }] }));
        expect(view.kind).toBe('not_found');
    });

    it('reports no link, with the recognised name when there is one', () => {
        expect(lookupView(response({ status: 'not_found', institution_name: 'Deep Springs College', country: 'United States' })))
            .toEqual({ kind: 'not_found', name: 'Deep Springs College', country: 'United States' });
        expect(lookupView(response({ status: 'not_found' }))).toEqual({ kind: 'not_found', name: null, country: null });
    });

    it('skips a link the plugin cannot read', () => {
        const view = lookupView(response({
            institution_name: 'X',
            candidates: [{ kind: 'openathens', prefix: 'https://example.org/not-a-redirector', verified: true, confirmed: true }],
        }));
        expect(view.kind).toBe('not_found');
    });

    it('lists the institutions an ambiguous name could mean, each with its answer', () => {
        const view = lookupView(response({
            status: 'ambiguous',
            options: [
                { institution_name: 'Washington University in St. Louis', country: 'United States', candidates: [EZ('libproxy.wustl.edu')] },
                { institution_name: 'University of Washington', country: 'United States', candidates: [OA('uw.edu')] },
                { institution_name: 'Washington County Library', country: 'United States', candidates: [UNCONFIRMED('ezproxy.wcl.org', 'https://wcl.org/research')] },
            ],
        }));
        expect(view.kind).toBe('choose');
        if (view.kind !== 'choose') return;
        expect(view.options.map((o) => {
            const option = optionView(o);
            return [o.institution_name, option.kind, option.kind === 'found' ? option.unconfirmedSite : undefined];
        })).toEqual([
            ['Washington University in St. Louis', 'found', null],
            ['University of Washington', 'found', null],
            ['Washington County Library', 'found', 'wcl.org'],
        ]);
    });

    it('says a library sign-in is available, without naming its kind, only when a lookup finds one Beaver can use', () => {
        for (const access of ['openathens', 'ezproxy', 'saml'] as const) {
            expect(suggestionDetail({ name: 'Harvard University', country: 'United States', access })).toBe('United States · Library sign-in available');
        }
        expect(suggestionDetail({ name: 'Somewhere', country: null, access: 'saml' })).toBe('Library sign-in available');
        // A kind of link Beaver can't sign in with is not promised.
        expect(suggestionDetail({ name: 'Somewhere', country: 'Japan', access: 'shibboleth' as any })).toBe('Japan');
        expect(suggestionDetail({ name: 'Somewhere', country: 'Japan', access: 'toString' as any })).toBe('Japan');
        expect(suggestionDetail({ name: 'Humboldt-Universität zu Berlin', country: 'Germany' })).toBe('Germany');
        expect(suggestionDetail({ name: 'Somewhere', country: null })).toBeNull();
    });

    describe('university sign-in', () => {
        const SAML = (entityId: string, ssoHosts: string[], displayName: string) => ({
            kind: 'saml' as const, prefix: '', verified: true, confirmed: true,
            entity_id: entityId, sso_hosts: ssoHosts, display_name: displayName, federation: 'https://www.aai.dfn.de',
        });
        const HU = SAML('https://shib-idp.cms.hu-berlin.de/idp/shibboleth', ['shib-idp.cms.hu-berlin.de'], 'Humboldt-Universität zu Berlin');
        const MED = SAML('https://auth.medizin.uni-tuebingen.de', ['auth.medizin.uni-tuebingen.de'], 'University Hospital Tuebingen');

        it('offers the institution\'s sign-ins in the backend\'s order, the first one picked', () => {
            const view = lookupView(response({ institution_name: 'Humboldt-Universität zu Berlin', country: 'Germany', candidates: [HU, MED] }));
            expect(view).toMatchObject({
                kind: 'found',
                service: 'saml',
                name: 'Humboldt-Universität zu Berlin',
                prefix: 'saml:shib-idp.cms.hu-berlin.de|https://shib-idp.cms.hu-berlin.de/idp/shibboleth',
                place: 'shib-idp.cms.hu-berlin.de',
            });
            expect(view.kind === 'found' && view.signIns.map((choice) => choice.name)).toEqual(['Humboldt-Universität zu Berlin', 'University Hospital Tuebingen']);
        });

        it('prefers a checked link the institution owns, and a sign-in to anything else', () => {
            expect(lookupView(response({ institution_name: 'X', candidates: [HU, OA('x.edu')] }))).toMatchObject({ service: 'openathens' });
            expect(lookupView(response({ institution_name: 'X', candidates: [OA('x.edu', false), HU] }))).toMatchObject({ service: 'saml' });
            expect(lookupView(response({ institution_name: 'X', candidates: [UNCONFIRMED('proxy7.noblenet.org', 'https://www.salempl.org/'), HU] })))
                .toMatchObject({ service: 'saml' });
        });

        it('skips a sign-in it can\'t store', () => {
            const broken = { ...HU, entity_id: null, sso_hosts: ['not a host'] };
            expect(lookupView(response({ institution_name: 'X', candidates: [broken] }))).toEqual({ kind: 'not_found', name: 'X', country: null });
        });
    });
});
