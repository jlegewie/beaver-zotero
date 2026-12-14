import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPdfFetchDiagnostics } from '../../../src/services/pdfFetchDiagnostics';
import { PdfFetchHistory } from '../../../src/services/pdfFetchHistory';
import { createInstancePdfRecovery } from '../../../src/services/pdfRecovery';
import { attachInOrder } from '../../../src/services/itemImport/attachInOrder';

const mocks = vi.hoisted(() => ({
    report: vi.fn(), download: vi.fn(), delay: vi.fn(), kind: vi.fn(), file: vi.fn(), save: vi.fn(),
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
const manual = () => new PdfFetchHistory(paper, 'manual', 1);
let generation = 1;

beforeEach(() => {
    vi.resetAllMocks();
    generation = 1;
    mocks.kind.mockReturnValue('vpn');
    mocks.report.mockResolvedValue({ outcome: 'recorded' });
    vi.stubGlobal('Zotero', {
        getString: () => 'Full Text',
        Attachments: { LINK_MODE_LINKED_URL: 3 },
        Beaver: { runtime: { publish: vi.fn() }, account: { getGeneration: () => generation }, libraryScopeInitialized: true, searchableLibraryIds: [1] },
        Libraries: { userLibraryID: 1, get: () => ({ editable: true }) },
        Items: {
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
        const history = new PdfFetchHistory(paper, 'automatic', 1);
        const diagnostics = createPdfFetchDiagnostics();
        diagnostics.onAccessMethodStart('doi');
        diagnostics.onBeforeRequest('https://publisher.org/first');
        diagnostics.onRequestError({ name: 'SiteBusySkipped' });
        diagnostics.onBeforeRequest('https://publisher.org/next');
        diagnostics.onRequestError({ status: 429 });
        history.library({} as any).record({ status: 'cancelled' });
        history.sources(diagnostics, false);
        history.finish(aborted);
        const [report] = mocks.report.mock.calls[0];
        expect(report).toMatchObject({
            status: aborted ? 'cancelled' : 'failed', failure_reason: aborted ? 'cancelled' : 'rate_limited',
            attempts: [{ status: 429, outcome: 'rate_limited' }, { outcome: 'cancelled', skipped: true }],
        });
        expect(report.attempts[0].skipped).toBeUndefined();
    });

    it('keeps a failed save across a missing second PDF', async () => {
        const history = new PdfFetchHistory(paper, 'automatic', 1);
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
        expect(mocks.report.mock.calls[0][0]).toMatchObject({
            status: 'failed', failure_reason: 'not_saved', attempts: [{ outcome: 'ok' }, { outcome: 'not_found' }],
        });
    });

    it.each(['application/pdf', 'application/epub+zip', 'application/octet-stream', undefined])('credits an EPUB saved from a record declaring %s', async content_type => {
        const history = new PdfFetchHistory(paper, 'automatic', 1);
        mocks.file.mockImplementation(async (_resolvers, _signal, _access, diagnostics) => {
            diagnostics.recordSourceAttempt('record', 'publisher.org');
            return { mimeType: 'application/epub+zip' };
        });
        mocks.save.mockResolvedValueOnce({ attachment: documentFile('EPUB2222', 'application/epub+zip') });
        const files = [{ url: 'https://publisher.org/paper.epub?download=1#section', content_type }];
        await attachInOrder({} as any, files, new AbortController().signal, () => {}, history);
        expect(mocks.save).toHaveBeenCalledTimes(1);
        history.finish(false);
        expect(mocks.report.mock.calls[0][0]).toMatchObject({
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
        }]);
        await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
        expect(mocks.report).toHaveBeenCalledTimes(1);
        expect(mocks.report.mock.calls[0][0]).toMatchObject({
            status: 'saved', trigger: 'manual', action_id: 'a', attempts: [{ outcome: 'not_found' }, { outcome: 'ok' }],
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
        const [report] = mocks.report.mock.calls[0];
        expect(report.attempts).toHaveLength(12);
        expect(report.attempts[0]).toMatchObject({ access_method: 'unknown', skipped: true });
        expect(report.attempts.at(-1)).toMatchObject({ outcome: 'needs_check', detail: 'check_site', skipped: true, library_method: 'ezproxy' });
        expect(JSON.stringify(report)).not.toMatch(/secret|example.edu/);
    });

    it('separates papers and repeated clicks, skips already-present files and never infers VPN access', async () => {
        const service = createInstancePdfRecovery();
        mocks.download.mockImplementation(async (item, _sources, _signal, _access, diagnostics) => {
            diagnostics.recordSourceAttempt('oa', 'publisher.org', item.key === 'AAAAAAAA' ? { status: 403 } : undefined);
            return item.key === 'AAAAAAAA' ? { attachment: null } : { attachment: documentFile('DDDDDDDD', 'application/epub+zip'), accessMethod: 'oa' };
        });
        service.start('job', [paper, { ...paper, itemKey: 'CCCCCCCC', actionId: 'c' }, { ...paper, itemKey: 'EXISTING', actionId: 'e' }]);
        await vi.waitFor(() => expect(service.job('job')?.phase).toBe('done'));
        expect(mocks.report.mock.calls.map(([r]) => [r.action_id, r.trigger, r.status, r.access_method]))
            .toEqual([['a', 'manual', 'failed', undefined], ['c', 'manual', 'saved', 'oa']]);
        service.start('job', [paper]);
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
    const [report] = mocks.report.mock.calls[0];
    expect(report).toEqual(mocks.report.mock.calls[1][0]);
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

it('marks a trail capped inside the resolver even when the final report fits', () => {
    const history = new PdfFetchHistory({ ...paper, publisherHost: 'login.private.edu' }, 'automatic', 1);
    const diagnostics = createPdfFetchDiagnostics();
    diagnostics.onAccessMethodStart('doi');
    diagnostics.onBeforeRequest('https://doi.org/work');
    diagnostics.onBeforeRequest('https://journals.example.org/work');
    for (let i = 0; i < 11; i++) diagnostics.recordSourceAttempt('oa', 'adfs.private.edu', { status: 429 });
    diagnostics.recordSourceAttempt('oa', 'repository.org');
    history.sources(diagnostics, false);
    history.finish(false);
    const [report] = mocks.report.mock.calls[0];
    expect(report).toMatchObject({ publisher_host: 'journals.example.org', attempts_truncated: true, failure_reason: 'not_saved' });
    expect(report.attempts.at(-1).outcome).toBe('ok');
    expect(JSON.stringify(report)).not.toContain('private');
});

it('credits the first eligible save in proposal order even when the first file fails to attach', async () => {
    const history = new PdfFetchHistory({ ...paper, publisherHost: 'journal.org' }, 'automatic', 1);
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
    expect(mocks.report.mock.calls[0][0]).toMatchObject({
        status: 'saved', attachment_key: 'SECOND22', access_method: 'record', publisher_host: 'journal.org',
        attempts_truncated: false, attempts: [{ host: 'first.org' }, { host: 'second.org' }, { host: 'third.org' }],
    });
});
