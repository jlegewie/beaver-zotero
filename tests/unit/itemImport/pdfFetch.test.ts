import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    scheduleBackgroundTask: vi.fn(),
    reportPdfFetch: vi.fn(async () => ({ outcome: 'recorded' })),
    buildPdfResolvers: vi.fn(),
    fetchPdfAttachment: vi.fn(),
    zoteroResolverSource: vi.fn((resolvers: unknown[]) => ({ resolvers })),
    downloadServerPdf: vi.fn(),
    downloadPdfLink: vi.fn(),
    siteBrowserSource: vi.fn(),
    storeFile: vi.fn(async () => ({ path: '/tmp/library.pdf' })),
}));

vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({ agentActionsService: { reportPdfFetch: mocks.reportPdfFetch } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/backgroundTasks', () => ({
    generateTaskId: (...parts: unknown[]) => parts.join(':'),
    scheduleBackgroundTask: mocks.scheduleBackgroundTask,
}));
vi.mock('../../../src/utils/pdfResolvers', () => ({ buildPdfResolvers: mocks.buildPdfResolvers }));
vi.mock('../../../src/services/pdfAttachmentFetch', () => ({
    fetchPdfAttachment: mocks.fetchPdfAttachment,
    zoteroResolverSource: mocks.zoteroResolverSource,
}));
vi.mock('../../../src/services/serverPdfSource', () => ({ downloadServerPdf: mocks.downloadServerPdf }));
vi.mock('../../../src/services/pdfRecovery/siteBrowserSource', () => ({ siteBrowserSource: mocks.siteBrowserSource, storeFile: mocks.storeFile }));
vi.mock('../../../src/services/itemImport/pdfLinkImport', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/services/itemImport/pdfLinkImport')>()),
    downloadPdfLink: mocks.downloadPdfLink,
}));

import { schedulePdfFetchTask } from '../../../src/services/itemImport/pdfFetch';
import { attachmentResolvedReport } from '../../../src/services/attachmentResolved';

const documentFile = (key: string, attachmentContentType = 'application/pdf') => ({
    key, isAttachment: () => true, attachmentContentType,
});
let item: any;
let onAttachmentResolved: ReturnType<typeof vi.fn>;

/** Run the scheduled task and return the `attachment_resolved` payload. */
async function runTask(options: Record<string, unknown> = {}): Promise<any> {
    schedulePdfFetchTask(1, 'ITEM0001', { threadId: 't1', onAttachmentResolved, ...options } as any);
    await mocks.scheduleBackgroundTask.mock.calls[0][2](new AbortController().signal);
    return onAttachmentResolved.mock.calls[0][0];
}

beforeEach(() => {
    vi.clearAllMocks();
    onAttachmentResolved = vi.fn();
    item = { key: 'ITEM0001', getAttachments: vi.fn(async () => []), getField: vi.fn(() => '') };
    vi.stubGlobal('Zotero', {
        Beaver: { account: { userId: 'test', getGeneration: () => 1 }, libraryScopeInitialized: true, searchableLibraryIds: [1] },
        Users: { getCurrentUserID: () => 1, getLocalUserKey: () => 'local' },
        Attachments: { LINK_MODE_LINKED_URL: 3 },
        Libraries: { userLibraryID: 1, get: () => ({ editable: true, filesEditable: true }) },
        Items: { getIDFromLibraryAndKey: () => 1, get: () => ({ isRegularItem: () => true }), getByLibraryAndKeyAsync: vi.fn(async () => item), getAsync: vi.fn() },
    });
    mocks.buildPdfResolvers.mockReturnValue([{ url: 'https://a.example/x.pdf' }]);
});

describe('schedulePdfFetchTask failure telemetry', () => {
    it('tries the user download first and the server copy only after it', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });

        await runTask();

        const sources = mocks.fetchPdfAttachment.mock.calls[0][1];
        expect(sources).toHaveLength(3);
        expect(sources[0]).toEqual({ resolvers: [{ url: 'https://a.example/x.pdf' }] });
        expect(sources[1]).toEqual(expect.any(Function));
        expect(sources[2]).toBe(mocks.downloadServerPdf);
    });

    it('does not ask the server for a copy of a paywalled work', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });

        await runTask({ oaStatus: 'closed' });

        expect(mocks.fetchPdfAttachment.mock.calls[0][1]).not.toContain(mocks.downloadServerPdf);
    });

    describe('a recovery site that turned Zotero away', () => {
        const ready = { signal: new AbortController().signal, assertAccess: () => {} };

        /** The site-download source of a task, run after Zotero's cascade was challenged at `host`. */
        async function siteSource(host: string | string[], open: boolean, oaStatus: string | null = 'gold', pdfCandidates?: unknown[]) {
            mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
            (globalThis as any).Zotero.Beaver.pdfRecovery = { siteOpen: vi.fn(() => open), noteBlocked: vi.fn() };
            await runTask({ oaStatus, pdfCandidates });
            const source = mocks.fetchPdfAttachment.mock.calls[0][1][1];
            const diagnostics = { challengedHosts: () => new Set(Array.isArray(host) ? host : [host]) };
            const download = vi.fn(async () => ({ path: '/tmp/file.pdf' }));
            mocks.siteBrowserSource.mockReturnValue(download);
            const result = await source({ ...ready, item: { ...item, loadDataType: vi.fn() }, diagnostics });
            return { result, download };
        }

        it("gets the PDF through Beaver's site download while a check has the site open", async () => {
            const { result, download } = await siteSource('academic.oup.com', true);
            expect(result).toEqual({ path: '/tmp/file.pdf' });
            expect(download).toHaveBeenCalled();
            expect(mocks.siteBrowserSource).toHaveBeenCalledWith(expect.objectContaining({ host: 'academic.oup.com' }), {});
        });

        it("tries the publisher's site before a repository's copy, from the copy's own page", async () => {
            const candidates = [
                { page_url: 'https://doi.org/10.1016/s2542-5196(25)00025-7', version: 'publishedVersion' },
                { page_url: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' },
            ];
            const first = vi.fn(async () => null);
            const second = vi.fn(async () => ({ path: '/tmp/ssrn.pdf' }));
            mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
            (globalThis as any).Zotero.Beaver.pdfRecovery = { siteOpen: vi.fn(() => true), noteBlocked: vi.fn() };
            await runTask({ oaStatus: 'gold', pdfCandidates: candidates });
            const source = mocks.fetchPdfAttachment.mock.calls[0][1][1];
            mocks.siteBrowserSource.mockReturnValueOnce(first).mockReturnValueOnce(second);
            // SSRN challenged first, in the attempt order.
            const diagnostics = { challengedHosts: () => new Set(['papers.ssrn.com', 'www.thelancet.com']) };
            const result = await source({ ...ready, item: { ...item, loadDataType: vi.fn() }, diagnostics });

            expect(result).toEqual({ path: '/tmp/ssrn.pdf' });
            expect(mocks.siteBrowserSource.mock.calls).toEqual([
                [expect.objectContaining({ host: 'www.thelancet.com' }), {}],
                [expect.objectContaining({ host: 'papers.ssrn.com' }), { pageUrl: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' }],
            ]);
        });

        it.each(['closed', 'green'])('spends no turn at the site on a %s work there', async (oaStatus) => {
            const { result } = await siteSource('academic.oup.com', true, oaStatus);
            expect(result).toBeNull();
            expect(mocks.siteBrowserSource).not.toHaveBeenCalled();
        });

        it.each([
            ['a work whose status is unknown', 'academic.oup.com', null],
            ['a green work on a repository site', 'papers.ssrn.com', 'green'],
        ])('tries %s', async (_case, host, oaStatus) => {
            expect((await siteSource(host as string, true, oaStatus)).download).toHaveBeenCalled();
        });

        it('leaves a closed site to the recovery card', async () => {
            const { result } = await siteSource('academic.oup.com', false);
            expect(result).toBeNull();
            expect(mocks.siteBrowserSource).not.toHaveBeenCalled();
        });

        it("leaves a site Zotero downloads from itself to Zotero's cascade", async () => {
            const { result } = await siteSource('www.sciencedirect.com', true);
            expect(result).toBeNull();
            expect(mocks.siteBrowserSource).not.toHaveBeenCalled();
        });
    });

    it.each(['gold', null])('keeps the server copy as the fallback for status %s', async (oaStatus) => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });

        await runTask({ oaStatus });

        expect(mocks.fetchPdfAttachment.mock.calls[0][1].at(-1)).toBe(mocks.downloadServerPdf);
    });

    describe('an import from a PDF link', () => {
        const link = 'https://reports.example.org/report.pdf';
        const ready = { signal: new AbortController().signal, assertAccess: () => {} };

        async function guardedSources(candidates: unknown[]) {
            mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
            schedulePdfFetchTask(1, 'ITEM0001', { threadId: 't1', onAttachmentResolved, pdfCandidates: candidates, guardedOnly: true } as any);
            await mocks.scheduleBackgroundTask.mock.calls[0][2](new AbortController().signal);
            return mocks.fetchPdfAttachment.mock.calls[0][1];
        }

        it('attaches the PDF downloaded while resolving it, without a second download', async () => {
            const download = { directory: '/tmp/d', path: '/tmp/d/file.pdf', url: link, mimeType: 'application/pdf' };
            const take = vi.fn((url: string) => (url === link ? download : null));
            (Zotero as any).Beaver.itemImport = { resolvedPdfs: { take } };

            const [guarded, server] = await guardedSources([{ url: link, access_method: 'translator' }]);

            expect(server).toBe(mocks.downloadServerPdf);
            expect(await guarded(ready)).toBe(download);
            expect(mocks.downloadPdfLink).not.toHaveBeenCalled();
        });

        it('downloads it again only through the guarded downloader, never Zotero\'s resolvers, and records the attempt', async () => {
            (Zotero as any).Beaver.itemImport = { resolvedPdfs: { take: vi.fn(() => null) } };
            mocks.downloadPdfLink.mockResolvedValue({ ok: false, code: 'not_found', message: 'The file does not exist (HTTP 404).', status: 404 });

            const sources = await guardedSources([{ url: link, access_method: 'web' }]);

            expect(mocks.buildPdfResolvers).not.toHaveBeenCalled();
            expect(mocks.zoteroResolverSource).not.toHaveBeenCalled();
            expect(sources).toHaveLength(2);
            const recordSourceAttempt = vi.fn();
            expect(await sources[0]({ ...ready, diagnostics: { recordSourceAttempt } })).toBeNull();
            expect(mocks.downloadPdfLink).toHaveBeenCalledWith(link, expect.any(Number));
            expect(recordSourceAttempt).toHaveBeenCalledWith('web', 'reports.example.org', expect.objectContaining({ status: 404 }));
        });
    });

    it('reports no_sources when no resolvers can be built', async () => {
        mocks.buildPdfResolvers.mockReturnValue([]);
        expect(await runTask()).toMatchObject({ attachmentStatus: 'failed', failureReason: 'no_sources' });
    });

    it('reports error, not no_sources, when the item cannot be loaded', async () => {
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockResolvedValue(false as any);
        const payload = await runTask();
        expect(payload).toMatchObject({ attachmentStatus: 'failed', failureReason: 'error' });
        expect(payload.attempts).toBeUndefined();
    });

    it('keeps the recovery reason alongside the resolver status', async () => {
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://doi.org/10.1/x');
            diagnostics.onRequestError({ message: 'HTTP 429', status: 429 });
            return { attachment: null };
        });
        expect(await runTask()).toMatchObject({
            attachmentStatus: 'failed',
            failureReason: 'rate_limited',
            pdfDiagnostics: { attempts: [{ access_method: 'doi', host: 'doi.org', outcome: 'rate_limited', status: 429 }] },
        });
    });

    it("tells the PDF recovery service which site's check stopped a failed download", async () => {
        const noteBlocked = vi.fn();
        (globalThis as any).Zotero.Beaver.pdfRecovery = { noteBlocked };
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://www.sciencedirect.com/science/article/pii/S1');
            diagnostics.onRequestError(Object.assign(new Error('skip'), { name: 'ChallengeUrlSkipped' }));
            return { attachment: null };
        });
        const payload = await runTask();
        expect(noteBlocked).toHaveBeenCalledWith(1, 'ITEM0001', 'www.sciencedirect.com');
        expect(payload.blockedHost).toBe('www.sciencedirect.com');
    });

    it("names the publisher whose check stopped a download, or for a green work the repository's", async () => {
        const noteBlocked = vi.fn();
        (globalThis as any).Zotero.Beaver.pdfRecovery = { noteBlocked };
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            // The repository's copy is one of the import's own candidates, which go before the DOI.
            for (const url of ['https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1', 'https://www.thelancet.com/journals/x']) {
                diagnostics.onAccessMethodStart('doi');
                diagnostics.onBeforeRequest(url);
                diagnostics.onRequestError(Object.assign(new Error('skip'), { name: 'ChallengeUrlSkipped' }));
            }
            return { attachment: null };
        });
        expect((await runTask({ oaStatus: 'green' })).blockedHost).toBe('papers.ssrn.com');
        expect(noteBlocked).toHaveBeenCalledWith(1, 'ITEM0001', 'papers.ssrn.com');
        // A gold work: the publisher's site, though SSRN's check came first.
        schedulePdfFetchTask(1, 'ITEM0001', { threadId: 't1', onAttachmentResolved, oaStatus: 'gold' } as any);
        await mocks.scheduleBackgroundTask.mock.calls[1][2](new AbortController().signal);
        expect(onAttachmentResolved.mock.calls[1][0].blockedHost).toBe('www.thelancet.com');
    });

    it('tells the recovery service nothing when the check was on another site', async () => {
        const noteBlocked = vi.fn();
        (globalThis as any).Zotero.Beaver.pdfRecovery = { noteBlocked };
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://www.jstor.org/x');
            diagnostics.onRequestError(Object.assign(new Error('skip'), { name: 'ChallengeUrlSkipped' }));
            return { attachment: null };
        });
        await runTask();
        expect(noteBlocked).not.toHaveBeenCalled();
    });

    it("names a site by its main host when a journal subdomain's check stopped the download", async () => {
        const noteBlocked = vi.fn();
        (globalThis as any).Zotero.Beaver.pdfRecovery = { noteBlocked };
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://agupubs.onlinelibrary.wiley.com/doi/10.1029/x');
            diagnostics.onRequestError({ message: 'HTTP 403', status: 403, xmlhttp: { getResponseHeader: (name: string) => (name === 'cf-mitigated' ? 'challenge' : '') } });
            return { attachment: null };
        });
        const payload = await runTask();
        expect(noteBlocked).toHaveBeenCalledWith(1, 'ITEM0001', 'onlinelibrary.wiley.com');
        expect(payload.blockedHost).toBe('onlinelibrary.wiley.com');
    });

    it('reports no_attempts when Zotero tried nothing', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
        expect(await runTask()).toMatchObject({ failureReason: 'no_attempts' });
    });

    it('reports a refused source even when a fallback succeeds on Import without an action', async () => {
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://doi.org/10.1/x');
            diagnostics.onRequestError({ message: 'private error', status: 403 });
            diagnostics.recordSourceAttempt('private resolver', 'campus.academic.oup.com', { status: 503 });
            diagnostics.recordSourceAttempt('openalex_content', 'content.openalex.org');
            return { attachment: documentFile('PDFKEYAA'), accessMethod: 'openalex_content' };
        });
        const payload = await runTask();
        expect(payload).toMatchObject({
            attachmentStatus: 'available',
            attachmentKey: '1-PDFKEYAA',
        });
        expect(payload.failureReason).toBeUndefined();
        expect(attachmentResolvedReport(payload).pdf_diagnostics).toEqual({
            attempts: [
                { access_method: 'doi', host: 'doi.org', status: 403, outcome: 'forbidden' },
                { access_method: 'unknown', status: 503, outcome: 'server_error' },
                { access_method: 'openalex_content', host: 'content.openalex.org', outcome: 'ok' },
            ],
            access_method: 'openalex_content', elapsed_ms: expect.any(Number),
        });
        expect(mocks.reportPdfFetch).not.toHaveBeenCalled();
    });

    it('reports an existing PDF as available without a reason or attempts', async () => {
        item.getAttachments.mockResolvedValue([5]);
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue(documentFile('EXISTING') as any);
        const payload = await runTask();
        expect(payload).toMatchObject({ attachmentStatus: 'available', attachmentKey: '1-EXISTING' });
        expect(payload.failureReason).toBeUndefined();
        expect(payload.attempts).toBeUndefined();
        expect(payload.pdfDiagnostics).toBeUndefined();
        expect(mocks.fetchPdfAttachment).not.toHaveBeenCalled();
    });

    it('reports error when the fetch throws after a file was downloaded', async () => {
        mocks.fetchPdfAttachment.mockImplementation(async (_i, _r, _s, _a, diagnostics) => {
            diagnostics.onAccessMethodStart('doi');
            diagnostics.onBeforeRequest('https://doi.org/10.1/x');
            diagnostics.markSucceeded();
            throw new Error('disk full');
        });
        expect(await runTask()).toMatchObject({ failureReason: 'error' });
    });
});

describe("schedulePdfFetchTask: the user's library", () => {
    const DOI = '10.1000/paywalled';

    /** The library source of a task, its library fake, and a run of the source. */
    async function librarySourceOf(result: unknown, options: Record<string, unknown> = {}) {
        const fetch = vi.fn(async () => result);
        (globalThis as any).Zotero.Beaver.pdfRecovery = { library: { connected: () => true, fetch } };
        (globalThis as any).Zotero.Utilities = { cleanDOI: (doi: string) => doi || null };
        item.libraryID = 1;
        item.getField = vi.fn((field: string) => (field === 'DOI' ? DOI : ''));
        item.loadDataType = vi.fn();
        let source: any;
        const diagnostics = { recordSourceAttempt: vi.fn() };
        mocks.fetchPdfAttachment.mockImplementation(async (_item: unknown, sources: any[]) => {
            source = sources[sources.length - 1];
            const file = await source({ item, signal: new AbortController().signal, diagnostics, assertAccess: () => {} });
            return { attachment: null, file, diagnostics };
        });
        const payload = await runTask({ libraryAccess: true, runId: 'run-1', ...options });
        return { fetch, payload, diagnostics, sources: mocks.fetchPdfAttachment.mock.calls[0][1] as unknown[] };
    }

    it('is the last source, and asks unattended for the run', async () => {
        const { fetch, sources } = await librarySourceOf({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/a.pdf', host: 'www.publisher.com' });
        expect(sources).toHaveLength(4);
        expect(fetch).toHaveBeenCalledWith({ libraryId: 1, itemKey: 'ITEM0001' }, expect.objectContaining({ doi: DOI, runId: 'run-1' }));
        // Saved under the DOI link: the file's own URL may name the library, and Zotero syncs it.
        expect(mocks.storeFile).toHaveBeenCalledWith(expect.any(Uint8Array), `https://doi.org/${DOI}`, undefined, 'library');
    });

    it("reports the library's failure as the task's failure reason", async () => {
        const { payload } = await librarySourceOf({ status: 'failed', reason: 'needs_sign_in', host: null });
        expect(payload).toMatchObject({ attachmentStatus: 'failed', failureReason: 'needs_sign_in' });
    });

    it("records the library's own reason with its attempt", async () => {
        const { diagnostics } = await librarySourceOf({ status: 'failed', reason: 'no_pdf', host: 'www.publisher.com', detail: 'pdf_link_refused' });
        expect(diagnostics.recordSourceAttempt).toHaveBeenCalledWith('library', 'www.publisher.com', expect.anything(), 'pdf_link_refused');
    });

    it('is not a source without the option or for a PDF-link import', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
        await runTask();
        expect(mocks.fetchPdfAttachment.mock.calls[0][1]).toHaveLength(3);
        vi.clearAllMocks();
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
        await runTask({ libraryAccess: true, guardedOnly: true, pdfCandidates: [{ url: 'https://a.example/x.pdf' }] });
        // The guarded download and the server copy, nothing after.
        expect(mocks.fetchPdfAttachment.mock.calls[0][1]).toHaveLength(2);
        expect(mocks.fetchPdfAttachment.mock.calls[0][1][1]).toBe(mocks.downloadServerPdf);
    });

    it('skips an item without a DOI', async () => {
        const fetch = vi.fn();
        (globalThis as any).Zotero.Beaver.pdfRecovery = { library: { connected: () => true, fetch } };
        (globalThis as any).Zotero.Utilities = { cleanDOI: () => null };
        item.loadDataType = vi.fn();
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
        await runTask({ libraryAccess: true });
        const sources = mocks.fetchPdfAttachment.mock.calls[0][1];
        expect(await sources[sources.length - 1]({ item, signal: new AbortController().signal })).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('completed automatic PDF retrievals', () => {
    it.each(['trash', 'profile'])('withholds diagnostics after a mid-fetch change to the %s', async change => {
        mocks.fetchPdfAttachment.mockImplementation(async (_item, _sources, _signal, _check, diagnostics) => {
            diagnostics.recordSourceAttempt('doi', 'doi.org', { status: 403 });
            if (change === 'trash') Zotero.Items.get = () => ({ deleted: true, isRegularItem: () => true });
            else Zotero.Users.getCurrentUserID = () => 2;
            return { attachment: null };
        });
        const event = await runTask({ actionId: 'a' });
        expect(event.attachmentStatus).toBe('failed');
        expect(event.pdfDiagnostics).toBeUndefined();
        expect(mocks.reportPdfFetch).not.toHaveBeenCalled();
    });

    it('reports a late library success without sending the institution to the tool', async () => {
        let name = 'Example University';
        item.libraryID = 1;
        item.loadDataType = vi.fn();
        item.getField = () => '10.1234/example';
        Zotero.Utilities = { cleanDOI: (doi: string) => doi } as any;
        Zotero.Beaver.pdfRecovery = { library: {
            connected: () => true, kind: () => 'saml', name: () => name,
            fetch: async (_ref: unknown, options: any) => {
                options.onRequest();
                name = 'New University';
                return { status: 'pdf', bytes: new Uint8Array(1), host: 'publisher.org', url: 'https://login.private.edu/' };
            },
        } } as any;
        mocks.fetchPdfAttachment.mockImplementation(async (_item, sources, signal, assertAccess, diagnostics) => {
            diagnostics.recordSourceAttempt('doi', 'doi.org', { status: 404 });
            await sources.at(-1)({ item, signal, assertAccess, diagnostics });
            return { attachment: documentFile('BBBBBBBB'), accessMethod: 'library' };
        });
        const oldEvent = await runTask({ actionId: 'a', libraryAccess: true });
        expect(mocks.reportPdfFetch).toHaveBeenCalledTimes(1);
        const [report] = mocks.reportPdfFetch.mock.calls[0];
        expect(report).toMatchObject({
            trigger: 'automatic', action_id: 'a', attachment_key: 'BBBBBBBB', status: 'saved', access_method: 'library',
            library_outcome: 'ok', library_method: 'saml', library_name: 'Example University',
        });
        expect(JSON.stringify(report)).not.toMatch(/private|https:|bytes|New University/);
        expect(oldEvent.pdfDiagnostics).toEqual({
            attempts: [
                { access_method: 'doi', host: 'doi.org', outcome: 'not_found', status: 404 },
                { access_method: 'library', outcome: 'ok' },
            ],
            elapsed_ms: expect.any(Number), access_method: 'library',
        });
        expect(JSON.stringify(oldEvent)).not.toMatch(/University|saml|private|publisher.org/);
        expect(JSON.stringify(report)).not.toMatch(/attempts|elapsed_ms|diagnostics/);
    });

    it('reports an automatic EPUB as saved with the same child key as the attachment event', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: documentFile('EPUB2222', 'application/epub+zip'), accessMethod: 'doi' });
        const event = await runTask({ actionId: 'a' });
        expect(event).toMatchObject({ attachmentStatus: 'available', attachmentKey: '1-EPUB2222' });
        expect(mocks.reportPdfFetch.mock.calls[0][0]).toMatchObject({
            trigger: 'automatic', status: 'saved', attachment_key: 'EPUB2222', access_method: 'doi',
        });
    });

    it('records a save failure separately from receiving bytes', async () => {
        mocks.fetchPdfAttachment.mockImplementation(async (_item, _sources, _signal, _access, diagnostics) => {
            diagnostics.recordSourceAttempt('web', 'publisher.org');
            throw new Error('private');
        });
        await runTask({ actionId: 'a' });
        expect(mocks.reportPdfFetch.mock.calls[0][0]).toMatchObject({
            status: 'failed', failure_reason: 'not_saved',
        });
    });

    it('never credits a PDF that arrived independently', async () => {
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: { key: 'BBBBBBBB' } });
        const event = await runTask({ actionId: 'a' });
        expect(event.attachmentStatus).toBe('available');
        expect(mocks.reportPdfFetch.mock.calls[0][0]).toMatchObject({ status: 'failed', failure_reason: 'attachment_present' });
    });

    it('prefers an existing PDF when an EPUB sorts first without crediting either to the fetch', async () => {
        item.getAttachments.mockResolvedValueOnce([5, 6]);
        vi.mocked(Zotero.Items.getAsync)
            .mockResolvedValueOnce(documentFile('EPUB2222', 'application/epub+zip') as any)
            .mockResolvedValueOnce(documentFile('ABCD2222') as any);
        const event = await runTask({ actionId: 'a' });
        expect(event).toMatchObject({ attachmentStatus: 'available', attachmentKey: '1-ABCD2222' });
        expect(mocks.fetchPdfAttachment).not.toHaveBeenCalled();
        expect(mocks.reportPdfFetch).not.toHaveBeenCalled();
    });

    it('omits an EPUB present before the fetch and an import with no action', async () => {
        item.getAttachments.mockResolvedValueOnce([5]);
        vi.mocked(Zotero.Items.getAsync).mockResolvedValueOnce(documentFile('BBBBBBBB', 'application/epub+zip') as any);
        await runTask({ actionId: 'a' });
        expect(mocks.fetchPdfAttachment).not.toHaveBeenCalled();
        mocks.scheduleBackgroundTask.mockClear();
        mocks.fetchPdfAttachment.mockResolvedValue({ attachment: null });
        await runTask();
        expect(mocks.reportPdfFetch).not.toHaveBeenCalled();
    });
});
