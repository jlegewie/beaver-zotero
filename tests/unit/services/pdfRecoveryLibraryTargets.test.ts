import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LIBRARY_PACE_MS } from '../../../src/services/pdfRecovery/library/access';
import { libraryAttemptEnded } from '../../../src/services/pdfRecovery/library/types';
import { createLibraryAccess } from '../../../src/services/pdfRecovery/library/zotero';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => prefs.set(key, value),
}));
vi.mock('../../../src/services/pdfRecovery/checkWindow', () => ({ canOpenCheckWindow: () => true }));

const request = vi.fn();
const ref = { libraryId: 1, itemKey: 'A' };
const options = (doi: string) => ({ doi, signal: new AbortController().signal });
const target = (url: string) => ({ status: 200, response: { values: [{ type: 'URL', data: { value: url } }] } });
const pdf = { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://www.jstor.org/file', host: 'www.jstor.org' } as const;

beforeEach(() => {
    vi.clearAllMocks();
    prefs.clear();
    const first = { id: 'one', kind: 'saml', prefix: 'saml:idp.example.edu|urn:example:university', name: 'Example' };
    prefs.set('libraryAccessConfirmation', JSON.stringify(['a', first.id, first.kind, first.prefix, first.name]));
    const account = { subscribe: (listener: any) => listener({
        session: { user: { id: 'a' } }, generation: 1,
        data: { profile: { user_id: 'a' }, library_access: { revision: 1, libraries: [first] } },
    }) };
    request.mockReset();
    vi.stubGlobal('Zotero', { HTTP: { request }, Beaver: { account, runtime: { publish: vi.fn() } } });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('retries a failed JSTOR lookup in the same session, then caches and paces the resolved publisher', async () => {
    vi.useFakeTimers();
    const library = createLibraryAccess();
    const paper = options('10.2307/2345');
    const browse = vi.fn(async () => pdf);
    request.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(target('https://www.jstor.org/stable/2345'));
    expect(await library.fetch(ref, paper)).toEqual({ status: 'failed', reason: 'no_pdf', detail: 'doi_lookup_failed', host: null });
    const snapshot = library.snapshot();
    expect(libraryAttemptEnded(snapshot.outcomes['1-A'], snapshot.details['1-A'])).toBe(false);
    expect(prefs.has('libraryAccessDaily')).toBe(false);
    expect(JSON.stringify(snapshot)).not.toMatch(/idp\.example|urn:example|10\.2307/);

    const denied = { ...paper, assertAccess: () => { throw new Error('excluded'); } };
    expect(await library.attemptHere(ref, denied, browse)).toEqual({ status: 'cancelled' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await library.attemptHere(ref, paper, browse)).toEqual(pdf);
    expect(request).toHaveBeenCalledTimes(2);
    for (const call of request.mock.calls) {
        expect(call).toEqual(['GET', 'https://doi.org/api/handles/10.2307/2345?type=URL', expect.objectContaining({
            anon: true, successCodes: false, timeout: 10_000,
        })]);
    }
    expect(browse).toHaveBeenCalledWith(expect.objectContaining({
        url: 'https://shibbolethsp.jstor.org/start?entityID=urn%3Aexample%3Auniversity&site=jstor&dest=%2Fstable%2F2345',
        targetBase: 'jstor.org',
    }));
    expect(library.outcome(ref)).toBe('added');
    expect(library.snapshot().details['1-A']).toBeUndefined();
    const next = library.attemptHere(ref, paper, browse);
    await vi.advanceTimersByTimeAsync(LIBRARY_PACE_MS - 1);
    expect(browse).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).toEqual(pdf);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(prefs.get('libraryAccessDaily'))).count).toBe(2);
});

it.each([429, 503])('leaves HTTP %i retryable even with a parseable response', async (status) => {
    const library = createLibraryAccess();
    const paper = options(`10.2307/retry-${status}`);
    const browse = vi.fn(async () => pdf);
    const resolved = target('https://www.jstor.org/stable/2345');
    request.mockResolvedValueOnce({ ...resolved, status }).mockResolvedValueOnce(resolved);
    expect(await library.attemptHere(ref, paper, browse)).toMatchObject({ detail: 'doi_lookup_failed' });
    expect(browse).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await library.attemptHere(ref, paper, browse)).toEqual(pdf);
    expect(request).toHaveBeenCalledTimes(2);
});

it('keeps an unsupported registered publisher terminal even if the DOI has a fallback', async () => {
    const library = createLibraryAccess();
    const paper = options('10.1007/elsewhere');
    request.mockResolvedValueOnce(target('https://publisher.example/article'));
    const result = await library.fetch(ref, paper);
    expect(result).toMatchObject({ detail: 'no_direct_link' });
    expect(libraryAttemptEnded(library.outcome(ref), library.snapshot().details['1-A'])).toBe(true);
    expect(await library.articleLink(paper.doi)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
});

it('uses a known DOI link even while the resolver is unavailable', async () => {
    const library = createLibraryAccess();
    request.mockRejectedValueOnce(new Error('offline'));
    const browse = vi.fn(async () => pdf);
    expect(await library.attemptHere(ref, options('10.1007/known'), browse)).toEqual(pdf);
    expect(browse).toHaveBeenCalledWith(expect.objectContaining({
        url: expect.stringMatching(/^https:\/\/fsso\.springer\.com\//), targetBase: null,
    }));
});

it.each([
    { status: 400 },
    { status: 404, response: { responseCode: 100 } },
    { status: 200, response: { responseCode: 200, handle: '10.2307/missing' } },
])('retries an unreadable response but remembers a completed lookup without a URL ($status)', async (missing) => {
    const library = createLibraryAccess();
    const paper = options(`10.2307/missing-${missing.status}`);
    const browse = vi.fn(async () => pdf);
    request.mockResolvedValueOnce({ status: 200, response: null }).mockResolvedValueOnce(missing);
    expect(await library.attemptHere(ref, paper, browse)).toMatchObject({ detail: 'doi_lookup_failed' });
    expect(library.snapshot().session.results[0]).toMatchObject({ detail: 'doi_lookup_failed' });
    expect(await library.attemptHere(ref, paper, browse)).toMatchObject({ detail: 'no_direct_link' });
    expect(await library.articleLink(paper.doi)).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(browse).not.toHaveBeenCalled();
});

it('can retry when a DOI fallback could not identify the article without the registered domain', async () => {
    const library = createLibraryAccess();
    request.mockRejectedValueOnce(new Error('offline'));
    const result = await library.attemptHere(ref, options('10.1007/unknown'), async () => ({
        status: 'failed', reason: 'no_pdf', host: null, detail: 'page_unverified',
    }));
    expect(result).toMatchObject({ detail: 'doi_lookup_failed' });
});
