/**
 * What the library settings show for a lookup's answer. Pure: no Zotero, no
 * React.
 */

import { isHttpUrl, webPageSiteName } from '@beaver/agent-core/identity/webPages';
import {
    LIBRARY_LINK_KINDS,
    libraryLinkPlace,
    parseLibraryLink,
    samlLink,
    type LibraryLinkKind,
} from '../../../../src/services/pdfRecovery/library/link';
import type {
    InstitutionEntry,
    LibraryInstitutionMatch,
    LibraryLinkCandidate,
    LibraryLookupResponse,
} from '../../../../src/services/pdfRecovery/library/lookup';

/** One institution's answer. */
export type InstitutionView =
    | {
        kind: 'found';
        name: string;
        country: string | null;
        /** The link's sign-in service. */
        service: LibraryLinkKind;
        /** The link to connect with, in the form the plugin stores. */
        prefix: string;
        /** Where the link signs in, to show: "harvard.edu", or an EZproxy server's host. */
        place: string;
        /** Whether the backend confirmed the link works. */
        verified: boolean;
        /**
         * For a link Beaver couldn't tie to the institution: the host of the
         * page that named it ("salempl.org"), which the user confirms is their
         * library's before connecting. Null for a confirmed link.
         */
        unconfirmedSite: string | null;
        /** The page that named an unconfirmed link, for the user to open; null for a confirmed link. */
        unconfirmedPage: string | null;
        /**
         * University sign-in: the institution's identity providers, main one
         * first; the user picks one when there are several. Empty for a link.
         */
        signIns: SignInChoice[];
    }
    | { kind: 'not_found'; name: string | null; country: string | null };

/** One of an institution's university sign-ins, ready to connect. */
export interface SignInChoice {
    /** The sign-in in the form the plugin stores (`samlLink`). */
    prefix: string;
    /** Its identity provider's name, as its federation lists it. */
    name: string;
    /** The host its sign-in starts on. */
    place: string;
}

export type LookupView =
    | InstitutionView
    /** The name fits several institutions: the user picks one. */
    | { kind: 'choose'; options: LibraryInstitutionMatch[] };

/**
 * A suggestion's second line: its country, and that a library sign-in is
 * available when a lookup of it is known to return one Beaver can use
 * (`access`, from the backend). The kind isn't named: the lookup's result may
 * offer another kind the institution also has, and users don't know the names.
 */
export function suggestionDetail(institution: InstitutionEntry): string | null {
    const access = institution.access && LIBRARY_LINK_KINDS.has(institution.access) ? 'Library sign-in available' : null;
    return [institution.country, access].filter(Boolean).join(' · ') || null;
}

/**
 * Links the institution is shown to own first, then verified ones, then
 * OpenAthens before EZproxy; otherwise in the backend's order. A university
 * sign-in comes after a checked link the institution owns (a link wraps any
 * publisher's article; a sign-in only those Beaver has direct links for), and
 * before any other.
 */
function rank(candidate: LibraryLinkCandidate): number {
    if (candidate.kind === 'saml') return 1.5;
    return (candidate.confirmed === true ? 0 : 4) + (candidate.verified ? 0 : 2) + (candidate.kind === 'openathens' ? 0 : 1);
}

/** The institution's university sign-ins, in the backend's order. */
function signInChoices(candidates: LibraryLinkCandidate[]): SignInChoice[] {
    return candidates.flatMap((candidate) => {
        if (candidate.kind !== 'saml' || typeof candidate.entity_id !== 'string' || !Array.isArray(candidate.sso_hosts)) return [];
        const prefix = samlLink({ entityId: candidate.entity_id, ssoHosts: candidate.sso_hosts.filter((host) => typeof host === 'string') });
        if (!prefix) return [];
        const place = libraryLinkPlace(prefix);
        return [{ prefix, name: candidate.display_name?.trim() || place, place }];
    });
}

function institutionView(name: string | null, country: string | null, candidates: LibraryLinkCandidate[]): InstitutionView {
    const ordered = candidates.map((candidate, index) => ({ candidate, index }))
        .sort((a, b) => rank(a.candidate) - rank(b.candidate) || a.index - b.index);
    for (const { candidate } of ordered) {
        if (candidate.kind === 'saml') {
            const signIns = signInChoices(candidates);
            if (!signIns.length) continue;
            return {
                kind: 'found',
                name: name ?? signIns[0].name,
                country,
                service: 'saml',
                prefix: signIns[0].prefix,
                place: signIns[0].place,
                verified: true,
                unconfirmedSite: null,
                unconfirmedPage: null,
                signIns,
            };
        }
        const parsed = parseLibraryLink(candidate.prefix);
        // A candidate whose link reads as the other kind is not what the backend said it is.
        if (!parsed.ok || parsed.kind !== candidate.kind) continue;
        // Anything but an explicit `true` is unconfirmed. Its warning names the
        // page that named the link, so one without such a page is not offered.
        const page = candidate.confirmed === true || !isHttpUrl(candidate.evidence_url) ? null : candidate.evidence_url.trim();
        const unconfirmedSite = page ? webPageSiteName(null, page) || null : null;
        if (candidate.confirmed !== true && !unconfirmedSite) continue;
        return {
            kind: 'found',
            name: name ?? parsed.name,
            country,
            service: parsed.kind,
            prefix: parsed.prefix,
            place: libraryLinkPlace(parsed.prefix),
            verified: candidate.verified,
            unconfirmedSite,
            unconfirmedPage: unconfirmedSite ? page : null,
            signIns: [],
        };
    }
    return { kind: 'not_found', name, country };
}

/** One of the institutions an ambiguous name could mean, as the user picked it. */
export function optionView(option: LibraryInstitutionMatch): InstitutionView {
    return institutionView(option.institution_name, option.country ?? null, option.candidates);
}

export function lookupView(response: LibraryLookupResponse): LookupView {
    if (response.status === 'ambiguous') return { kind: 'choose', options: response.options };
    return institutionView(response.institution_name ?? null, response.country ?? null, response.candidates);
}
