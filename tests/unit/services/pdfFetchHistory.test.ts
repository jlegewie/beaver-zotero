import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPdfFetchDiagnostics } from '../../../src/services/pdfFetchDiagnostics';
import { automaticPdfDiagnostics, importPdfHistory, PdfFetchHistory } from '../../../src/services/pdfFetchHistory';
import { createInstancePdfRecovery } from '../../../src/services/pdfRecovery';
import { attachInOrder } from '../../../src/services/itemImport/attachInOrder';

const mocks = vi.hoisted(() => ({
    local: vi.fn(), report: vi.fn(), download: vi.fn(), delay: vi.fn(), kind: vi.fn(), file: vi.fn(), save: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({ agentActionsService: { reportPdfFetch: mocks.report } }));
vi.mock('../../../src/utils/systemTimers', async (original) => ({ ...await original(), systemDelay: mocks.delay }));
vi.mock('../../../src/services/pdfRecovery/library/zotero', () => ({
    createLibraryAccess: () => ({ connected: () => false, kind: mocks.kind }),
}));
vi.mock('../../../src/services/pdfAttachmentFetch', () => ({
    fetchPdfAttachment: mocks.download, zoteroResolverSource: vi.fn(),
    downloadAttachmentFile: mocks.file, saveDownloadedAttachment: mocks.save,
}));
vi.mock('../../../src/services/pdfRecovery/checkWindow', () => ({
    openCheckWindow: () => ({ signal: new AbortController().signal, looksClear: () => true, close: vi.fn() }),
}));
vi.mock('../../../src/utils/pdfResolvers', () => ({ buildPdfResolvers: () => [] }));
const documentFile = (key: string, attachmentContentType = 'application/pdf') => ({
    key, isAttachment: () => true, attachmentContentType,
});

const paper = { libraryId: 1, itemKey: 'AAAAAAAA', actionId: 'a', siteHost: 'library' };
const manual = () => importPdfHistory(paper, 'manual', 1, 'a');
let generation = 1;

beforeEach(() => {
    vi.resetAllMocks();
    generation = 1;
    mocks.local.mockResolvedValue(undefined);
    mocks.kind.mockReturnValue('vpn');
    mocks.report.mockResolvedValue({ outcome: 'recorded' });
    vi.stubGlobal('Zotero', {
        getString: () => 'Full Text',
        Attachments: { LINK_MODE_LINKED_URL: 3 },
        Users: { getCurrentUserID: () => 1, getLocalUserKey: () => 'local' },
        Beaver: { db: { pdfHistory: { save: mocks.local } }, runtime: { publish: vi.fn() }, account: { userId: 'test', getGeneration: () => generation }, libraryScopeInitialized: true, searchableLibraryIds: [1] },
        Libraries: { userLibraryID: 1, get: () => ({ editable: true }) },
        Items: {
            getIDFromLibraryAndKey: () => 1, get: () => ({ isRegularItem: () => true }),
            getAsync: async () => documentFile('PRESENT2', 'application/epub+zip'),
            getByLibraryAndKeyAsync: async (_id: number, key: string) => ({
                key, loadDataType: vi.fn(), getField: () => '10.1016/test', getAttachments: () => key === 'EXISTING' ? [5] : [],
            }),
            loadDataTypes: vi.fn(),
        },
    });
});

describe('private PDF history', () => {
    it.each([true, false])('distinguishes a lost library session from a task abort (%s)', aborted => {
        const history = importPdfHistory(paper, 'automatic', 1, 'a');
        const diagnostics = createPdfFetchDiagnostics();
        diagnostics.onAccessMethodStart('doi');
        diagnostics.onBeforeRequest('https://publisher.org/first');
        diagnostics.onRequestError({ name: 'SiteBusySkipped' });
        diagnostics.onBeforeRequest('https://publisher.org/next');
        diagnostics.onRequestError({ status: 429 });
        const library = history.library({} as any);
        library.hooks.onRequest();
        library.record({ status: 'cancelled' });
        history.sources(diagnostics, false);
        history.finish(aborted);
        const [, report] = mocks.local.mock.calls[0];
        expect(report).toMatchObject({
            status: aborted ? 'cancelled' : 'failed', failure_reason: aborted ? 'cancelled' : 'rate_limited',
            attempts: [{ status: 429, outcome: 'rate_limited' }, { outcome: 'cancelled' }],
        });
        const projection = automaticPdfDiagnostics(report);
        if (aborted) expect(projection).toBeUndefined();
        else expect(projection?.attempts.at(-1)).toEqual({ access_method: 'library', outcome: 'skipped' });
        expect(report.attempts[0].skipped).toBeUndefined();
    });

    it('keeps a failed save across a missing second PDF', async () => {
        const history = importPdfHistory(paper, 'automatic', 1, 'a');
        mocks.file.mockImplementation(async ([{ url }], _signal, _access, diagnostics) => {
            const missing = url.endsWith('missing');
            diagnostics.recordSourceAttempt('record', 'publisher.org', missing ? { status: 404 } : undefined);
            return missing ? null : { mimeType: 'application/pdf' };
        });
        mocks.save.mockRejectedValueOnce(new Error('disk full'));
        const files = ['pdf', 'missing'].map(file => ({ url: 'https://publisher.org/' + file }));
        await attachInOrder({} as any, files, new AbortController().signal, () => {}, history);
        expect(mocks.save).toHaveBeenCalledTimes(1);
        history.finish(false);
        expect(mocks.local.mock.calls[0][1]).toMatchObject({
            status: 'failed', failure_reason: 'not_saved', attempts: [{ outcome: 'ok' }, { outcome: 'not_found' }],
        });
    });

    it.each(['application/pdf', 'application/epub+zip', 'application/octet-stream', undefined])('credits an EPUB saved from a record declaring %s', async content_type => {
        const history = importPdfHistory(paper, 'automatic', 1, 'a');
        mocks.file.mockImplementation(async (_resolvers, _signal, _access, diagnostics) => {
            diagnostics.recordSourceAttempt('record', 'publisher.org');
            return { mimeType: 'application/epub+zip' };
        });
        mocks.save.mockResolvedValueOnce({ attachment: documentFile('EPUB2222', 'application/epub+zip') });
        const files = [{ url: 'https://publisher.org/paper.epub?download=1#section', content_type }];
        await attachInOrder({} as any, files, new AbortController().signal, () => {}, history);
        expect(mocks.save).toHaveBeenCalledTimes(1);
        history.finish(false);
        expect(mocks.local.mock.calls[0][1]).toMatchObject({
            status: 'saved', attachment_key: 'EPUB2222', access_method: 'record', attempts: [{ outcome: 'ok' }],
        });
    });

    it('reports one manual fetch when a publisher misses and the fallback saves', async () => {
        const service = createInstancePdfRecovery();
        mocks.download.mockImplementation(async (_item, _sources, _signal, _access, diagnostics) => {
            const first = mocks.download.mock.calls.length === 1;
            diagnostics.recordSourceAttempt('site_browser', first ? 'www.thelancet.com' : 'papers.ssrn.com', first ? { status: 404 } : undefined);
            return first ? { attachment: null } : { attachment: documentFile('DDDDDDDD'), accessMethod: 'site_browser' };
        });
        service.start('job', [{
            ...paper, siteHost: 'www.thelancet.com', pageUrl: 'https://www.thelancet.com/article/test',
            fallbacks: [{ siteHost: 'papers.ssrn.com', pageUrl: 'https://doi.org/10.2139/ssrn.42' }],
        }], 'import-card');
        await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
        expect(mocks.report).toHaveBeenCalledTimes(1);
        expect(mocks.local.mock.calls[0][1]).toMatchObject({
            status: 'saved', trigger: 'manual', attempts: [{ outcome: 'not_found' }, { outcome: 'ok' }],
        });
    });

    it('keeps one UUID through an uncertain response and an early acknowledgment', async () => {
        mocks.report.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ outcome: 'pending' });
        const history = manual();
        history.resolved('BBBBBBBB', true, 'oa');
        history.finish(false);
        await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(3));
        expect(new Set(mocks.report.mock.calls.map(([r]) => r.id)).size).toBe(1);
        expect(mocks.report.mock.calls[0][0].id).toMatch(/^[a-f0-9-]{36}$/);
    });

    it('delivers the original automatic result when the batch first appears after 29 seconds', async () => {
        let elapsed = 0;
        mocks.delay.mockImplementation(ms => { elapsed += ms; });
        mocks.report.mockImplementation(async () => ({ outcome: elapsed < 29_000 ? 'not_found' : 'recorded' }));
        const history = importPdfHistory(paper, 'automatic', 1, 'a');
        history.resolved('BBBBBBBB', true, 'oa');
        const result = history.finish(false)!;

        await vi.waitFor(() => expect(Zotero.Beaver.runtime.publish).toHaveBeenCalledWith('pdf-fetch:saved', 'a'));
        expect(mocks.local).toHaveBeenCalledTimes(1);
        expect(elapsed).toBe(30_000);
        for (const [report] of mocks.report.mock.calls) {
            expect(report).toMatchObject({
                id: result.id, finished_at: result.finished_at, action_id: 'a', trigger: 'automatic',
                library_ref: 'u', zotero_key: paper.itemKey, status: 'saved', attachment_key: 'BBBBBBBB',
            });
        }
    });

    it.each([
        ['automatic', 'not_found', 15, 300_000],
        ['manual', 'not_found', 4, 7_000],
        ['automatic', 'other_item', 1, 0],
    ] as const)('bounds %s reporting when the action returns %s', async (trigger, outcome, attempts, waitMs) => {
        mocks.report.mockResolvedValue({ outcome });
        const history = importPdfHistory(paper, trigger, 1, 'a');
        history.beginCheck();
        history.finish(false);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mocks.report).toHaveBeenCalledTimes(attempts);
        expect(mocks.delay.mock.calls.reduce((total, [ms]) => total + ms, 0)).toBe(waitMs);
        expect(Zotero.Beaver.runtime.publish).not.toHaveBeenCalled();
    });

    it.each(['account', 'library', 'item'])('drops a delayed automatic report after a change of %s', async reason => {
        mocks.report.mockResolvedValue({ outcome: 'not_found' });
        mocks.delay.mockImplementation(ms => {
            if (ms !== 8_000) return;
            if (reason === 'account') generation++;
            if (reason === 'library') Zotero.Beaver.searchableLibraryIds = [];
            if (reason === 'item') Zotero.Items.getIDFromLibraryAndKey = () => 2;
        });
        const history = importPdfHistory(paper, 'automatic', 1, 'a');
        history.beginCheck();
        history.finish(false);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mocks.delay).toHaveBeenLastCalledWith(8_000);
        expect(mocks.report).toHaveBeenCalledTimes(4);
    });

    it.each(['generation', 'scope'])('guards the dispatch and retry after a change of %s', async (reason) => {
        mocks.report.mockImplementationOnce(async (_report, { assertDispatch }) => {
            if (reason === 'generation') generation++;
            else Zotero.Beaver.searchableLibraryIds = [];
            expect(assertDispatch).toThrow();
            return { outcome: 'pending' };
        });
        const history = manual();
        history.resolved('BBBBBBBB', true, 'oa');
        history.finish(false);
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(mocks.report).toHaveBeenCalledTimes(1);
    });

    it('bounds the ordered trail, strips custom resolver data and keeps the last granular refusal', () => {
        const history = manual();
        const diagnostics = createPdfFetchDiagnostics();
        diagnostics.recordSourceAttempt('https://secret', 'login.proxy.example.edu', { name: 'SiteBusySkipped' });
        for (let i = 0; i < 15; i++) diagnostics.recordSourceAttempt('doi', 'doi.org', { status: 404 });
        history.sources(diagnostics, false);
        history.library({ name: () => 'https://secret', kind: () => 'ezproxy' } as any)
            .record({ status: 'failed', reason: 'needs_check', detail: 'check_site', host: null });
        history.finish(false);
        const [, report] = mocks.local.mock.calls[0];
        expect(report.attempts).toHaveLength(12);
        expect(report.attempts[0]).toMatchObject({ access_method: 'unknown', skipped: true });
        expect(automaticPdfDiagnostics(report)).toBeUndefined();
        expect(report.attempts.at(-1)).toMatchObject({ outcome: 'needs_check', detail: 'check_site', skipped: true, library_method: 'ezproxy' });
        expect(JSON.stringify(report)).not.toMatch(/secret|example.edu/);
    });

    it('separates papers and repeated clicks, skips already-present files and never infers VPN access', async () => {
        const service = createInstancePdfRecovery();
        mocks.download.mockImplementation(async (item, _sources, _signal, _access, diagnostics) => {
            diagnostics.recordSourceAttempt('oa', 'publisher.org', item.key === 'AAAAAAAA' ? { status: 403 } : undefined);
            return item.key === 'AAAAAAAA' ? { attachment: null } : { attachment: documentFile('DDDDDDDD', 'application/epub+zip'), accessMethod: 'oa' };
        });
        service.start('job', [paper, { ...paper, itemKey: 'CCCCCCCC', actionId: 'c' }, { ...paper, itemKey: 'EXISTING', actionId: 'e' }], 'import-card');
        await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
        expect(mocks.report.mock.calls.map(([r]) => [r.action_id, r.trigger, r.status, r.access_method]))
            .toEqual([['a', 'manual', 'failed', undefined], ['c', 'manual', 'saved', 'oa']]);
        service.start('job', [paper], 'import-card');
        await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
        expect(mocks.report).toHaveBeenCalledTimes(3);
        expect(new Set(mocks.report.mock.calls.map(([r]) => r.id)).size).toBe(3);
        expect(JSON.stringify(mocks.report.mock.calls)).not.toContain('vpn');
    });
});

it('keeps the intended publisher and the original identity across a session fallback and an interrupted report', async () => {
    const history = manual();
    const settings = { activeId: crypto.randomUUID() };
    const id = settings.activeId;
    const attempt = history.library({ settings, kind: () => 'saml', name: () => 'North' } as any);
    settings.activeId = crypto.randomUUID();
    attempt.hooks.onPublisher('Wiley.com');
    attempt.hooks.onRequest();
    attempt.hooks.onFallback({ status: 'failed', reason: 'no_pdf', detail: 'not_article', host: 'article.wiley.com', httpStatus: 403 });
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'needs_sign_in', host: 'campus.example.edu' });
    const diagnostics = createPdfFetchDiagnostics();
    for (let i = 0; i < 14; i++) diagnostics.recordSourceAttempt('doi', 'doi.org', { status: 404 });
    diagnostics.recordSourceAttempt('oa', 'repository.org');
    history.sources(diagnostics, false);
    history.resolved('BBBBBBBB', true, 'oa');
    mocks.report.mockRejectedValueOnce(new Error('connection lost'));
    history.finish(false);
    history.finish(false);
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(2));
    const [, report] = mocks.local.mock.calls[0];
    expect(mocks.report.mock.calls[0][0]).toEqual(mocks.report.mock.calls[1][0]);
    expect(mocks.report.mock.calls[0][0]).toMatchObject({
        id: report.id, library_config_id: id, library_outcome: 'needs_sign_in', library_method: 'saml', library_name: 'North',
    });
    expect(Date.parse(report.finished_at)).toBeGreaterThan(0);
    expect(report).toMatchObject({ publisher_host: 'wiley.com', attempts_truncated: true, status: 'saved' });
    expect(report.attempts).toHaveLength(12);
    expect(report.attempts.slice(0, 2)).toMatchObject([
        { library_config_id: id, outcome: 'no_pdf', status: 403, detail: 'not_article' },
        { library_config_id: id, outcome: 'needs_sign_in' },
    ]);
    expect(report.attempts.at(-1)).toMatchObject({ access_method: 'oa', host: 'repository.org', outcome: 'ok' });
    expect(JSON.stringify(report)).not.toContain('campus');
});

it("keeps a failed library attempt's final page in the local trail only and reports its detail", async () => {
    const history = manual();
    const attempt = history.library({ settings: { activeId: crypto.randomUUID() }, kind: () => 'openathens', name: () => 'North' } as any);
    attempt.hooks.onRequest();
    attempt.record({
        status: 'failed', reason: 'no_pdf', host: 'sagepub.com', detail: 'publisher_sign_in', httpStatus: 200,
        page: { type: 'sign_in', host: 'journals.sagepub.com', path: '/action/showLogin' },
    });
    history.finish(false);
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(1));
    const [, local] = mocks.local.mock.calls[0];
    expect(local).toMatchObject({ library_outcome: 'no_pdf', library_detail: 'publisher_sign_in' });
    expect(local.attempts.at(-1)).toMatchObject({
        access_method: 'library', detail: 'publisher_sign_in', page: { type: 'sign_in', host: 'journals.sagepub.com', path: '/action/showLogin' },
    });
    const report = mocks.report.mock.calls[0][0];
    expect(report).toMatchObject({ library_outcome: 'no_pdf', library_detail: 'publisher_sign_in' });
    expect(JSON.stringify(report)).not.toMatch(/showLogin|journals\.sagepub\.com|"page"/);
    expect(automaticPdfDiagnostics({ ...local, trigger: 'automatic' })?.attempts.at(-1)).toEqual({ access_method: 'library', outcome: 'failed' });
});

it("drops the host and path of a final page on the library's or a sign-in service's host", () => {
    const history = manual();
    const attempt = history.library({ settings: {}, kind: () => 'openathens', name: () => 'North' } as any);
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'no_pdf', host: null, detail: 'off_publisher', page: { type: 'off_domain', host: 'weblogin.north.edu', path: '/idp/profile' } });
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'no_pdf', host: null, detail: 'off_publisher', page: { type: 'off_domain', host: 'ezproxy.north.edu', path: '/x' } });
    const result = history.finish(false)!;
    expect(result.attempts.map((a) => a.page)).toEqual([{ type: 'off_domain' }, { type: 'off_domain' }]);
    expect(JSON.stringify(result)).not.toMatch(/north\.edu|idp\/profile/);
});

it('reports details the server accepts as they are', async () => {
    const history = manual();
    const attempt = history.library({ settings: {}, kind: () => 'openathens', name: () => 'North' } as any);
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'no_pdf', host: 'wiley.com', detail: 'no_pdf_link' });
    history.finish(false);
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(1));
    expect(mocks.report.mock.calls[0][0]).toMatchObject({ library_detail: 'no_pdf_link' });
});

it('retries a rejected page detail once without losing the local record or changing the ID', async () => {
    const history = manual();
    const attempt = history.library({ kind: () => 'openathens', name: () => 'North' } as any);
    const invalid = { status: 422, statusText: 'Unprocessable Entity', message: 'Unknown detail' };
    mocks.report.mockRejectedValue(invalid);
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'no_pdf', host: 'wiley.com', detail: 'publisher_page' });
    expect(history.finish(false)?.library_detail).toBe('publisher_page');
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(2));
    const [[first], [fallback]] = mocks.report.mock.calls;
    expect(first.library_detail).toBe('publisher_page');
    expect(fallback).toEqual({ ...first, library_detail: undefined });
});

it('reports a detail the server does not know yet without it', async () => {
    const history = manual();
    const attempt = history.library({ settings: {}, kind: () => 'openathens', name: () => 'North' } as any);
    attempt.hooks.onRequest();
    attempt.record({ status: 'failed', reason: 'no_pdf', host: 'wiley.com', detail: 'some_later_detail' as any });
    history.finish(false);
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(1));
    const report = mocks.report.mock.calls[0][0];
    expect(report).toMatchObject({ library_outcome: 'no_pdf' });
    expect(report.library_detail).toBeUndefined();
    expect(report.failure_detail).toBeUndefined();
});

it('marks a trail capped inside the resolver even when the final report fits', () => {
    const history = importPdfHistory({ ...paper, publisherHost: 'login.private.edu' }, 'automatic', 1, 'a');
    const diagnostics = createPdfFetchDiagnostics();
    diagnostics.onAccessMethodStart('doi');
    diagnostics.onBeforeRequest('https://doi.org/work');
    diagnostics.onBeforeRequest('https://journals.example.org/work');
    for (let i = 0; i < 11; i++) diagnostics.recordSourceAttempt('oa', 'adfs.private.edu', { status: 429 });
    diagnostics.recordSourceAttempt('oa', 'repository.org');
    history.sources(diagnostics, false);
    history.finish(false);
    const [, report] = mocks.local.mock.calls[0];
    expect(report).toMatchObject({ publisher_host: 'journals.example.org', attempts_truncated: true, failure_reason: 'not_saved' });
    const diagnosticsForImport = automaticPdfDiagnostics(report);
    expect(diagnosticsForImport?.attempts).toHaveLength(12);
    expect(diagnosticsForImport?.attempts_truncated).toBe(true);
    expect(JSON.stringify(diagnosticsForImport)).not.toMatch(/host|private/);
    expect(report.attempts.at(-1).outcome).toBe('ok');
    expect(JSON.stringify(report)).not.toContain('private');
});

it('credits the first eligible save in proposal order even when the first file fails to attach', async () => {
    const history = importPdfHistory({ ...paper, publisherHost: 'journal.org' }, 'automatic', 1, 'a');
    mocks.file.mockImplementation(async ([{ url }], _signal, _access, diagnostics) => {
        diagnostics.recordSourceAttempt('record', new URL(url).hostname);
        return { mimeType: 'application/pdf' };
    });
    mocks.save.mockRejectedValueOnce(new Error('disk error'))
        .mockResolvedValueOnce({ attachment: documentFile('SECOND22') })
        .mockResolvedValueOnce({ attachment: documentFile('THIRD333') });
    const files = ['first', 'second', 'third'].map(file => ({ url: 'https://' + file + '.org/file.pdf' }));
    await attachInOrder({} as any, files, new AbortController().signal, () => {}, history);
    history.finish(false);
    expect(mocks.local.mock.calls[0][1]).toMatchObject({
        status: 'saved', attachment_key: 'SECOND22', access_method: 'record', publisher_host: 'journal.org',
        attempts_truncated: false, attempts: [{ host: 'first.org' }, { host: 'second.org' }, { host: 'third.org' }],
    });
});

it('keeps standalone jobs local even with the same paper and an action from an open card', async () => {
    const service = createInstancePdfRecovery();
    mocks.download.mockImplementation(async (_item, _sources, _signal, _access, diagnostics) => {
        diagnostics.recordSourceAttempt('oa', 'publisher.org');
        return { attachment: documentFile('DDDDDDDD'), accessMethod: 'oa' };
    });
    service.start('menu', [paper]);
    await vi.waitFor(() => expect(mocks.local).toHaveBeenCalledTimes(1));
    expect(mocks.report).not.toHaveBeenCalled();
    service.start('job', [paper], 'import-card');
    await vi.waitFor(() => expect(mocks.local).toHaveBeenCalledTimes(2));
    const [menu, card] = mocks.local.mock.calls.map(([, result]) => result);
    expect(menu).toMatchObject({ status: 'saved', attachment_key: 'DDDDDDDD', access_method: 'oa' });
    expect(menu.id).not.toBe(card.id);
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(JSON.parse(JSON.stringify(mocks.report.mock.calls[0][0]))).toEqual({
        id: card.id, action_id: 'a', library_id: 1, library_ref: 'u', zotero_key: paper.itemKey, trigger: 'manual',
        status: 'saved', attachment_key: 'DDDDDDDD', access_method: 'oa', finished_at: card.finished_at,
    });
    expect(mocks.download).toHaveBeenCalledTimes(2);
    service.resetAccount();
    expect(service.job('job')).toBeNull();
});

it('preserves a free failure and a separate skipped route even when the local write fails', () => {
    mocks.local.mockRejectedValueOnce(new Error('disk'));
    const history = manual();
    const diagnostics = createPdfFetchDiagnostics();
    diagnostics.recordSourceAttempt('oa', 'article.example', { status: 404 });
    history.sources(diagnostics, false);
    const route = crypto.randomUUID();
    history.library({ settings: { activeId: route }, kind: () => 'saml', name: () => 'A' } as any)
        .record({ status: 'failed', reason: 'needs_check', detail: 'check_site', host: null });
    const result = history.finish(false)!;
    expect(history.finish(true)).toBe(result);
    expect(Object.isFrozen(result.attempts[0])).toBe(true);
    expect(JSON.parse(JSON.stringify(mocks.report.mock.calls[0][0]))).toEqual({
        id: history.id, finished_at: result.finished_at, library_id: 1, library_ref: 'u', zotero_key: paper.itemKey,
        trigger: 'manual', action_id: 'a', status: 'failed', failure_reason: 'not_found',
        library_config_id: route, library_method: 'saml', library_name: 'A', library_skipped: true,
        library_outcome: 'needs_check', library_detail: 'check_site',
    });
});

it('keeps a sign-in refusal in local history but leaves it out of the server report', async () => {
    const history = manual();
    const step = history.library({ kind: () => 'saml', name: () => 'UvA' } as any);
    step.hooks.onRequest();
    step.record({ status: 'failed', reason: 'no_pdf', detail: 'sign_in_refused', host: null });
    history.finish(false);
    expect(mocks.local.mock.calls[0][1]).toMatchObject({ library_outcome: 'no_pdf', library_detail: 'sign_in_refused' });
    await vi.waitFor(() => expect(mocks.report).toHaveBeenCalled());
    const [report] = mocks.report.mock.calls[0];
    expect(report).toMatchObject({ library_outcome: 'no_pdf', failure_reason: 'no_pdf' });
    expect(report.library_detail).toBeUndefined();
});

it('keeps the settled route ahead of later skips and cancellations, without borrowing their details', () => {
    const history = new PdfFetchHistory(paper, 'manual', 1);
    const step = (name: string) => history.library({ kind: () => 'saml', name: () => name } as any);
    const actual = step('North');
    actual.hooks.onRequest();
    actual.record({ status: 'failed', reason: 'no_pdf', detail: 'no_pdf_link', host: null });
    step('East').record({ status: 'failed', reason: 'library_limit', host: null });
    step('West').record({ status: 'cancelled' });
    expect(history.finish(true)).toMatchObject({
        status: 'cancelled', failure_reason: 'cancelled', library_name: 'North', library_skipped: false,
        library_outcome: 'no_pdf', library_detail: 'no_pdf_link',
        attempts: [{ outcome: 'no_pdf' }, { outcome: 'library_limit' }, { outcome: 'cancelled' }],
    });
    expect(mocks.report).not.toHaveBeenCalled();
});

it('keeps a delivered file distinct from a failed save and lets an attachment beat late cancellation', () => {
    const fetch = () => {
        const history = manual();
        history.library({ kind: () => 'ezproxy' } as any).record({ status: 'pdf', host: 'journal.org' } as any);
        return history;
    };
    expect(fetch().finish(false)).toMatchObject({ status: 'failed', failure_reason: 'not_saved', library_outcome: 'ok' });
    const unsupported = fetch();
    unsupported.attachment(documentFile('BADDDDDD', 'text/plain') as any, true, 'library');
    expect(unsupported.finish(false)).toMatchObject({ failure_reason: 'unsupported_type', library_outcome: 'ok' });
    const history = fetch();
    history.resolved('BBBBBBBB', true, 'library');
    expect(history.finish(true)).toMatchObject({ status: 'saved', access_method: 'library', library_outcome: 'ok' });
});

it('records only the paper whose check actually started when a window closes', async () => {
    const controller = new AbortController();
    vi.spyOn(await import('../../../src/services/pdfRecovery/checkWindow'), 'openCheckWindow').mockImplementationOnce(() => {
        controller.abort();
        return { signal: controller.signal, close: vi.fn() } as any;
    });
    const service = createInstancePdfRecovery();
    const first = { ...paper, siteHost: 'www.thelancet.com', pageUrl: 'https://www.thelancet.com/article/test' };
    service.start('job', [first, { ...first, itemKey: 'UNTOUCHED' }], 'import-card');
    await vi.waitFor(() => expect(mocks.local).toHaveBeenCalledTimes(1));
    expect(mocks.local.mock.calls[0][1]).toMatchObject({ status: 'cancelled', attempts: [] });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.report).toHaveBeenCalledTimes(1);
});

it('reports an existing file before a site check without starting a retrieval', async () => {
    const service = createInstancePdfRecovery();
    service.start('job', [{ ...paper, itemKey: 'EXISTING', siteHost: 'www.thelancet.com' }], 'import-card');
    await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
    expect(service.job('job')?.items[0]).toMatchObject({ state: 'added', attachmentKey: 'PRESENT2' });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.report).not.toHaveBeenCalled();
    expect(mocks.local).not.toHaveBeenCalled();
});

it('does not infer a challenge from opening a check that led elsewhere', () => {
    const history = manual();
    history.beginCheck();
    expect(history.finish(false)?.failure_reason).toBe('no_attempts');
});

it('keeps a later source failure separate from an earlier library outcome', () => {
    const history = manual();
    const route = history.library({ kind: () => 'saml' } as any);
    route.hooks.onRequest();
    route.record({ status: 'failed', reason: 'no_pdf', detail: 'no_pdf_link', host: null });
    const diagnostics = createPdfFetchDiagnostics();
    diagnostics.recordSourceAttempt('oa', 'journal.org', { status: 503 });
    history.sources(diagnostics, false);
    expect(history.finish(false)).toMatchObject({
        failure_reason: 'server_error', library_outcome: 'no_pdf', library_detail: 'no_pdf_link',
    });
});
