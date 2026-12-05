/**
 * What the library settings show for a lookup's answer.
 *
 * The plugin signs in through OpenAthens links only, so an institution whose
 * library has only an EZproxy link is shown as not supported yet. Pure: no
 * Zotero, no React.
 */

import { parseLibraryLink } from '../../../../src/services/pdfRecovery/library/link';
import type {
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
        /** The link to connect with, in the form the plugin stores. */
        prefix: string;
        /** The organisation's domain in the link, to show: "harvard.edu". */
        domain: string;
        /** Whether the backend confirmed the link works. */
        verified: boolean;
    }
    /** Only a link Beaver can't use yet (EZproxy). */
    | { kind: 'unsupported'; name: string; country: string | null; host: string }
    | { kind: 'not_found'; name: string | null; country: string | null };

export type LookupView =
    | InstitutionView
    /** The name fits several institutions: the user picks one. */
    | { kind: 'choose'; options: LibraryInstitutionMatch[] };

/** The organisation domain of an OpenAthens redirector prefix. */
export function redirectorDomain(prefix: string): string {
    return prefix.split('/redirector/')[1]?.split(/[?#/]/)[0] ?? prefix;
}

function hostOf(prefix: string): string {
    try {
        return new URL(prefix).host;
    } catch {
        return prefix;
    }
}

function institutionView(name: string | null, country: string | null, candidates: LibraryLinkCandidate[]): InstitutionView {
    // Verified links come first, so the first usable link is the best one.
    for (const candidate of candidates) {
        if (candidate.kind !== 'openathens') continue;
        const parsed = parseLibraryLink(candidate.prefix);
        if (!parsed.ok) continue;
        return {
            kind: 'found',
            name: name ?? parsed.name,
            country,
            prefix: parsed.prefix,
            domain: redirectorDomain(parsed.prefix),
            verified: candidate.verified,
        };
    }
    const ezproxy = candidates.find((candidate) => candidate.kind === 'ezproxy');
    if (ezproxy && name) return { kind: 'unsupported', name, country, host: hostOf(ezproxy.prefix) };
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
