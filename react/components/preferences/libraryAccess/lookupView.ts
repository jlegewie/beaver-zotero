/**
 * What the library settings show for a lookup's answer. Pure: no Zotero, no
 * React.
 */

import { isHttpUrl, webPageSiteName } from '@beaver/agent-core/identity/webPages';
import {
    LIBRARY_LINK_KINDS,
    canSyncLink,
    libraryName,
    libraryLinkPlace,
    parseLibraryLink,
    parseSamlLink,
    samlLink,
    type LibraryLinkKind,
} from '../../../../src/services/pdfRecovery/library/link';
import type {
    InstitutionEntry,
    LibraryInstitutionMatch,
    LibraryLinkCandidate,
    LibraryLookupResponse,
} from '../../../../src/services/pdfRecovery/library/lookup';

export const SERVICES = {
    openathens: 'OpenAthens',
    ezproxy: 'EZproxy',
    saml: 'Direct sign-in',
};

export interface SignInChoice {
    service: LibraryLinkKind;
    /** The exact link to save, including the identity provider for a university sign-in. */
    prefix: string;
    name: string;
    place: string;
    verified: boolean;
    /** Only unconfirmed links need the user to check the page that named them. */
    evidence: { site: string; page: string } | null;
}

export interface FoundLibrary {
    kind: 'found';
    name: string;
    country: string | null;
    /** In preference order, with the default first. */
    choices: SignInChoice[];
}

export type InstitutionView =
    | FoundLibrary
    | { kind: 'not_found'; name: string | null; country: string | null };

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

function signInChoice(candidate: LibraryLinkCandidate): SignInChoice | null {
    if (candidate.kind === 'saml') {
        if (typeof candidate.entity_id !== 'string' || !Array.isArray(candidate.sso_hosts)) return null;
        const prefix = samlLink({ entityId: candidate.entity_id, ssoHosts: candidate.sso_hosts.filter((host) => typeof host === 'string') });
        if (!prefix || !canSyncLink(prefix)) return null;
        const place = libraryLinkPlace(prefix);
        const name = typeof candidate.display_name === 'string' && libraryName(candidate.display_name) || libraryName(place) || 'Your university';
        return { service: 'saml', prefix, name, place, verified: true, evidence: null };
    }
    if (typeof candidate.prefix !== 'string') return null;
    const parsed = parseLibraryLink(candidate.prefix);
    if (!parsed.ok || parsed.kind !== candidate.kind || !canSyncLink(parsed.prefix)) return null;

    let evidence = null;
    if (candidate.confirmed !== true) {
        if (!isHttpUrl(candidate.evidence_url)) return null;
        const page = candidate.evidence_url.trim();
        const site = webPageSiteName(null, page);
        if (!site) return null;
        evidence = { site, page };
    }
    return {
        service: parsed.kind, prefix: parsed.prefix, name: parsed.name, place: libraryLinkPlace(parsed.prefix),
        verified: candidate.verified, evidence,
    };
}

/** A provider stays the same when its advertised sign-in hosts change. */
function signInKey(prefix: string): string {
    const provider = parseSamlLink(prefix);
    return provider ? `saml:${provider.entityId}` : prefix;
}

/** Match the saved method even if a provider now advertises different sign-in hosts. */
export function savedMethod(view: FoundLibrary, prefix: string): SignInChoice | undefined {
    const key = signInKey(prefix);
    return view.choices.find((choice) => signInKey(choice.prefix) === key);
}

/** New sign-in hosts need an explicit update. A change of order doesn't. */
export function hasNewHosts(choice: SignInChoice, prefix: string): boolean {
    if (choice.service !== 'saml' || choice.prefix === prefix) return false;
    const old = parseSamlLink(prefix);
    return !!old && !!parseSamlLink(choice.prefix)?.ssoHosts.some((host) => !old.ssoHosts.includes(host));
}

function institutionView(name: string | null, country: string | null, candidates: LibraryLinkCandidate[]): InstitutionView {
    // Sort before deduplication so a stronger attribution wins. Equal ranks
    // keep the server's order, including the institution's main sign-in.
    const choices: SignInChoice[] = [];
    const seen = new Set<string>();
    for (const candidate of [...candidates].sort((a, b) => rank(a) - rank(b))) {
        const choice = signInChoice(candidate);
        if (!choice) continue;
        const key = signInKey(choice.prefix);
        if (seen.has(key)) continue;
        seen.add(key);
        choices.push(choice);
    }
    const institution = name?.trim() || null;
    if (!choices.length) return { kind: 'not_found', name: institution, country };
    return { kind: 'found', name: libraryName(institution ?? '') ?? choices[0].name, country, choices };
}

/** One of the institutions an ambiguous name could mean, as the user picked it. */
export function optionView(option: LibraryInstitutionMatch): InstitutionView {
    return institutionView(option.institution_name, option.country ?? null, option.candidates);
}

export function lookupView(response: LibraryLookupResponse): LookupView {
    if (response.status === 'ambiguous') return { kind: 'choose', options: response.options };
    return institutionView(response.institution_name ?? null, response.country ?? null, response.candidates);
}
