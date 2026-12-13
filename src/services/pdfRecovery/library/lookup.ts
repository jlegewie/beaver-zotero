/**
 * Finding the user's library link from their institution's name, through the
 * backend (`/api/v1/library-access/*`).
 *
 * - `institutions` is the list of known institutions, for suggestions while the
 *   user types. It is matched locally (`institutionMatch.ts`), so nothing the
 *   user types leaves the computer until they look an institution up. The list
 *   is kept in a file and refreshed at most weekly.
 * - `lookup` sends the institution the user looked up, typed or picked from the
 *   list, and returns the library links found for it.
 *
 * Esbuild- and webpack-safe: no `react/*` imports, no bare `addon`. Never log
 * the institution name.
 */

import { ApiService } from '@beaver/agent-core/transport/apiService';
import { isApiError } from '@beaver/agent-core/types/apiErrors';
import { logger } from '@beaver/agent-core/platform/logger';
import type { LibraryLinkKind } from './link';


/** One way into an institution's library. */
export interface LibraryLinkCandidate {
    kind: LibraryLinkKind;
    /** The prefix an encoded article link is appended to. */
    prefix: string;
    /**
     * A page that names the link. Always set when the link is unconfirmed:
     * then it is where the lookup found it, the institution's own site when it can.
     */
    evidence_url?: string | null;
    /** Whether the backend confirmed the link works. */
    verified: boolean;
    /**
     * Whether the institution is shown to own the link. An unconfirmed link
     * (EZproxy only) answers as a proxy and is named on a current page, but
     * nothing trusted ties it to the institution: the user confirms the page
     * is their library's before connecting.
     */
    confirmed: boolean;
    /**
     * University sign-in (`kind: "saml"`, whose `prefix` is empty): the
     * institution's identity provider, from federation metadata.
     */
    entity_id?: string | null;
    /** The hosts its sign-in starts on. */
    sso_hosts?: string[] | null;
    display_name?: string | null;
    federation?: string | null;
}

export interface LibraryInstitutionMatch {
    institution_name: string;
    country?: string | null;
    candidates: LibraryLinkCandidate[];
}

export interface LibraryLookupResponse {
    status: 'found' | 'not_found' | 'ambiguous';
    institution_name?: string | null;
    country?: string | null;
    candidates: LibraryLinkCandidate[];
    /** For `ambiguous`: the institutions the name could mean, each with its links. */
    options: LibraryInstitutionMatch[];
    cached?: boolean;
}

export interface InstitutionEntry {
    name: string;
    country: string | null;
    /** How well known the institution is, higher first; absent when unknown. Orders matches of equal quality. */
    prominence?: number | null;
    /** A library link a lookup of this institution is known to return; absent when none is known. */
    access?: LibraryLinkKind | null;
}

/** A data source of the institutions list, to attribute. */
export interface InstitutionSource {
    name: string;
    url: string;
    license: string;
    license_url: string;
}

export interface InstitutionList {
    version: string;
    sources: InstitutionSource[];
    institutions: InstitutionEntry[];
}

/** Why a lookup gave no answer. */
export type LookupFailure = 'rate_limited' | 'timed_out' | 'unavailable' | 'offline';

const LOOKUP_PATH = '/api/v1/library-access/lookup';
const INSTITUTIONS_PATH = '/api/v1/library-access/institutions';
/** The backend gives up after 50 s; wait a little longer for its answer. */
const LOOKUP_TIMEOUT_MS = 55_000;
const INSTITUTIONS_TIMEOUT_MS = 30_000;
/** How long the saved institutions list is used before it is fetched again. */
const INSTITUTIONS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const INSTITUTIONS_FILE = 'library-institutions.json';

let api: ApiService | null = null;

function client(): ApiService {
    api ??= new ApiService();
    return api;
}

/** Why a request failed, in the terms the settings show. */
export function lookupFailure(error: unknown): LookupFailure {
    if (isApiError(error)) {
        if (error.status === 429) return 'rate_limited';
        if (error.status === 504 || error.code === 'lookup_timed_out' || error.name === 'RequestTimeoutError') return 'timed_out';
        if (error.status === 0) return 'offline';
    }
    return 'unavailable';
}

/**
 * The library links for an institution: `country` is set when the user picked
 * it from the suggestions, which makes the lookup about exactly that one.
 */
/**
 * Whether the backend accepts `institution`: 2 to 200 characters once spaces
 * are collapsed, counted as the backend counts them (code points). Its error
 * for any other name echoes the name back, and error bodies are logged.
 */
export function isLookupName(institution: string): boolean {
    const length = [...institution.trim().replace(/\s+/g, ' ')].length;
    return length >= 2 && length <= 200;
}

export async function lookupLibrary(institution: string, country: string | null): Promise<LibraryLookupResponse> {
    if (!isLookupName(institution) || (country && [...country].length > 100)) throw new Error('Not an institution name');
    const body = country ? { institution, country } : { institution };
    return client().post<LibraryLookupResponse>(LOOKUP_PATH, body, { timeoutMs: LOOKUP_TIMEOUT_MS });
}

function isInstitutionList(value: unknown): value is InstitutionList {
    const list = value as InstitutionList | null;
    return !!list && typeof list.version === 'string' && Array.isArray(list.institutions) && Array.isArray(list.sources);
}

interface SavedInstitutions {
    fetchedAt: number;
    list: InstitutionList;
}

function institutionsPath(): string {
    return PathUtils.join(Zotero.DataDirectory.dir, 'beaver', INSTITUTIONS_FILE);
}

async function readSaved(): Promise<SavedInstitutions | null> {
    try {
        const saved = await IOUtils.readJSON(institutionsPath()) as SavedInstitutions;
        return saved && typeof saved.fetchedAt === 'number' && isInstitutionList(saved.list) ? saved : null;
    } catch {
        return null;
    }
}

async function save(saved: SavedInstitutions): Promise<void> {
    try {
        await IOUtils.makeDirectory(PathUtils.parent(institutionsPath())!, { ignoreExisting: true });
        await IOUtils.writeJSON(institutionsPath(), saved, { tmpPath: `${institutionsPath()}.tmp` });
    } catch (error) {
        logger(`Library lookup: could not save the institutions list: ${error instanceof Error ? error.name : 'error'}`, 2);
    }
}

let loading: Promise<InstitutionList | null> | null = null;
let loaded: SavedInstitutions | null = null;

async function loadInstitutions(): Promise<InstitutionList | null> {
    const saved = loaded ?? await readSaved();
    if (saved && Date.now() - saved.fetchedAt < INSTITUTIONS_MAX_AGE_MS) {
        loaded = saved;
        return saved.list;
    }
    try {
        const list = await client().get<InstitutionList>(INSTITUTIONS_PATH, { timeoutMs: INSTITUTIONS_TIMEOUT_MS });
        if (!isInstitutionList(list)) throw new Error('Unexpected institutions list');
        loaded = { fetchedAt: Date.now(), list };
        void save(loaded);
        return list;
    } catch (error) {
        logger(`Library lookup: institutions list unavailable (${lookupFailure(error)})`, 2);
        // An older list still serves suggestions; without one, the field takes free text.
        loaded = saved;
        return saved?.list ?? null;
    }
}

/**
 * The institutions list for suggestions: the saved copy while it is less than
 * a week old, else a fresh one (the saved copy if that fails). Null when no
 * list is available, so the field takes free text only. One load at a time.
 */
export function getInstitutions(): Promise<InstitutionList | null> {
    loading ??= loadInstitutions().finally(() => { loading = null; });
    return loading;
}

/** Forget the list held in memory (tests). */
export function resetInstitutionsCache(): void {
    loading = null;
    loaded = null;
}
