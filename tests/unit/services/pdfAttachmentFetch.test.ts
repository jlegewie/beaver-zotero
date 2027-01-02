import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchPdfAttachment, zoteroResolverSource } from '../../../src/services/pdfAttachmentFetch';
import { LibraryMutations } from '../../../src/services/libraryMutations';
import { createPdfFetchDiagnostics } from '../../../src/services/pdfFetchDiagnostics';
import { CHALLENGE_COOLDOWN_MS, InstancePdfRecovery } from '../../../src/services/pdfRecovery/service';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/systemTimers', () => ({ getSystemTimers: () => ({ setTimeout, clearTimeout }) }));

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

const result = { url: 'https://example.org/paper.pdf', mimeType: 'application/pdf', props: {} };
let mutations: LibraryMutations;
let download: ReturnType<typeof vi.fn>;
let save: ReturnType<typeof vi.fn>;
let remove: ReturnType<typeof vi.fn>;
let parent: any;
let controller: AbortController;
let allowed: boolean;
let generation: number;
let assertAccess: () => void;

beforeEach(() => {
    vi.clearAllMocks();
    mutations = new LibraryMutations();
    controller = new AbortController();
    allowed = true;
    generation = 1;
    assertAccess = () => { if (!allowed || generation !== 1) throw new Error('Access revoked'); };
    parent = { id: 1, key: 'PARENTAA', libraryID: 1, deleted: false, getAttachments: vi.fn(() => []) };
    download = vi.fn().mockResolvedValue(result);
    save = vi.fn().mockResolvedValue({ key: 'PDFKEYAA' });
    remove = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('Zotero', {
        Beaver: { mutations, account: { getGeneration: () => generation } },
        Attachments: {
            LINK_MODE_LINKED_URL: 3,
            createTemporaryStorageDirectory: vi.fn().mockResolvedValue({ path: '/tmp/pdf-fetch-test' }),
            downloadFirstAvailableFile: download,
            FIND_AVAILABLE_FILE_TYPES: ['application/pdf'],
            getFileBaseNameFromItem: () => 'paper',
            createURLAttachmentFromTemporaryStorageDirectory: save,
        },
        Items: { getByLibraryAndKeyAsync: vi.fn().mockResolvedValue(parent), getAsync: vi.fn(), loadDataTypes: vi.fn(async () => undefined) },
        MIME: { getPrimaryExtension: () => 'pdf' },
        File: { rename: vi.fn().mockResolvedValue('paper.pdf') },
        getString: () => 'Full Text',
    });
    vi.stubGlobal('PathUtils', { join: (...parts: string[]) => parts.join('/') });
    vi.stubGlobal('IOUtils', { remove });
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const fetchPdf = () => fetchPdfAttachment(parent, [zoteroResolverSource([{ url: result.url }])], controller.signal, assertAccess);

it('allows unrelated mutations and disposal while a download is stalled', async () => {
    const pending = deferred<any>();
    download.mockReturnValue(pending.promise);
    const fetch = fetchPdf();
    await vi.waitFor(() => expect(download).toHaveBeenCalled());
    expect(mutations.getSnapshot()).toMatchObject({ active: null, pending: 0 });
    await expect(mutations.run(async () => 'edited')).resolves.toBe('edited');
    await mutations.dispose();
    pending.resolve(result);
    await expect(fetch).rejects.toMatchObject({ code: 'operation_cancelled' });
    expect(save).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
});

it.each(['timeout', 'cancel'])('abandons a stalled download on %s and cleans up its late result without saving', async reason => {
    vi.useFakeTimers();
    const pending = deferred<any>();
    download.mockReturnValue(pending.promise);
    const fetch = fetchPdf();
    const rejected = expect(fetch).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(0);
    if (reason === 'cancel') controller.abort();
    else await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(remove).not.toHaveBeenCalled();
    pending.resolve(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledWith('/tmp/pdf-fetch-test', { recursive: true, ignoreAbsent: true });
    expect(save).not.toHaveBeenCalled();
});

it.each(['scope', 'account', 'deleted', 'cancelled'])('rechecks %s after waiting for attachment admission', async reason => {
    const blocker = deferred<void>();
    const active = mutations.run(() => blocker.promise);
    const fetch = fetchPdf();
    const rejected = expect(fetch).rejects.toThrow();
    await vi.waitFor(() => expect(mutations.getSnapshot().pending).toBe(1));
    if (reason === 'scope') allowed = false;
    if (reason === 'account') generation++;
    if (reason === 'deleted') parent.deleted = true;
    if (reason === 'cancelled') controller.abort();
    blocker.resolve();
    await active;
    await rejected;
    expect(save).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
});

it.each(['application/pdf', 'application/epub+zip'])('uses a %s attached during download instead of saving a duplicate', async attachmentContentType => {
    const existing = { key: 'EXISTING', deleted: false, isAttachment: () => true, attachmentContentType };
    // As in Zotero: a parent the session has not opened throws until its children are loaded.
    let childrenLoaded = false;
    vi.mocked(Zotero.Items.loadDataTypes).mockImplementation(async (_items, types) => {
        childrenLoaded ||= !!types?.includes('childItems');
    });
    parent.getAttachments.mockImplementation(() => {
        if (!childrenLoaded) throw new Error('UnloadedDataException: childItems');
        return [2];
    });
    vi.mocked(Zotero.Items.getAsync).mockResolvedValue(existing as any);
    await expect(fetchPdf()).resolves.toEqual({ attachment: existing });
    expect(save).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
});

it('retains the queue and shutdown barrier until an admitted save settles', async () => {
    const pending = deferred<any>();
    save.mockReturnValue(pending.promise);
    const fetch = fetchPdf();
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ directory: '/tmp/pdf-fetch-test', parentItemID: 1, libraryID: 1, filename: 'paper.pdf', contentType: 'application/pdf' }));
    controller.abort();
    let disposed = false;
    const disposal = mutations.dispose().then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    pending.resolve({ key: 'SAVEDPDF' });
    await expect(fetch).resolves.toMatchObject({ attachment: { key: 'SAVEDPDF' } });
    await disposal;
    expect(remove).toHaveBeenCalled();
});

describe('Frontiers DOI redirects', () => {
    class TimeoutException extends Error {}
    const doi = 'https://doi.org/10.3389/fpsyg.2024.1330720';
    const page = 'https://www.frontiersin.org/articles/10.3389/fpsyg.2024.1330720/full';
    const canonical = page.replace('/articles/', '/journals/psychology/articles/');

    // A failed redirected GET can leave Zotero holding the preceding 302. It then
    // revisits the same page with noDelay set before moving to the next resolver.
    async function replay(url: string, error: Error, fallback = true, itemUrl?: string) {
        (Zotero as any).HTTP = { TimeoutException };
        const sent: string[] = [];
        const diagnostics = createPdfFetchDiagnostics();
        download.mockImplementation(async (_resolvers, _path, hooks) => {
            hooks.onAccessMethodStart('doi');
            await hooks.onBeforeRequest(doi, false);
            await hooks.onBeforeRequest(url, false);
            sent.push(url);
            hooks.onRequestError(error);
            for (let i = 0; i < 2; i++) {
                try {
                    await hooks.onBeforeRequest(url, true);
                    sent.push(url);
                    return result;
                } catch (e) {
                    expect(e).toBe(error);
                    hooks.onRequestError(e);
                }
            }
            if (itemUrl) {
                hooks.onAccessMethodStart('url');
                try {
                    await hooks.onBeforeRequest(itemUrl, false);
                    sent.push(itemUrl);
                    return result;
                } catch (e) {
                    expect(e).toBe(error);
                    hooks.onRequestError(e);
                }
            }
            hooks.onAccessMethodStart('oa');
            await hooks.onBeforeRequest(result.url);
            sent.push(result.url);
            return result;
        });
        const resolvers = [
            { pageURL: doi, accessMethod: 'doi' },
            ...(itemUrl ? [{ pageURL: itemUrl, accessMethod: 'url' }] : []),
            ...(fallback ? [{ url: result.url, accessMethod: 'oa' }] : []),
        ];
        await fetchPdfAttachment(parent, [zoteroResolverSource(resolvers)], controller.signal, assertAccess, diagnostics);
        return { sent, attempts: diagnostics.attempts() };
    }

    it.each([page, canonical])('leaves time for the next resolver after a timeout at %s', async url => {
        const { sent, attempts } = await replay(url, new TimeoutException());
        expect(sent).toEqual([url, result.url]);
        expect(attempts).toEqual([
            { accessMethod: 'doi', host: 'www.frontiersin.org', outcome: 'network_error' },
            { accessMethod: 'oa', host: 'example.org', outcome: 'ok' },
        ]);
    });

    it.each([
        [page, Object.assign(new Error(), { status: 503 })],
        [page, new Error('Request timed out')],
        [page.replace('/full', '/pdf'), new TimeoutException()],
        [page.replace('www.frontiersin.org', 'another.example'), new TimeoutException()],
    ] as const)('keeps retries outside the confirmed timeout case (%s)', async (url, error) => {
        expect((await replay(url, error)).sent).toEqual([url, url]);
    });

    it('keeps the only available route', async () => {
        expect((await replay(page, new TimeoutException(), false)).sent).toEqual([page, page]);
        expect((await replay(page, new TimeoutException(), false, page)).sent).toEqual([page, page]);
    });

    it('skips the identical item page only, leaving different URLs available', async () => {
        const same = await replay(page, new TimeoutException(), true, page);
        expect(same.sent).toEqual([page, result.url]);
        expect(same.attempts.map(a => a.accessMethod)).toEqual(['doi', 'oa']);
        expect((await replay(page, new TimeoutException(), true, canonical)).sent).toEqual([page, canonical]);
    });
});

describe('failure diagnostics', () => {
    const cloudflare403 = {
        message: 'HTTP 403',
        status: 403,
        xmlhttp: { getResponseHeader: (name: string) => (name === 'cf-mitigated' ? 'challenge' : null) },
    };

    /** Drives the hooks the way `downloadFirstAvailableFile` does for each resolver entry. */
    const driveEntries = (steps: Array<{ method: string; url: string; error?: unknown; wins?: boolean }>) =>
        async (_resolvers: unknown, _path: string, options: any) => {
            for (const step of steps) {
                options.onAccessMethodStart(step.method);
                try {
                    await options.onBeforeRequest(step.url);
                    if (step.error) throw step.error;
                    if (step.wins) return result;
                } catch (error) {
                    options.onRequestError(error);
                }
            }
            return false;
        };

    it('records a failed entry and the winning entry that follows it', async () => {
        const diagnostics = createPdfFetchDiagnostics();
        download.mockImplementation(driveEntries([
            { method: 'doi', url: 'https://doi.org/10.1/x', error: cloudflare403 },
            { method: 'openalex', url: 'https://oa.example/paper.pdf', wins: true },
        ]));
        await fetchPdfAttachment(parent, [zoteroResolverSource([{ url: result.url }])], controller.signal, assertAccess, diagnostics);
        expect(diagnostics.attempts()).toEqual([
            { accessMethod: 'doi', host: 'doi.org', outcome: 'bot_challenge', status: 403 },
            { accessMethod: 'openalex', host: 'oa.example', outcome: 'ok' },
        ]);
    });

    it('still sets the access method of the winning entry', async () => {
        download.mockImplementation(driveEntries([{ method: 'openalex', url: 'https://oa.example/p.pdf', wins: true }]));
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics()))
            .resolves.toMatchObject({ accessMethod: 'openalex' });
    });

    it('reports a skipped CAPTCHA URL as an attempt', async () => {
        const diagnostics = createPdfFetchDiagnostics();
        (Zotero as any).BrowserRequest = { getEntryForURL: (url: string) => (url.includes('captcha.example') ? { captchaLocator: '#c' } : null) };
        download.mockImplementation(driveEntries([{ method: 'url', url: 'https://captcha.example/a' }]));
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics))
            .resolves.toEqual({ attachment: null });
        expect(diagnostics.attempts()).toEqual([{ accessMethod: 'url', host: 'captcha.example', outcome: 'captcha_skipped' }]);
        expect(diagnostics.failureReason({ resolverCount: 1, threw: false })).toBe('captcha_skipped');
    });

    describe('a host that challenged a download', () => {
        /** The recovery service, with a clock the test sets. */
        const recovery = () => {
            let now = 0;
            const service = new InstancePdfRecovery({
                generation: () => 1,
                checkUrl: async () => null,
                openCheck: () => { throw new Error('no window in this test'); },
                fetch: async () => ({ status: 'failed', challenged: false }),
                publish: () => {},
                now: () => now,
                delay: async () => {},
            });
            (Zotero as any).Beaver.pdfRecovery = service;
            return { service, setNow: (value: number) => { now = value; } };
        };
        const challenge = { ...cloudflare403, xmlhttp: { ...cloudflare403.xmlhttp, responseURL: 'https://publisher.example/article/1' } };

        it("is skipped by the next download's requests to it, and asked again after a while", async () => {
            const { setNow } = recovery();
            download.mockImplementation(driveEntries([
                { method: 'url', url: 'https://publisher.example/article/1', error: challenge },
            ]));
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics());

            const sent: string[] = [];
            const steps = [
                { method: 'url', url: 'https://publisher.example/article/2' },
                { method: 'oa', url: 'https://repository.example/2.pdf', wins: true },
            ];
            download.mockImplementation(async (resolvers: unknown, path: string, options: any) => driveEntries(steps)(resolvers, path, {
                ...options,
                onBeforeRequest: async (url: string) => { await options.onBeforeRequest(url); sent.push(url); },
            }));
            const diagnostics = createPdfFetchDiagnostics();
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics);
            expect(sent).toEqual(['https://repository.example/2.pdf']);
            expect(diagnostics.attempts()).toEqual([
                { accessMethod: 'url', host: 'publisher.example', outcome: 'captcha_skipped' },
                { accessMethod: 'oa', host: 'repository.example', outcome: 'ok' },
            ]);
            expect(diagnostics.challengedHosts()).toEqual(new Set(['publisher.example']));

            sent.length = 0;
            setNow(CHALLENGE_COOLDOWN_MS + 1);
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics());
            expect(sent).toEqual(['https://publisher.example/article/2', 'https://repository.example/2.pdf']);
        });

        it('does not hold back a download the user asked for', async () => {
            recovery();
            download.mockImplementation(driveEntries([
                { method: 'url', url: 'https://publisher.example/article/1', error: challenge },
            ]));
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics());

            const sent: string[] = [];
            download.mockImplementation(async (resolvers: unknown, path: string, options: any) => driveEntries([
                { method: 'doi', url: 'https://publisher.example/article/2', wins: true },
            ])(resolvers, path, {
                ...options,
                onBeforeRequest: async (url: string) => { await options.onBeforeRequest(url); sent.push(url); },
            }));
            await fetchPdfAttachment(parent, [zoteroResolverSource([], { userAsked: true })], controller.signal, assertAccess, createPdfFetchDiagnostics());
            expect(sent).toEqual(['https://publisher.example/article/2']);
            expect(download.mock.calls.at(-1)?.[2]).toMatchObject({ shouldDisplayCaptcha: false });
        });

        it('is told by the host the challenge came from, or else the URL that was asked for', async () => {
            const { service } = recovery();
            download.mockImplementation(driveEntries([
                // Zotero's own word for a challenge its hidden browser met: no response.
                { method: 'doi', url: 'https://checks.example/x', error: new Error('BrowserRequest: challenge page') },
                { method: 'url', url: 'https://doi.org/10.1/x', error: challenge },
            ]));
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics());
            expect(service.recentlyChallenged('https://checks.example/y')).toBe(true);
            expect(service.recentlyChallenged('https://publisher.example/z')).toBe(true);
            expect(service.recentlyChallenged('https://doi.org/10.1/y')).toBe(false);
        });

        it('is not marked by a refusal that is not a check', async () => {
            const { service } = recovery();
            download.mockImplementation(driveEntries([
                { method: 'url', url: 'https://publisher.example/a', error: { message: 'HTTP 403', status: 403, xmlhttp: { getResponseHeader: () => null } } },
                { method: 'url', url: 'https://other.example/a', error: { message: 'HTTP 429', status: 429, xmlhttp: { getResponseHeader: () => null } } },
            ]));
            await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, createPdfFetchDiagnostics());
            expect(service.recentlyChallenged('https://publisher.example/a')).toBe(false);
            expect(service.recentlyChallenged('https://other.example/a')).toBe(false);
        });
    });

    it('reports no_pdf_found when a page yields no file and Zotero moves on silently', async () => {
        const diagnostics = createPdfFetchDiagnostics();
        download.mockImplementation(driveEntries([{ method: 'url', url: 'https://publisher.example/article' }]));
        await fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics);
        expect(diagnostics.failureReason({ resolverCount: 1, threw: false })).toBe('no_pdf_found');
    });

    it('reports timeout when the budget elapses mid-download and keeps the attempt in flight', async () => {
        vi.useFakeTimers();
        const diagnostics = createPdfFetchDiagnostics();
        const pending = deferred<any>();
        download.mockImplementation(async (_resolvers: unknown, _path: string, options: any) => {
            options.onAccessMethodStart('doi');
            await options.onBeforeRequest('https://doi.org/10.1/x');
            return pending.promise;
        });
        const fetch = fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics);
        const rejected = expect(fetch).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(60_000);
        await rejected;
        expect(diagnostics.failureReason({ resolverCount: 1, threw: true })).toBe('timeout');
        expect(diagnostics.attempts()).toEqual([{ accessMethod: 'doi', host: 'doi.org', outcome: 'cancelled' }]);
        pending.resolve(result);
        await vi.advanceTimersByTimeAsync(0);
    });

    it('does not report timeout when the task is aborted', async () => {
        vi.useFakeTimers();
        const diagnostics = createPdfFetchDiagnostics();
        download.mockReturnValue(deferred<any>().promise);
        const fetch = fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics);
        const rejected = expect(fetch).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        await rejected;
        expect(diagnostics.failureReason({ resolverCount: 1, threw: true })).toBe('error');
    });

    it('reports unsupported_type when the downloaded file cannot be attached', async () => {
        const diagnostics = createPdfFetchDiagnostics();
        download.mockImplementation(async (_resolvers: unknown, _path: string, options: any) => {
            options.onAccessMethodStart('url');
            await options.onBeforeRequest('https://a.example/file.zip');
            return { ...result, mimeType: 'application/zip' };
        });
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics)).rejects.toThrow('unsupported type');
        expect(diagnostics.failureReason({ resolverCount: 1, threw: true })).toBe('unsupported_type');
        expect(diagnostics.attempts()).toEqual([{ accessMethod: 'url', host: 'a.example', outcome: 'not_pdf' }]);
    });

    it('reports error when saving fails after a successful download', async () => {
        const diagnostics = createPdfFetchDiagnostics();
        download.mockImplementation(driveEntries([
            { method: 'doi', url: 'https://doi.org/x', error: { message: 'HTTP 404', status: 404 } },
            { method: 'oa', url: 'https://oa.example/p.pdf', wins: true },
        ]));
        save.mockRejectedValue(new Error('disk full'));
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess, diagnostics)).rejects.toThrow('disk full');
        expect(diagnostics.failureReason({ resolverCount: 2, threw: true })).toBe('error');
    });

    it('works without a tracker', async () => {
        download.mockImplementation(driveEntries([{ method: 'oa', url: 'https://oa.example/p.pdf', wins: true }]));
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([])], controller.signal, assertAccess)).resolves.toMatchObject({ accessMethod: 'oa' });
    });
});

describe('ordered sources', () => {
    const serverFile = (overrides: Record<string, unknown> = {}) => ({
        directory: '/tmp/server-pdf',
        path: '/tmp/server-pdf/file.pdf',
        url: 'https://repo.example/paper',
        mimeType: 'application/pdf',
        props: { articleVersion: 'acceptedVersion' },
        accessMethod: 'openalex_content',
        ...overrides,
    });

    it('does not ask a later source once an earlier one found a file', async () => {
        const fallback = vi.fn();
        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([{ url: result.url }]), fallback], controller.signal, assertAccess))
            .resolves.toMatchObject({ attachment: { key: 'PDFKEYAA' } });
        expect(fallback).not.toHaveBeenCalled();
    });

    it('attaches the next source file when the cascade finds none, with its own url and access method', async () => {
        download.mockResolvedValue(false);
        const fallback = vi.fn().mockResolvedValue(serverFile());

        await expect(fetchPdfAttachment(parent, [zoteroResolverSource([{ url: result.url }]), fallback], controller.signal, assertAccess))
            .resolves.toEqual({ attachment: { key: 'PDFKEYAA' }, accessMethod: 'openalex_content' });

        expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ item: parent, signal: controller.signal }));
        expect(save).toHaveBeenCalledWith(expect.objectContaining({
            directory: '/tmp/server-pdf',
            url: 'https://repo.example/paper',
            contentType: 'application/pdf',
        }));
    });

    it('still asks the next source when the cascade runs out of budget', async () => {
        vi.useFakeTimers();
        download.mockReturnValue(deferred<any>().promise);
        const fallback = vi.fn().mockResolvedValue(serverFile());

        const fetch = fetchPdfAttachment(parent, [zoteroResolverSource([]), fallback], controller.signal, assertAccess);
        await vi.advanceTimersByTimeAsync(60_000);

        await expect(fetch).resolves.toMatchObject({ accessMethod: 'openalex_content' });
    });

    it('rethrows the first failure when no source found a file', async () => {
        const first = vi.fn().mockRejectedValue(new Error('unsupported type'));
        const second = vi.fn().mockResolvedValue(null);

        await expect(fetchPdfAttachment(parent, [first, second], controller.signal, assertAccess)).rejects.toThrow('unsupported type');
        expect(second).toHaveBeenCalled();
    });

    it('returns no attachment when every source comes back empty', async () => {
        const sources = [vi.fn().mockResolvedValue(null), vi.fn().mockResolvedValue(null)];
        await expect(fetchPdfAttachment(parent, sources, controller.signal, assertAccess)).resolves.toEqual({ attachment: null });
    });

    it('stops at a cancelled task instead of asking the next source', async () => {
        const first = vi.fn().mockImplementation(async () => {
            controller.abort();
            throw new Error('PDF fetch cancelled or timed out');
        });
        const second = vi.fn();

        await expect(fetchPdfAttachment(parent, [first, second], controller.signal, assertAccess)).rejects.toThrow('cancelled');
        expect(second).not.toHaveBeenCalled();
    });

    it('stops when access was revoked while a source failed', async () => {
        const first = vi.fn().mockImplementation(async () => {
            allowed = false;
            throw new Error('download failed');
        });
        const second = vi.fn();

        await expect(fetchPdfAttachment(parent, [first, second], controller.signal, assertAccess)).rejects.toThrow('Access revoked');
        expect(second).not.toHaveBeenCalled();
    });
});
