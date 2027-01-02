// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { BeaverDB } from '../../../src/services/database';
import { triedLocally } from '../../../src/services/pdfRecovery/historyEvidence';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discover, recheck, type Paper } from '../../../src/services/pdfRecovery/selection';
import { collectionItems, selectedItems } from '../../../src/services/pdfRecovery/selectionInput';
import { LIBRARY_DAILY_LIMIT } from '../../../src/services/pdfRecovery/library/types';
import { findMissing, libraryResult, retrieve } from '../../../src/services/pdfRecovery/selectionJob';
import * as checks from '../../../src/services/pdfRecovery/checkWindow';
import { getCardPdfs } from '../../../src/services/pdfRecovery/cardSelection';
import { InstancePdfRecovery, type PdfRecoveryDeps } from '../../../src/services/pdfRecovery/service';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { PdfFetchHistory } from '../../../src/services/pdfFetchHistory';
import { noteIssue, previewReport } from '../../../src/services/pdfRecovery/problemReport';
import { SelectionView } from '../../../src/services/pdfRecovery/selectionView';

const mock = vi.hoisted(() => ({ download: vi.fn(), report: vi.fn(), resolved: vi.fn(), save: vi.fn(), read: vi.fn(), hasHistory: vi.fn(), busy: vi.fn() }));
vi.mock('../../../src/services/pdfAttachmentFetch', () => ({
    fetchPdfAttachment: mock.download, zoteroResolverSource: () => vi.fn(),
}));
vi.mock('../../../src/utils/backgroundTasks', () => ({ isPdfFetchInProgress: mock.busy }));
vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({ agentActionsService: { reportPdfFetch: mock.report, reportAttachmentResolved: mock.resolved } }));

const route = '11111111-1111-4111-8111-111111111111';
const pdf = (key: string) => ({ key, isAttachment: () => true, attachmentContentType: 'application/pdf' });
let items: any[];
let files: any[];
let generation: number;
let library: any;
let controller: AbortController;
let fixture: any;
let view: SelectionView;
const paper = (key: string, fields: Record<string, string> = {}) => ({
    libraryID: 1, key, itemType: 'journalArticle', deleted: false, isRegularItem: () => true,
    getField: (field: string) => ({ DOI: '10.1234/' + key, firstCreator: 'Green', date: '2025-01', title: key, ...fields })[field],
    getAttachments: () => [] as number[],
});
const collection = (members: any[]) => ({ name: 'Reading', libraryID: 1, loadDataType: vi.fn(), getChildItems: () => members });
const check = () => discover(selectedItems(items), 1, controller.signal);
const buttons = () => Array.from(document.querySelectorAll('#pdf-selection button')) as HTMLButtonElement[];
const paperBoxes = () => Array.from(document.querySelectorAll('.paper input')) as HTMLInputElement[];
const run = (papers: Paper[], fetch = vi.fn()) => {
    view.working(papers);
    return retrieve(papers, fixture, library, fetch, view, controller.signal, 1, library.connected() ? 1 : undefined);
};
const progress = () => Array.from(document.querySelectorAll('.paper-progress .bl-segment'),
    segment => (segment as HTMLElement).dataset.state ?? 'pending');

beforeEach(() => {
    vi.resetAllMocks();
    generation = 1;
    controller = new AbortController();
    files = [];
    items = [paper('A'), paper('B'), paper('C')];
    const get = (_id: number, key: string) => items.find(item => item.key === key);
    vi.stubGlobal('Zotero', {
        Users: { getLocalUserKey: () => 'profile', getCurrentUserID: () => 1 },
        Beaver: { db: { pdfHistory: { save: mock.save, read: mock.read, hasHistory: mock.hasHistory } }, runtime: { publish: vi.fn() },
            account: { userId: 'test', getGeneration: () => generation, getSnapshot: () => ({ session: {}, data: { profile: { user_id: 'test', has_authorized_free_access: true } } }), subscribe: vi.fn() },
            libraryScopeInitialized: true, searchableLibraryIds: [1] },
        Items: {
            getByLibraryAndKey: get, getByLibraryAndKeyAsync: get, loadDataTypes: vi.fn().mockResolvedValue(undefined),
            getIDFromLibraryAndKey: (_: number, key: string) => 1000 + items.findIndex(item => item.key === key),
            getAsync: async (ids: number[]) => ids.map(id => files[id]), get: (id: number) => id >= 1000 ? items[id - 1000] : files[id],
        },
        Utilities: { cleanDOI: (doi: string) => /^10\.\d{4}\/\S+$/.test(doi) && doi },
        Libraries: { get: () => ({ editable: true, filesEditable: true }), userLibraryID: 1 },
        Attachments: { getFileResolvers: () => [], LINK_MODE_LINKED_URL: 3 },
    });
    document.body.innerHTML = '<main id="pdf-selection"></main><button id="pdf-stop"></button><span id="beaver-library-footer-text"></span>';
    view = new SelectionView(document, 'Reading', vi.fn(), vi.fn());
    library = {
        name: () => 'Example University', settings: { activeId: route }, state: () => 'unknown', connected: () => true, kind: () => 'saml', snapshot: () => ({ outcomes: {}, details: {} }), remainingToday: () => 1, dailyLimitReached: () => false,
        connectionVersion: 1, useSelectionPanel: (run: any) => run(),
        selection: { completed: vi.fn(), clearPage: vi.fn(), close: vi.fn(), present: () => document },
        standard: { blocksSearch: vi.fn() },
        openWindow: vi.fn(() => ({ window: { keepOpen: vi.fn(), close: vi.fn(), signal: controller.signal } })),
    };
    fixture = { runSelection: (run: any) => run() };
    mock.save.mockResolvedValue(undefined);
    mock.read.mockResolvedValue(new Map());
    mock.hasHistory.mockResolvedValue(false);
    mock.download.mockImplementation(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.recordSourceAttempt('doi', 'example.org', { status: 404 });
        return { attachment: null };
    });
});
afterEach(() => {
    setCredentialAdapter(undefined);
    vi.unstubAllGlobals();
});

it('checks overlapping collections locally in bounded groups, including Extra and supplementary files', async () => {
    const extra = paper('Extra', { DOI: 'invalid', extra: 'Other: text\nDOI: 10.2345/valid' });
    extra.getAttachments = () => [0, 1];
    files = ['text/html', 'text/csv'].map(attachmentContentType => ({ attachmentContentType, isAttachment: () => true }));
    items = [extra, ...Array.from({ length: 120 }, (_, i) => paper(String(i)))];
    const result = await discover(collectionItems([collection(items), collection([extra])] as any), 1, controller.signal);
    expect(result.papers).toHaveLength(121);
    expect(result.papers[0]).toMatchObject({ doi: '10.2345/valid', byline: 'Green · 2025' });
    expect(vi.mocked(Zotero.Items.loadDataTypes).mock.calls.every(([batch]) => batch.length <= 50)).toBe(true);
    expect(mock.download).not.toHaveBeenCalled();
});

it('gives Zotero the valid DOI from Extra for free sources without changing the parent', async () => {
    items = [paper('Extra', { DOI: 'invalid', extra: 'DOI: 10.2345/valid' })];
    const doi = vi.fn();
    Object.assign(Zotero.Attachments, { getFileResolvers(item: Zotero.Item) { doi(item.getField('DOI')); return []; } });
    library.connected = () => false;
    await run((await check()).papers);
    expect(doi).toHaveBeenCalledWith('10.2345/valid');
    expect(items[0].getField('DOI')).toBe('invalid');
    expect(mock.download.mock.calls[0][0]).toBe(items[0]);
});

it('rejects trash, invalid DOI, unsupported types, missing linked files, pending sync, incomplete reads and competing downloads', async () => {
    items = [paper('A', { DOI: '' }), paper('B'), paper('C'), paper('D'), paper('E'), paper('F'), paper('G')];
    items[1].deleted = true;
    items[2].itemType = 'book';
    files = [1, 2].map(attachmentLinkMode => ({ attachmentLinkMode, attachmentContentType: 'application/x-pdf', isAttachment: () => true, fileExists: () => false }));
    for (const i of [3, 4, 5]) items[i].getAttachments = () => [i - 3];
    mock.busy.mockImplementation((_, key) => key === 'G');
    const { papers, skipped } = await check();
    expect(papers).toEqual([]);
    expect(Object.fromEntries(skipped)).toEqual({ 'No valid DOI': 1, 'In Trash': 1, 'Unsupported item type': 1,
        'Already attached': 2, 'Could not check attachments': 1, 'Download in progress': 1 });
});

it('revalidates account, library scope, writing, files, DOI and activity after review', async () => {
    const [a] = (await check()).papers;
    generation++;
    expect(await recheck(a, 1)).toContain('Sign in');
    generation--;
    Zotero.Beaver.searchableLibraryIds = [];
    expect(await recheck(a, 1)).toBe('Zotero library excluded');
    Zotero.Beaver.searchableLibraryIds = [1];
    const get = vi.spyOn(Zotero.Libraries, 'get').mockReturnValueOnce({ editable: true, filesEditable: false } as any);
    expect(await recheck(a, 1)).toContain('read-only');
    get.mockRestore();
    mock.busy.mockReturnValueOnce(true);
    expect(await recheck(a, 1)).toBe('Download in progress');
    items[0] = paper('A', { DOI: '10.2345/changed' });
    expect(await recheck(a, 1)).toBe('DOI changed');
    items[0] = paper('A');
    items[0].getAttachments = () => [0];
    files = [{ isAttachment: () => true, attachmentContentType: 'application/pdf' }];
    await run([a]);
    expect(a.outcome).toBe('Already attached');
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
});

it('reviews a collection with one candidate and a mixed selection, lets the user cancel before searching', async () => {
    for (const selection of [
        collectionItems([collection([items[0]])] as any),
        selectedItems([items[0], paper('D', { DOI: '' })]),
        { label: 'From another source', intent: 'batch' as const, async *read() { yield [items[0]]; } },
    ]) {
        document.getElementById('pdf-selection')!.replaceChildren();
        await findMissing(selection, fixture, library, vi.fn());
        expect(document.querySelector('header')?.textContent).toContain(selection.label);
        expect(document.querySelector('footer strong')?.textContent).toBe('1 of 1 selected');
        expect(buttons().at(-1)?.textContent).toBe('Find PDF');
        buttons().at(-2)?.click();
    }
    expect(library.selection.close).toHaveBeenCalledTimes(3);
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('skips confirmation for one explicit paper and focuses a competing job without taking it over', async () => {
    library.standard.blocksSearch.mockReturnValueOnce(true);
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(mock.download).not.toHaveBeenCalled();
    mock.download.mockResolvedValueOnce({ attachment: pdf('NEW'), accessMethod: 'oa' });
    await findMissing(selectedItems(items.slice(0, 1)), fixture, library, vi.fn());
    await vi.waitFor(() => expect(document.body.textContent).toContain('Saved'));
    expect(mock.download).toHaveBeenCalledOnce();
    expect(mock.read).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('takes a snapshot and keeps batch intent even after deduplication', async () => {
    const input = [items[0], items[0]];
    const source = selectedItems(input);
    input.splice(0, 2, items[1]);
    expect(source.intent).toBe('batch');
    expect((await discover(source, 1, controller.signal)).papers.map(p => p.itemKey)).toEqual(['A']);
});

it('summarizes skipped items separately from the papers the user can select', async () => {
    const found = await check();
    found.skipped = new Map([['No valid DOI', 9], ['Already attached', 2], ['Unsupported item type', 3]]);
    await view.review(found, () => null, vi.fn(), vi.fn());
    expect(document.querySelector('.skipped strong')?.textContent).toBe('14 skipped');
    expect(document.querySelector('.skipped span')?.textContent)
        .toBe('No valid DOI (9) · Already attached (2) · Unsupported item type (3)');
    expect(document.querySelector('footer strong')?.textContent).toBe('3 of 3 selected');
});

it('fills the bar from the left through the free pass and library fallback, then retires it', async () => {
    const seen: string[][] = [];
    const labels: string[] = [];
    const fetch = vi.fn(async () => {
        seen.push(progress());
        labels.push(document.querySelector('.current-paper strong')!.textContent!);
        return { status: 'failed', reason: 'no_pdf' };
    });
    mock.download.mockResolvedValueOnce({ attachment: null })
        .mockResolvedValueOnce({ attachment: pdf('NEW'), accessMethod: 'oa' });
    await run((await check()).papers, fetch);
    expect(seen).toEqual([['added', 'current', 'pending'], ['added', 'failed', 'current']]);
    expect(labels).toEqual(['Current paper', 'Current paper']);
    expect(document.querySelector<HTMLElement>('[role="progressbar"]')?.hidden).toBe(true);
    expect(document.querySelector('.current-paper')).toBeNull();
});

it('advances the title and count before a slow library recheck', async () => {
    const { papers } = await check();
    const get = Zotero.Items.getByLibraryAndKeyAsync;
    const snapshots: unknown[] = [];
    const fetch = vi.fn(async () => ({ status: 'added', downloaded: true }));
    Zotero.Items.getByLibraryAndKeyAsync = async (libraryId, key) => {
        if (fetch.mock.calls.length === 1 && key === 'B') {
            snapshots.push([document.querySelector('cite')?.textContent, progress(), document.querySelector('footer strong')?.textContent]);
        }
        return get(libraryId, key);
    };
    await run(papers, fetch);
    expect(snapshots).toEqual([['B', ['added', 'current', 'pending'], '2 papers left · 1 saved']]);
});

it('preselects every paper and updates the warning, count and action at the limit and at zero selected', async () => {
    const found = await check();
    const start = vi.fn();
    await view.review(found, () => 1, vi.fn(), start);
    const boxes = document.querySelectorAll<HTMLInputElement>('input');
    const count = () => document.querySelector('footer strong')?.textContent;
    const warning = () => document.querySelector('.allowance-warning')?.textContent;
    expect(count()).toBe('3 of 3 selected');
    expect(warning()).toContain('1 PDF request left through your institution today');
    expect(warning()).toContain(`${LIBRARY_DAILY_LIMIT} PDF requests`);
    expect(warning()).toContain('Failed attempts count');
    expect(warning()).toContain('3 papers for free copies');
    expect(boxes[0].checked).toBe(true);
    const find = buttons().at(-1)!;
    boxes[0].click();
    expect(count()).toBe('0 of 3 selected');
    expect(find.disabled).toBe(true);
    find.click();
    expect(start).not.toHaveBeenCalled();
    boxes[3].click();
    expect(count()).toBe('1 of 3 selected');
    expect(find.textContent).toBe('Find PDF');
    expect(warning()).toBeUndefined();
    expect(boxes[0].indeterminate).toBe(true);
    boxes[2].click();
    expect(warning()).toBeDefined();
    expect(count()).toBe('2 of 3 selected');
    expect(find.textContent).toBe('Find PDFs');
    find.click();
    expect(start).toHaveBeenCalledWith(found.papers.slice(1));
});

it('checks a large batch for free copies with no institution and no warning', async () => {
    items = Array.from({ length: 125 }, (_, i) => paper(String(i)));
    library.connected = () => false;
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(mock.read).toHaveBeenCalledOnce();
    expect(mock.read.mock.calls[0][0]).toHaveLength(125);
    expect(document.querySelectorAll('.paper input:checked')).toHaveLength(125);
    expect(document.querySelector('footer strong')?.textContent).toBe('125 of 125 selected');
    expect(document.querySelector('.allowance-warning')).toBeNull();
    expect(document.body.textContent).not.toContain('institution request');
    expect(mock.download).not.toHaveBeenCalled();
});

it('reflects an exhausted allowance during review and still checks every free source without opening sign-in', async () => {
    let remaining = 3;
    library.remainingToday = () => remaining;
    library.dailyLimitReached = () => remaining === 0;
    const fetch = vi.fn();
    await findMissing(selectedItems(items), fixture, library, fetch);
    expect(document.querySelector('.allowance-warning')).toBeNull();
    expect(document.body.textContent).toContain('then try Example University. You have 3 PDF requests left today');
    remaining = 0;
    window.dispatchEvent(new Event('focus'));
    expect(document.querySelector('.allowance-warning')?.textContent).toContain('Daily limit reached for Example University');
    expect(document.querySelectorAll('.paper input:checked')).toHaveLength(3);
    mock.download.mockResolvedValueOnce({ attachment: pdf('NEW'), accessMethod: 'oa' });
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(mock.download).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
    expect(document.querySelector('.allowance-warning')).toBeNull();
    expect(Array.from(document.querySelectorAll('.paper strong'), el => el?.textContent)).toEqual(['Saved', 'Daily limit reached', 'Daily limit reached']);
    expect(document.body.textContent).toContain('You can try Example University again tomorrow');
    expect(mock.save).toHaveBeenCalledTimes(3);
    expect(mock.save.mock.calls[1][1]).toMatchObject({
        library_outcome: 'daily_limit', library_skipped: true, failure_reason: 'not_found',
    });
});

it('finishes free searches before the library, rechecks allowance and credits only actual saves', async () => {
    const papers = (await check()).papers;
    mock.download.mockResolvedValueOnce({ attachment: null }).mockResolvedValueOnce({ attachment: pdf('NEW'), accessMethod: 'oa' });
    const fetch = vi.fn(async () => {
        expect(mock.download).toHaveBeenCalledTimes(3);
        library.dailyLimitReached = () => true;
        return { status: 'added', downloaded: false };
    });
    await run(papers, fetch);
    expect(fetch).toHaveBeenCalledOnce();
    expect(papers.map(p => p.outcome)).toEqual(['Already attached', 'Saved', 'Daily limit reached']);
    expect(document.querySelector('h1')!.textContent).toBe('1 of 3 PDFs saved');
    expect(mock.save.mock.calls.find(([target]) => target.itemKey === 'A')?.[1].failure_reason).toBe('attachment_present');
    expect(mock.report).not.toHaveBeenCalled();
});

it('uses the allowance at confirmation and distinguishes failed saves from skipped requests', async () => {
    const fetch = vi.fn(async () => {
        library.dailyLimitReached = () => true;
        return { status: 'failed' as const, challenged: false, reason: 'not_saved' };
    });
    library.connected = () => false;
    await findMissing(selectedItems(items), fixture, library, fetch);
    library.connected = () => true;
    library.connectionVersion++;
    window.dispatchEvent(new Event('focus'));
    expect(document.querySelector('.allowance-warning')).not.toBeNull();
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(fetch).toHaveBeenCalledOnce();
    expect(Array.from(document.querySelectorAll('.paper strong'), el => el?.textContent)).toEqual(['Could not save PDF', 'Daily limit reached', 'Daily limit reached']);
    expect(document.body.textContent).toContain('You can try Example University again tomorrow');
});

it('keeps an in-flight save after stop, leaves remaining work cancelled and never starts sign-in', async () => {
    const papers = (await check()).papers;
    mock.download.mockImplementationOnce(async () => {
        controller.abort();
        return { attachment: pdf('SAVED'), accessMethod: 'oa' };
    });
    await run(papers);
    expect(papers.map(p => p.outcome)).toEqual(['Saved', 'Stopped', 'Stopped']);
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.save.mock.calls[0][1]).toMatchObject({ status: 'saved', attachment_key: 'SAVED' });
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('offers a publisher check even if a later free resolver throws', async () => {
    Object.assign(Zotero, { VersionHeader: { getPlainFirefoxUA: vi.fn() }, openInViewer: vi.fn() });
    library.connected = () => false;
    library.selection.publisher = vi.fn().mockResolvedValue(undefined);
    fixture.probe = vi.fn((_site, task) => task());
    mock.download.mockImplementationOnce(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.recordSourceAttempt('doi', 'www.sciencedirect.com', Error('BrowserRequest: challenge'));
        diagnostics.markTimeout();
        throw Error('Resolver timed out');
    });
    const [a] = (await check()).papers;
    await run([a]);
    expect(a.outcome).toBe('Publisher check incomplete');
    expect(library.selection.publisher).toHaveBeenCalledOnce();
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.save.mock.calls[0][1].attempts[0].outcome).toBe('bot_challenge');
});

it('appends a successful retry without overwriting the challenge that preceded a timeout', async () => {
    Object.assign(Zotero, { VersionHeader: { getPlainFirefoxUA: vi.fn() }, openInViewer: vi.fn() });
    library.connected = () => false;
    library.selection.publisher = (run: (browser: object) => Promise<unknown>) => run({});
    fixture.probe = (_site: unknown, task: () => Promise<unknown>) => task();
    mock.download.mockImplementationOnce(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.onAccessMethodStart('doi');
        diagnostics.onBeforeRequest('https://academic.oup.com/article');
        diagnostics.onRequestError(Error('BrowserRequest: challenge'));
        diagnostics.markTimeout();
        throw Error('timeout');
    }).mockImplementationOnce(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.onAccessMethodStart('site_browser');
        diagnostics.onBeforeRequest('https://academic.oup.com/file');
        diagnostics.markSucceeded();
        return { attachment: pdf('NEW'), accessMethod: 'site_browser' };
    });
    await run((await check()).papers.slice(0, 1));
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.save.mock.calls[0][1]).toMatchObject({ status: 'saved', attempts: [
        { access_method: 'doi', outcome: 'bot_challenge' }, { access_method: 'site_browser', outcome: 'ok' },
    ] });
});

it('keeps a free-only batch free if a library connects during the search', async () => {
    library.connected = () => false;
    mock.download.mockImplementationOnce(async () => {
        library.connectionVersion++;
        library.connected = () => true;
        return { attachment: null };
    });
    const papers = (await check()).papers;
    await run(papers);
    expect(papers.map(p => p.outcome)).toEqual(['No PDF found', 'No PDF found', 'No PDF found']);
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('reports save failures separately from misses and sign-in failures', async () => {
    const papers = (await check()).papers;
    const fetch = vi.fn().mockResolvedValueOnce({ status: 'failed', reason: 'not_saved' })
        .mockResolvedValueOnce({ status: 'failed', reason: 'no_pdf' })
        .mockResolvedValueOnce({ status: 'failed', reason: 'needs_sign_in' });
    await run(papers, fetch);
    expect(papers.map(p => p.outcome)).toEqual(['Could not save PDF', 'No PDF found', 'Sign-in needed']);
});

const failed = (reason: string, id = route, skipped = false, detail?: string) => ({
    status: 'failed', failure_reason: reason, library_config_id: id, library_skipped: skipped, library_outcome: reason, library_detail: detail,
    attempts: [{ access_method: 'library', library_config_id: id, outcome: reason, skipped, detail }],
});

it('uses only positive evidence for review defaults and honors manual overrides even at zero allowance', async () => {
    const history = [
        [], [{ status: 'cancelled', attempts: [] }], [failed('no_pdf', 'old')], [failed('no_pdf')],
        [{ status: 'saved', attachment_key: 'GONE', attempts: [] }], [failed('needs_sign_in', route, true)],
        [failed('no_pdf', route, false, 'timed_out')], [failed('daily_limit', route, true)],
        [failed('no_pdf', 'old', false, 'timed_out'), failed('no_pdf')],
    ];
    items = history.map((_, i) => paper(String(i)));
    mock.read.mockResolvedValue(new Map(history.map((rows, i) => ['1-' + i, rows])));
    library.state = () => 'live';
    library.dailyLimitReached = () => true;
    library.remainingToday = () => 0;
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    const boxes = paperBoxes();
    expect(boxes.map(box => box.checked)).toEqual([true, true, true, false, false, true, true, true, false]);
    expect(document.querySelector('footer strong')?.textContent).toBe('6 of 9 selected');
    expect(document.body.textContent).toContain('New access through Example University');
    expect(document.body.textContent).toContain('Access through Example University available again');
    expect(document.body.textContent).toContain('temporary problem');
    expect(document.body.textContent).toContain('Previously saved');
    expect(document.body.textContent).not.toContain('daily_limit');
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
    const all = document.querySelector<HTMLInputElement>('aside input')!;
    all.click();
    all.click();
    boxes[4].click();
    window.dispatchEvent(new Event('focus'));
    expect(document.querySelector('footer strong')?.textContent).toBe('1 of 9 selected');
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(mock.save).toHaveBeenCalledOnce());
    expect(mock.save.mock.calls[0][0].itemKey).toBe('4');
});

it('suggests a cleared daily gate without assuming sign-in has also cleared', async () => {
    const skipped = (outcome: string) => [{
        status: 'failed', library_skipped: true, library_outcome: outcome, failure_reason: 'not_found',
        attempts: [{ access_method: 'library', library_config_id: route, outcome, skipped: true }],
    }];
    mock.read.mockResolvedValue(new Map([['1-A', skipped('daily_limit')], ['1-B', skipped('needs_sign_in')]]));
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    const rows = document.querySelectorAll('.paper');
    expect(rows[0].textContent).toContain('available again');
    expect(rows[1].textContent).not.toContain('available again');
    expect(document.querySelectorAll('.paper input:checked')).toHaveLength(3);
});

it('leaves a settled free miss unchecked without treating an inconclusive search as exhausted', async () => {
    library.connected = () => false;
    const free = (failure_reason: string) => [{ status: 'failed', failure_reason, attempts: [{ access_method: 'doi', outcome: failure_reason }] }];
    const mixed = { ...free('no_pdf')[0], library_outcome: 'no_pdf', library_config_id: route,
        attempts: [...free('not_found')[0].attempts, { access_method: 'library', library_config_id: route, outcome: 'no_pdf' }] };
    mock.read.mockResolvedValue(new Map([['1-A', free('no_pdf_found')], ['1-B', free('error')], ['1-C', [mixed]]]));
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(document.querySelector('footer strong')?.textContent).toBe('1 of 3 selected');
    expect(document.querySelector('.paper')?.textContent).toContain('No PDF found last time');
});

it('keeps the full selection when local history is unavailable', async () => {
    mock.read.mockRejectedValue(new Error('offline'));
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(document.querySelectorAll('.paper input:checked')).toHaveLength(3);
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
});

const failLibrary = vi.fn(async (history) => {
    const step = history.library(library);
    step.hooks.onRequest();
    step.record({ status: 'failed', reason: 'no_pdf', host: null });
    return { status: 'failed', reason: 'no_pdf' };
});

it('retains a free timeout independently of a subsequent library miss and ignores truncated older trails', async () => {
    mock.download.mockImplementationOnce(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.recordSourceAttempt('doi', 'example.org', { status: 404 });
        diagnostics.markTimeout();
        throw Error('timeout');
    });
    await run((await check()).papers.slice(0, 1), failLibrary);
    const row = mock.save.mock.calls[0][1];
    expect(row).toMatchObject({ free_failure: 'timeout', failure_reason: 'no_pdf' });
    library.connected = () => false;
    mock.read.mockResolvedValue(new Map([
        ['1-A', [row]], ['1-B', [{ ...row, free_failure: undefined, attempts_truncated: true }]],
    ]));
    document.getElementById('pdf-selection')!.replaceChildren();
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(document.querySelector('footer strong')?.textContent).toBe('3 of 3 selected');
    expect(document.querySelector('.paper')?.textContent).toContain('temporary problem');
});

it.each([true, false])('records one local search across both phases with a matching chat open = %s', async open => {
    const action = { action_type: 'import_item', status: 'applied', id: 'known', result_data: { library_ref: 'u', zotero_key: 'A' } };
    const list = vi.fn(() => open ? [{ sessionId: 'session' }] : []);
    Object.assign(Zotero.Beaver, { agentRuns: { list, portOf: () => ({ get: () => [action] }) } });
    const [a] = (await check()).papers;
    await run([a], failLibrary);
    expect(list).not.toHaveBeenCalled();
    expect(mock.save).toHaveBeenCalledOnce();
    const [target, result] = mock.save.mock.calls[0];
    expect(target.itemKey).toBe('A');
    expect(result).toMatchObject({ trigger: 'manual', status: 'failed', library_config_id: route,
        attempts: [{ access_method: 'doi', outcome: 'not_found' }, { access_method: 'library', outcome: 'no_pdf' }] });
    expect(result).not.toHaveProperty('action_id');
    expect(mock.report).not.toHaveBeenCalled();
    expect(mock.resolved).not.toHaveBeenCalled();
});

it('preserves a failed menu attempt through B across SQLite reopen for the import card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'menu-history-'));
    const path = join(dir, 'beaver.sqlite');
    let db = new MockDBConnection(path);
    try {
        const store = new BeaverDB(db).pdfHistory;
        await store.init();
        expect(await store.hasHistory(1, 1)).toBe(false);
        mock.save.mockImplementation((target, row) => store.save(target, row));
        const [a] = (await check()).papers;
        await run([a], failLibrary);
        await mock.save.mock.results[0].value;
        await db.closeDatabase();
        db = new MockDBConnection(path);
        const reopened = new BeaverDB(db).pdfHistory;
        expect(await reopened.hasHistory(1, 1)).toBe(true);
        expect(await reopened.hasHistory(1, 2)).toBe(false);
        expect(await reopened.hasHistory(2, 1)).toBe(false);
        const rows = (await reopened.read([a], 1)).get('1-A');
        expect(rows).toHaveLength(1);
        expect(triedLocally(rows, route)).toBe(true);
        expect(triedLocally(rows, 'another')).toBe(false);
        mock.read.mockImplementation(reopened.read.bind(reopened));
        const { service, refs } = cardFixture();
        await getCardPdfs('card', refs, service, library);
        expect(document.querySelector('footer strong')?.textContent).toBe('2 of 3 selected');
        expect(document.querySelector('.paper')?.textContent).toContain('No PDF found last time');
        expect(document.querySelector<HTMLInputElement>('.paper input')?.checked).toBe(false);
        expect(service.job('card')).toBeNull();
        expect(mock.report).not.toHaveBeenCalled();
    } finally {
        await db.closeDatabase();
        rmSync(dir, { recursive: true });
    }
});

it('stops while queued without waiting on or closing a different sign-in', async () => {
    const papers = (await check()).papers;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    library.useSelectionPanel = vi.fn(task => gate.then(task));
    const fetch = vi.fn();
    const pending = run(papers, fetch);
    await vi.waitFor(() => expect(library.useSelectionPanel).toHaveBeenCalledOnce());
    controller.abort();
    await pending;
    expect(papers.map(p => p.outcome)).toEqual(['Stopped', 'Stopped', 'Stopped']);
    expect(mock.save).toHaveBeenCalledTimes(3);
    for (const [, row] of mock.save.mock.calls) {
        expect(row).toMatchObject({ status: 'cancelled', attempts: [{ access_method: 'doi', outcome: 'not_found' }] });
        expect(row.library_outcome).toBeUndefined();
    }
    release();
    await gate;
    expect(fetch).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('drops delayed results when the account changes during a search', async () => {
    const papers = (await check()).papers;
    mock.download.mockImplementationOnce(async () => { generation++; return { attachment: null }; });
    await run(papers);
    expect(mock.download).toHaveBeenCalledOnce();
    expect(mock.save).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('keeps an unrelated sign-in window and identifies unattempted fallbacks', async () => {
    const papers = (await check()).papers;
    library.useSelectionPanel = async () => {};
    await run(papers);
    expect(papers.map(p => p.outcome)).toEqual(['Institution busy', 'Institution busy', 'Institution busy']);
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('records only the free attempts on papers left waiting after a library timeout', async () => {
    const papers = (await check()).papers;
    const hold = new AbortController();
    library.openWindow = () => ({ window: { keepOpen: vi.fn(), close: vi.fn(), signal: hold.signal } });
    library.signInTimedOut = () => false;
    await run(papers, vi.fn(async () => {
        hold.abort();
        return { status: 'failed' };
    }));
    expect(papers.map(p => p.outcome)).toEqual(['Timed out', 'Institution not tried', 'Institution not tried']);
    expect(mock.report).not.toHaveBeenCalled();
    expect(mock.save).toHaveBeenCalledTimes(3);
    expect(mock.save.mock.calls[1][1]).toMatchObject({ status: 'cancelled', attempts: [{ access_method: 'doi' }] });
});

it.each([
    ['not_enabled', 'Institution link disabled'],
    ['closed', 'Institution unavailable'],
])('distinguishes a refused sign-in from a replaced institution (%s)', async (outcome, reason) => {
    const papers = (await check()).papers;
    library.kind = () => 'openathens';
    library.state = () => 'unknown';
    library.signInLink = () => 'https://example.edu';
    library.signInHere = async () => {
        library.connected = () => false;
        if (outcome === 'closed') library.connectionVersion++;
        return { outcome, window: null };
    };
    await run(papers);
    expect(papers.map(p => p.outcome)).toEqual([reason, reason, reason]);
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('tries papers through their own links when the sign-in\'s test publisher is down', async () => {
    const papers = (await check()).papers;
    library.kind = () => 'openathens';
    library.state = () => 'unknown';
    library.signInLink = () => 'https://example.edu';
    library.signInHere = vi.fn(async () => ({ outcome: 'publisher_down', window: null }));
    const fetch = vi.fn(async () => ({ status: 'added', downloaded: true }));
    await run(papers, fetch);
    expect(library.signInHere).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(papers.length);
});

it('leads with saved files, keeps attempted failures visible and expands cancelled work last', async () => {
    items = Array.from({ length: 175 }, (_, i) => paper(String(i)));
    const { papers } = await check();
    for (const paper of papers) paper.outcome = 'Stopped';
    papers[0].freeResult = 'No free copy found';
    papers[150].outcome = 'Search failed';
    for (const paper of papers.slice(-4)) paper.outcome = 'Saved';
    view.results(papers, 4);
    expect(document.querySelector('h1')!.textContent).toBe('4 of 175 PDFs saved');
    expect(Array.from(document.querySelectorAll('section > .paper strong'), n => n?.textContent))
        .toEqual(['Saved', 'Saved', 'Saved', 'Saved', 'Search failed']);
    const group = document.querySelector('details')!;
    expect(group.open).toBe(false);
    expect(group.querySelector('summary')!.textContent).toBe('170 stopped');
    group.querySelector('summary')!.click();
    expect(group.open).toBe(true);
    expect(group.querySelectorAll('.paper')).toHaveLength(170);
    expect(group.querySelector('.paper')!.textContent).toContain('No free copy found');
});

it('reveals the exact saved file and refuses to follow a stale or moved attachment', async () => {
    const selectItem = vi.fn();
    const file = { ...pdf('SAVED'), parentKey: 'A', id: 71 };
    items.push(file);
    Object.assign(Zotero, { getMainWindow: () => ({ ZoteroPane: { selectItem }, focus: vi.fn() }) });
    mock.download.mockResolvedValueOnce({ attachment: file, accessMethod: 'oa' });
    await findMissing(selectedItems(items.slice(0, 1)), fixture, library, vi.fn());
    const link = () => document.querySelector<HTMLButtonElement>('button.reveal')!;
    await vi.waitFor(() => expect(link()?.textContent).toBe('Show in Zotero'));
    Zotero.Beaver.searchableLibraryIds = [];
    link().click();
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(71));
    file.parentKey = 'C';
    link().click();
    await vi.waitFor(() => expect(link().disabled).toBe(true));
    expect(selectItem).toHaveBeenCalledOnce();
});

function cardFixture() {
    document.getElementById('pdf-selection')!.replaceChildren();
    const fetchLibrary = vi.fn().mockResolvedValue({ status: 'failed', reason: 'no_pdf', challenged: false });
    const checkUrl = vi.fn<PdfRecoveryDeps['checkUrl']>(async () => 'https://example.org');
    const finishFetch = vi.fn();
    Object.assign(library, {
        name: () => 'University', expect: vi.fn(), unexpect: vi.fn(), closeWindow: vi.fn(),
        exclusive: vi.fn(() => { throw Error('nested queue'); }),
    });
    const deps: PdfRecoveryDeps = {
        generation: () => generation, fetchLibrary, checkUrl, finishFetch, libraryLimited: vi.fn(),
        openCheck: vi.fn(), fetch: vi.fn(), publish: vi.fn(), library, delay: vi.fn(), now: Date.now,
        getPdfs: (key, items, recovery) => getCardPdfs(key, items, recovery, library),
    };
    const service = new InstancePdfRecovery(deps);
    const refs = items.map(({ key }) => ({ libraryId: 1, itemKey: key, actionId: 'import-' + key, siteHost: 'library' }));
    return { service, refs, fetchLibrary, checkUrl, finishFetch, deps };
}

it('reviews the import batch before any job or reporting, then runs only checked references with original action ids', async () => {
    const { service, refs, fetchLibrary, checkUrl } = cardFixture();
    service.getPdfs('card', refs);
    await vi.waitFor(() => expect(document.querySelector('footer strong')?.textContent).toBe('3 of 3 selected'));
    expect(service.job('card')).toBeNull();
    expect(checkUrl).not.toHaveBeenCalled();
    expect(mock.save).not.toHaveBeenCalled();
    expect(document.querySelector('.allowance-warning')?.textContent).toContain('1 PDF request left through University today');
    const boxes = document.querySelectorAll<HTMLInputElement>('.paper input');
    boxes[0].click();
    boxes[2].click();
    expect(document.querySelector('.allowance-warning')).toBeNull();
    fetchLibrary.mockResolvedValueOnce({ status: 'added', attachmentKey: 'FILE', downloaded: true });
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(fetchLibrary).toHaveBeenCalledOnce();
    expect(fetchLibrary.mock.calls[0][0]).toMatchObject({ itemKey: 'B', actionId: 'import-B' });
    expect(service.job('card')?.items).toMatchObject([{ itemKey: 'B', state: 'added' }]);
    expect(document.querySelector('.reveal')?.textContent).toBe('Show in Zotero');
    expect(library.exclusive).not.toHaveBeenCalled();
    expect(mock.download).not.toHaveBeenCalled();
});

it('suggests import retries from local history and runs only the final selection', async () => {
    items.push(paper('D'), paper('E'));
    const { service, refs, fetchLibrary } = cardFixture();
    library.state = () => 'live';
    mock.read.mockResolvedValue(new Map([
        ['1-A', [failed('no_pdf')]],
        ['1-B', [failed('no_pdf', route, false, 'timed_out')]],
        ['1-C', [failed('no_pdf', 'other')]],
        ['1-D', [failed('needs_sign_in', route, true)]],
        ['1-E', [{ status: 'saved', attachment_key: 'GONE', attempts: [] }]],
    ]));
    await getCardPdfs('card', refs, service, library);
    const boxes = paperBoxes();
    expect(boxes.map(box => box.checked)).toEqual([false, true, true, true, false]);
    expect(document.body.textContent).toContain('New access through University');
    expect(document.body.textContent).toContain('Access through University available again');
    expect(fetchLibrary).not.toHaveBeenCalled();
    boxes[0].click();
    boxes[1].click();
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(fetchLibrary.mock.calls.map(([item]) => item.actionId)).toEqual(['import-A', 'import-C', 'import-D']);
});

it('keeps publisher copies selected after a library miss, including with a library fallback', async () => {
    const { service, refs } = cardFixture();
    const publisher = 'www.sciencedirect.com';
    mock.read.mockResolvedValue(new Map(refs.map(ref => ['1-' + ref.itemKey, [failed('no_pdf')]])));
    await getCardPdfs('card', [
        { ...refs[0], siteHost: publisher },
        refs[1],
        { ...refs[2], siteHost: publisher, fallbacks: [{ siteHost: 'library' }] },
    ], service, library);
    expect(paperBoxes().map(box => box.checked)).toEqual([true, false, true]);
    // Both may still need the institution, which has one request left.
    expect(document.querySelector('.allowance-warning')?.textContent).toContain('1 PDF request left');
});

it('keeps publisher checks available after a free miss and honors choices when an institution connects', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    library.connected = () => false;
    library.openLibrarySettings = vi.fn();
    const host = 'www.sciencedirect.com';
    const miss = { status: 'failed', failure_reason: 'no_pdf_found', attempts: [{ access_method: 'doi', outcome: 'not_found' }] };
    mock.read.mockResolvedValue(new Map([['1-A', [miss]], ['1-B', [miss]]]));
    (service as any).openUntil.set(host, Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false });
    await getCardPdfs('card', refs.slice(0, 2).map(ref => ({ ...ref, siteHost: host })), service, library);
    expect(paperBoxes().map(box => box.checked)).toEqual([true, true]);
    paperBoxes()[1].click();
    buttons().find(b => b.textContent === 'Connect your institution')!.click();
    expect(library.openLibrarySettings).toHaveBeenCalledOnce();
    library.connected = () => true;
    library.connectionVersion++;
    window.dispatchEvent(new Event('focus'));
    expect(paperBoxes().map(box => box.checked)).toEqual([true, false]);
    expect(document.body.textContent).not.toContain('No PDF found last time');
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(fetchLibrary).toHaveBeenCalledOnce());
    expect(deps.fetch).toHaveBeenCalledOnce();
    expect(fetchLibrary.mock.calls[0][0].itemKey).toBe('A');
});

it('searches a free copy first, then the connected institution, and fills the bar from the left', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    library.remainingToday = () => 9;
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    refs[2].siteHost = 'www.sciencedirect.com';
    const seen: unknown[] = [];
    const record = (key: string) => seen.push([key, ...progress()]);
    vi.mocked(deps.fetch).mockImplementation(async item => {
        record(item.itemKey);
        return { status: 'failed', challenged: false };
    });
    fetchLibrary.mockImplementation(async item => {
        record(item.itemKey);
        return { status: 'added', attachmentKey: 'FILE', downloaded: true };
    });
    await getCardPdfs('card', refs, service, library);
    expect(document.querySelector('.review-allowance')?.textContent)
        .toBe('Beaver will check 1 paper for free copies first, then try University if needed. 2 papers need access through University. You have 9 PDF requests left today.');
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('3 of 3 PDFs saved'));
    expect(seen).toEqual([
        ['C', 'current', 'pending', 'pending'],
        ['A', 'current', 'pending', 'pending'],
        ['B', 'added', 'current', 'pending'],
        ['C', 'added', 'added', 'current'],
    ]);
});

it('does not spend an institution request on a free PDF that could not be saved, even after another free site', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    (service as any).openUntil.set('papers.ssrn.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValueOnce({ status: 'failed', challenged: false, reason: 'not_saved' })
        .mockResolvedValueOnce({ status: 'failed', challenged: false, reason: 'no_pdf' });
    await getCardPdfs('card', [
        { ...refs[0], siteHost: 'www.sciencedirect.com', fallbacks: [{ siteHost: 'papers.ssrn.com' }] },
    ], service, library);
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    expect(fetchLibrary).not.toHaveBeenCalled();
});

it('does not ask the institution again for a free paper it already ruled out', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false, reason: 'no_pdf' });
    library.remainingToday = () => 9;
    items.push(paper('D'), paper('E'));
    // B timed out, C met a sign-in loop, D failed without a reason and E at the limit: another try may still work.
    library.snapshot = () => ({
        outcomes: { '1-A': 'no_pdf', '1-B': 'no_pdf', '1-C': 'sign_in_failed', '1-D': 'no_pdf', '1-E': 'daily_limit' },
        details: { '1-A': 'not_provided', '1-B': 'timed_out' },
    });
    await getCardPdfs('card', items.map(({ key }) => ({ ...refs[0], itemKey: key })).map(ref => ({ ...ref, siteHost: 'www.sciencedirect.com' })), service, library);
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(deps.fetch).toHaveBeenCalledTimes(5);
    expect(fetchLibrary.mock.calls.map(([item]) => item.itemKey)).toEqual(['B', 'C', 'D', 'E']);
});

it('does not send a free paper without a DOI to the connected institution', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false });
    items[0] = paper('A', { DOI: '' });
    await getCardPdfs('card', [{ ...refs[0], siteHost: 'www.sciencedirect.com' }], service, library);
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(deps.fetch).toHaveBeenCalledOnce();
    expect(fetchLibrary).not.toHaveBeenCalled();
});

it('keeps manual choices by item and refreshes untouched defaults when Check again recovers a skipped paper', async () => {
    items.push(paper('D'));
    const { service, refs } = cardFixture();
    const get = Zotero.Items.getByLibraryAndKeyAsync;
    Zotero.Items.getByLibraryAndKeyAsync = vi.fn(get).mockRejectedValueOnce(Error('busy'));
    const history = new Map<string, unknown[]>([['1-B', [failed('no_pdf')]]]);
    mock.read.mockResolvedValue(history);
    await getCardPdfs('card', refs, service, library);
    expect(paperBoxes().map(box => box.checked)).toEqual([false, true, true]);
    paperBoxes()[0].click();
    paperBoxes()[1].click();
    history.set('1-D', [{ status: 'saved', attachment_key: 'GONE', attempts: [] }]);
    buttons().find(b => b.textContent === 'Check again')!.click();
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(4));
    expect(document.body.textContent).toContain('Previously saved PDF is missing');
    expect(paperBoxes().map(box => box.checked)).toEqual([true, true, false, false]);
    expect(service.job('card')).toBeNull();
});

it('refreshes untouched menu choices on Check again after connecting, even when another box was toggled twice', async () => {
    library.connected = () => false;
    items[0].getAttachments = () => [0];
    const miss = { status: 'failed', failure_reason: 'no_pdf_found', attempts: [{ access_method: 'doi', outcome: 'not_found' }] };
    mock.read.mockResolvedValue(new Map([['1-B', [miss]], ['1-C', [miss]]]));
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(paperBoxes().map(box => box.checked)).toEqual([false, false]);
    paperBoxes()[1].click();
    paperBoxes()[1].click();
    library.connected = () => true;
    window.dispatchEvent(new Event('focus'));
    expect(paperBoxes().map(box => box.checked)).toEqual([false, false]);
    items[0].getAttachments = () => [];
    buttons().find(b => b.textContent === 'Check again')!.click();
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(3));
    expect(document.body.textContent).toContain('New access through Example University');
    expect(paperBoxes().map(box => box.checked)).toEqual([true, true, false]);
});

it('applies Select all to every visible paper but leaves newly eligible papers to their defaults', async () => {
    items[0].getAttachments = () => [0];
    const history = new Map([['1-A', [failed('no_pdf')]], ['1-B', [failed('no_pdf')]]]);
    mock.read.mockResolvedValue(history);
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(paperBoxes().map(box => box.checked)).toEqual([false, true]);
    document.querySelector<HTMLInputElement>('aside input')!.click();
    history.set('1-C', [failed('no_pdf')]);
    items[0].getAttachments = () => [];
    buttons().find(b => b.textContent === 'Check again')!.click();
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(3));
    expect(paperBoxes().map(box => box.checked)).toEqual([false, true, true]);
});

it('keeps import batch intent when one paper remains, and cancelling review starts nothing', async () => {
    const { service, refs, checkUrl, finishFetch } = cardFixture();
    mock.read.mockRejectedValue(new Error('offline'));
    items[1].deleted = true;
    items[2].deleted = true;
    await getCardPdfs('card', refs, service, library);
    expect(document.querySelector('footer strong')?.textContent).toBe('1 of 1 selected');
    buttons().at(-2)!.click();
    expect(library.selection.close).toHaveBeenCalledOnce();
    expect(checkUrl).not.toHaveBeenCalled();
    expect(finishFetch).not.toHaveBeenCalled();
    expect(service.job('card')).toBeNull();
});

it('runs an explicit single card request directly and skips sign-in when the last allowance is gone', async () => {
    const { service, refs, fetchLibrary, deps } = cardFixture();
    library.dailyLimitReached = () => true;
    await getCardPdfs('card', refs.slice(0, 1), service, library);
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Daily limit reached'));
    expect(fetchLibrary).not.toHaveBeenCalled();
    expect(deps.libraryLimited).toHaveBeenCalledWith(expect.objectContaining({ actionId: 'import-A' }));
    expect(mock.read).not.toHaveBeenCalled();
    expect(library.openWindow).not.toHaveBeenCalled();
});

it('keeps earlier saves and a committed in-flight attachment when the user stops an import batch', async () => {
    const { service, refs, fetchLibrary } = cardFixture();
    let active: unknown;
    fetchLibrary.mockResolvedValueOnce({ status: 'added', attachmentKey: 'FILE1', downloaded: true })
        .mockImplementationOnce(async (_item, signal) => {
            active = [progress(), document.querySelector('cite')?.textContent,
                document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')];
            buttons().at(-1)!.click();
            expect(signal.aborted).toBe(true);
            return { status: 'added', attachmentKey: 'FILE2', downloaded: true };
        });
    await getCardPdfs('card', refs, service, library);
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('2 of 3 PDFs saved'));
    expect(service.job('card')?.phase).toBe('cancelled');
    expect(document.querySelector('summary')?.textContent).toBe('1 stopped');
    expect(fetchLibrary).toHaveBeenCalledTimes(2);
    expect(active).toEqual([['added', 'current', 'pending'], 'B', '1']);
});

it('keeps URL-only publisher candidates without counting them against the library allowance', async () => {
    const { service, refs } = cardFixture();
    items[0] = paper('A', { DOI: '' });
    refs[0].siteHost = 'www.sciencedirect.com';
    await getCardPdfs('card', refs.slice(0, 2), service, library);
    expect(document.querySelector('footer strong')?.textContent).toBe('2 of 2 selected');
    expect(document.querySelector('.allowance-warning')).toBeNull();
});

it.each(['busy', 'stop'])('releases the sign-in hold when library admission ends before the job runs (%s)', async mode => {
    const { service, refs, fetchLibrary } = cardFixture();
    const held = Symbol();
    Object.assign(library, {
        kind: () => 'ezproxy', holdForSignIn: vi.fn(() => held), releaseSignIn: vi.fn(),
        useSelectionPanel: vi.fn(() => mode === 'stop' ? new Promise<void>(() => {}) : Promise.resolve()),
    });
    await getCardPdfs('card', refs, service, library);
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(library.useSelectionPanel).toHaveBeenCalledOnce());
    if (mode === 'stop') buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(library.releaseSignIn).toHaveBeenCalledWith(held);
    expect(fetchLibrary).not.toHaveBeenCalled();
    expect(document.querySelector('.paper strong')?.textContent).toBe(mode === 'busy' ? 'University busy' : 'Stopped');
});

it('tries the publisher first and finds an intervening attachment before using the institution', async () => {
    const { service, refs, checkUrl, fetchLibrary, deps } = cardFixture();
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false });
    checkUrl.mockResolvedValueOnce({ attachmentKey: 'FILE' });
    await getCardPdfs('card', [{ ...refs[0], fallbacks: [{ siteHost: 'www.sciencedirect.com' }] }], service, library);
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('PDF already attached'));
    expect(service.job('card')?.items[0].attachmentKey).toBe('FILE');
    expect(deps.fetch).toHaveBeenCalledOnce();
    expect(fetchLibrary).not.toHaveBeenCalled();
});

it('saves independent papers before sign-in and retries only the timed-out paper with import attribution', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'added', attachmentKey: 'FILE', created: true, downloaded: true });
    Object.assign(library, {
        kind: () => 'ezproxy', holdForSignIn: vi.fn(), signInLink: () => 'https://example.org',
        signInHere: vi.fn(async () => ({ outcome: 'timed_out', window: null })),
    });
    refs[1].siteHost = 'www.sciencedirect.com';
    await getCardPdfs('card', refs.slice(0, 2), service, library);
    expect(document.querySelector('.review-allowance')?.textContent).toContain('1 paper needs access through University.');
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(deps.fetch).toHaveBeenCalledBefore(library.signInHere);
    expect(library.selection.completed).toHaveBeenCalledWith(1, 2, true);
    expect([...document.querySelectorAll('.paper strong')].map(node => node?.textContent)).toEqual(['Saved', 'Sign-in timed out']);
    buttons().find(b => b.textContent === 'Review retries (1)')!.click();
    await vi.waitFor(() => expect(document.querySelector('footer strong')?.textContent).toBe('1 of 1 selected'));
    expect(mock.read).toHaveBeenCalledOnce();
    expect(fetchLibrary).not.toHaveBeenCalled();
    library.state = () => 'live';
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(fetchLibrary).toHaveBeenCalledOnce());
    expect(fetchLibrary.mock.calls[0][0]).toMatchObject({ itemKey: 'A', actionId: 'import-A' });
    expect(deps.fetch).toHaveBeenCalledOnce();
});

it('does not blame the items if the institution disconnects during review', async () => {
    const { service, refs, fetchLibrary } = cardFixture();
    await getCardPdfs('card', refs, service, library);
    library.connected = () => false;
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(document.querySelector('.paper strong')?.textContent).toBe('University unavailable');
    expect(fetchLibrary).not.toHaveBeenCalled();
});

it('stops before a prior job finishes and never starts the cancelled card later', async () => {
    const { service, refs, checkUrl } = cardFixture();
    let release!: () => void;
    const hold = service.runSelection(() => new Promise(resolve => { release = resolve; }));
    await getCardPdfs('card', refs, service, library);
    buttons().at(-1)!.click();
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(document.querySelector('summary')?.textContent).toBe('3 stopped'));
    release();
    await hold;
    await service.runSelection(async () => {});
    expect(checkUrl).not.toHaveBeenCalled();
});

it('shows each skipped item when nothing is eligible and rechecks a corrected DOI', async () => {
    library.connected = () => false;
    items = [paper('No identifier', { DOI: '' })];
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(document.querySelector('h1')?.textContent).toBe('This paper needs a valid DOI');
    expect(document.querySelector('details')).toBeNull();
    expect(document.querySelector('.skip-item b')?.textContent).toBe('No identifier');
    expect(document.body.textContent).not.toContain('No valid DOI');
    const selectItem = vi.fn();
    items[0].id = 43;
    Object.assign(Zotero, { getMainWindow: () => ({ ZoteroPane: { selectItem }, focus: vi.fn() }) });
    document.querySelector<HTMLButtonElement>('.skip-item .reveal')!.click();
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(43));
    expect(mock.download).not.toHaveBeenCalled();
    Object.assign(items[0], paper('No identifier', { DOI: '10.1234/valid' }));
    buttons().find(b => b.textContent === 'Check again')!.click();
    await vi.waitFor(() => expect(mock.download).toHaveBeenCalledOnce());
});

it('opens institution setup and keeps the choices while refreshing the allowance', async () => {
    library.connected = () => false;
    library.openLibrarySettings = vi.fn();
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    document.querySelector<HTMLInputElement>('.paper input')!.click();
    expect(document.querySelector('.review-allowance')?.textContent).toContain('Beaver will look for free copies.');
    buttons().find(b => b.textContent === 'Connect your institution')!.click();
    expect(library.openLibrarySettings).toHaveBeenCalledOnce();
    library.connected = () => true;
    window.dispatchEvent(new Event('focus'));
    expect(document.querySelector('.allowance-warning')?.textContent).toContain('2 papers for free copies first');
    expect(document.querySelectorAll('.paper input:checked')).toHaveLength(2);
    expect(document.querySelector('.allowance-warning details')?.hasAttribute('open')).toBe(false);
    expect(mock.download).not.toHaveBeenCalled();
});

it('keeps a stopped single paper visible, reveals its parent and rechecks before a manual retry', async () => {
    const selectItem = vi.fn();
    Object.assign(Zotero, { getMainWindow: () => ({ ZoteroPane: { selectItem }, focus: vi.fn() }) });
    items[0].id = 42;
    mock.download.mockImplementationOnce(async () => {
        buttons().at(-1)!.click();
        return { attachment: null };
    });
    await findMissing(selectedItems([items[0]]), fixture, library, vi.fn());
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Search stopped'));
    expect(document.querySelector('details')).toBeNull();
    expect(document.querySelector('.paper b')?.textContent).toBe('A');
    buttons().find(b => b.textContent === 'Show in Zotero')!.click();
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(42));
    expect(library.selection.completed).not.toHaveBeenCalled();
    files = [pdf('ALREADY')];
    items[0].getAttachments = () => [0];
    buttons().find(b => b.textContent === 'Try again')!.click();
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('This paper already has an attachment'));
    expect(mock.download).toHaveBeenCalledOnce();
    expect(mock.report).not.toHaveBeenCalled();
});

it.each([
    ['doi_lookup_failed', 'DOI lookup failed'], ['no_direct_link', 'No institution link for this publisher'],
    ['not_saved', 'Could not save PDF'], ['timed_out', 'Timed out'], ['no_pdf_link', 'No PDF found'],
    ['publisher_sign_in', 'Publisher sign-in page'], ['other_article', 'Led to another paper'],
    ['off_publisher', 'Outside publisher’s site'], ['publisher_page', 'Reached publisher’s site'],
    ['page_unverified', 'Article not confirmed'], ['page_not_loaded', 'Page failed to load'],
    ['not_article', 'No PDF from library'], ['pdf_link_refused', 'Download blocked'],
    ['pdf_link_no_answer', 'Download failed'],
])('keeps %s distinct from a completed search', (detail, expected) => {
    expect(libraryResult({ status: 'failed', reason: 'no_pdf', challenged: false, detail })).toBe(expected);
});

it('matches progress to the free pass, including while queued for the institution', async () => {
    const snapshots: string[][] = [];
    const bars: string[][] = [];
    const record = () => {
        const bar = document.querySelector('[role=progressbar]')!;
        snapshots.push([bar.getAttribute('aria-valuenow')!, document.querySelector('footer strong')!.textContent!]);
        bars.push(progress());
    };
    mock.download.mockImplementation(async () => { record(); return { attachment: null }; });
    library.useSelectionPanel = async () => { record(); };
    await run((await check()).papers);
    expect(snapshots).toEqual([0, 1, 2, 3].map(n => [String(n), `${n} of 3 checked · 0 saved`]));
    expect(bars).toEqual([['current', 'pending', 'pending'], ['checked', 'current', 'pending'],
        ['checked', 'checked', 'current'], ['checked', 'checked', 'checked']]);
});

it.each(['single', 'batch'])('uses a newly connected institution when retrying a stopped %s publisher search', async intent => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    library.connected = () => false;
    (service as any).openUntil.set('www.sciencedirect.com', Infinity);
    refs[0].siteHost = 'www.sciencedirect.com';
    vi.mocked(deps.fetch).mockImplementationOnce(async () => {
        buttons().at(-1)!.click();
        return { status: 'failed', challenged: false };
    }).mockResolvedValue({ status: 'failed', challenged: false });
    const batch = intent === 'batch';
    await getCardPdfs('card', refs.slice(0, batch ? 2 : 1), service, library);
    if (batch) {
        document.querySelectorAll<HTMLInputElement>('.paper input')[1].click();
        buttons().at(-1)!.click();
    }
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Search stopped'));
    const retry = buttons().find(b => b.textContent === (batch ? 'Review retries (1)' : 'Try again'))!;
    if (batch) {
        retry.click();
        await vi.waitFor(() => expect(document.querySelector('.review-allowance button')?.textContent).toBe('Connect your institution'));
    }
    library.connected = () => true;
    library.connectionVersion++;
    if (batch) {
        window.dispatchEvent(new Event('focus'));
        expect(document.querySelector('.review-allowance')?.textContent).toContain('1 PDF request left today');
        buttons().at(-1)!.click();
    } else retry.click();
    await vi.waitFor(() => expect(fetchLibrary).toHaveBeenCalledOnce());
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    expect(fetchLibrary.mock.calls[0][0]).toMatchObject({ itemKey: 'A', actionId: 'import-A' });
});

it('continues with independent institution papers after an incomplete publisher fallback', async () => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    (service as any).openUntil.set('papers.ssrn.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false, reason: 'no_pdf' });
    library.selection.openPublisher = vi.fn();
    const closed = new AbortController();
    closed.abort();
    const open = vi.spyOn(checks, 'openCheckWindow').mockReturnValue({
        signal: closed.signal, close: vi.fn(),
    } as unknown as checks.CheckWindow);
    try {
        await getCardPdfs('card', [
            { ...refs[0], siteHost: 'papers.ssrn.com', fallbacks: [{ siteHost: 'www.sciencedirect.com' }] },
            refs[1],
        ], service, library);
        buttons().at(-1)!.click();
        await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
        expect(open).toHaveBeenCalledOnce();
        expect(fetchLibrary).toHaveBeenCalledOnce();
        expect(fetchLibrary.mock.calls[0][0].itemKey).toBe('B');
        expect([...document.querySelectorAll('.paper strong')].map(node => node?.textContent))
            .toEqual(['Publisher check incomplete', 'No PDF found']);
    } finally {
        open.mockRestore();
    }
});

it('keeps actionable checks ahead of secondary failure details', () => {
    expect(libraryResult({ status: 'failed', reason: 'needs_check', challenged: true, detail: 'not_set_up' }))
        .toBe('Publisher check needed');
    expect(libraryResult({ status: 'failed', reason: 'needs_sign_in', challenged: false, detail: 'timed_out' }))
        .toBe('Sign-in needed');
});

it('shows all skipped titles in a large ineligible selection', async () => {
    items = Array.from({ length: 211 }, (_, i) => paper(String(i), { DOI: '' }));
    await view.review(await check(), () => null, vi.fn(), vi.fn());
    expect(document.querySelectorAll('details[open] .skip-item')).toHaveLength(items.length);
    expect(document.querySelector('.skip-item:last-child b')?.textContent).toBe('210');
    expect(mock.download).not.toHaveBeenCalled();
});

it('reports a blocked download when no publisher check can be offered', async () => {
    library.connected = () => false;
    mock.download.mockImplementationOnce(async (_item, _sources, _signal, _guard, diagnostics) => {
        diagnostics.recordSourceAttempt('doi', 'unlisted.example.org', Error('BrowserRequest: challenge'));
        return { attachment: null };
    });
    const [a] = (await check()).papers;
    await run([a]);
    expect(a.outcome).toBe('Download blocked');
    view.results([a, { ...a, title: 'B' }], 0);
    expect(document.querySelector('p')?.textContent).toBe('2 blocked.');
});

it('drops the previous source error when the fallback cannot even open', async () => {
    const { service, refs, deps, checkUrl } = cardFixture();
    (service as any).openUntil.set('papers.ssrn.com', Infinity);
    vi.mocked(deps.fetch).mockResolvedValue({ status: 'failed', challenged: false, reason: 'forbidden' });
    checkUrl.mockResolvedValue(null);
    await getCardPdfs('card', [
        { ...refs[0], siteHost: 'papers.ssrn.com', fallbacks: [{ siteHost: 'www.sciencedirect.com' }] },
    ], service, library);
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(checkUrl).toHaveBeenCalledOnce();
    expect(document.querySelector('h1')?.textContent).toBe('No longer available');
    expect(document.querySelector('footer')?.textContent).toBe('Done');
});

it('hides institution setup for a configured VPN even when only free papers or no papers are selected', async () => {
    const { service, refs } = cardFixture();
    library.connected = () => false;
    library.kind = () => 'vpn';
    refs[1].siteHost = 'www.sciencedirect.com';
    await getCardPdfs('card', refs.slice(0, 2), service, library);
    const info = document.querySelector('.review-allowance')!;
    const boxes = document.querySelectorAll<HTMLInputElement>('.paper input');
    expect(info.textContent).toContain('VPN');
    expect(info.querySelector('button')).toBeNull();
    boxes[0].click();
    expect(info.textContent).toContain('free copies');
    expect(info.textContent).not.toContain('VPN');
    expect(info.querySelector('button')).toBeNull();
    boxes[1].click();
    expect(info.querySelector('button')).toBeNull();
    expect(buttons().at(-1)?.disabled).toBe(true);
    library.kind = () => null;
    boxes[1].click();
    expect(info.querySelector('button')?.textContent).toBe('Connect your institution');
});

it('retries one explicit paper immediately, but keeps a one-paper remainder of a batch in review', async () => {
    library.connected = () => false;
    for (const selection of [items.slice(0, 1), [items[0], paper('D', { DOI: '' })]]) {
        mock.download.mockClear().mockRejectedValueOnce(Error('offline'));
        await findMissing(selectedItems(selection), fixture, library, vi.fn());
        if (selection.length > 1) buttons().at(-1)!.click();
        await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Search failed'));
        buttons().find(button => button.textContent === (selection.length === 1 ? 'Try again' : 'Review retries (1)'))!.click();
        if (selection.length === 1) {
            await vi.waitFor(() => expect(mock.download).toHaveBeenCalledTimes(2));
        } else {
            await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Find PDF'));
            expect(mock.download).toHaveBeenCalledOnce();
            buttons().at(-1)!.click();
        }
        await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
        expect(mock.download).toHaveBeenCalledTimes(2);
        expect(mock.report).not.toHaveBeenCalled();
    }
});

it('prioritizes correcting the DOI in a mixed empty selection and only reveals available items', async () => {
    items = [paper('Needs DOI', { DOI: '' }), { ...paper('Book'), itemType: 'book' },
        { ...paper('Trashed'), deleted: true }, { ...paper('Private'), libraryID: 2 }];
    await findMissing(selectedItems(items), fixture, library, vi.fn());
    expect(document.querySelector('details')?.open).toBe(true);
    expect(document.querySelector('p')?.textContent).toContain('correct the DOI');
    expect(document.querySelector('p')?.textContent).toContain('journal articles');
    expect(document.body.textContent).not.toContain('Private');
    expect(document.querySelectorAll('.skip-item .reveal')).toHaveLength(2);
    const link = document.querySelector<HTMLButtonElement>('.skip-item .reveal')!;
    items[0].deleted = true;
    link.click();
    await vi.waitFor(() => expect(link.disabled).toBe(true));
    expect(mock.download).not.toHaveBeenCalled();
});

it('gives a single reason when a paper disappears before retry', async () => {
    library.connected = () => false;
    mock.download.mockRejectedValueOnce(Error('offline'));
    await findMissing(selectedItems(items.slice(0, 1)), fixture, library, vi.fn());
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Search failed'));
    items = [];
    buttons().find(button => button.textContent === 'Try again')!.click();
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('No longer available'));
    expect(document.querySelector('.skipped, .reveal')).toBeNull();
    expect(mock.download).toHaveBeenCalledOnce();
});

it('offers only interruptions and temporary failures, preserving the order of the retry checklist', async () => {
    const [paper] = (await check()).papers;
    const retry = vi.fn();
    view.retry = retry;
    const final = ['Saved', 'Already attached', 'No PDF found', 'Daily limit reached', 'Download blocked',
        'Publisher unavailable through institution', 'No institution link for this publisher',
        'No longer available', 'Institution link disabled'].map(outcome => ({ ...paper, outcome }));
    view.results(final, 1);
    expect(document.querySelector('footer')?.textContent).toBe('Done');
    const again = ['Stopped', 'Could not save PDF', 'Sign-in timed out', 'Timed out', 'Sign-in needed',
        'Search failed', 'Institution not tried'].map(outcome => ({ ...paper, outcome }));
    view.results([again[0], ...final, ...again.slice(1)], 1);
    const action = document.querySelector<HTMLButtonElement>('footer button')!;
    expect(action.textContent).toBe('Review retries (7)');
    action.click();
    expect(retry).toHaveBeenCalledWith(again);
});

it.each([['Example University', 'Example University'], [null, 'Your institution']])(
    'keeps the name at search time for progress, saved sources and skipped routes (%s)', async (configured, expected) => {
        const papers = (await check()).papers;
        let name = configured;
        const session = new SelectionView(document, 'Selected items', vi.fn(), vi.fn(), undefined, () => name);
        session.working(papers);
        name = 'Different University';
        session.waiting(0, 0, session.waitingForAccess);
        expect(document.querySelector('h1')?.textContent).toBe(`Waiting for ${configured ?? 'your institution'}…`);
        session.advance(papers[0], 0, 0, true, session.checkingAccess);
        expect(document.querySelector('h1')?.textContent).toBe(`Checking access through ${configured ?? 'your institution'}`);
        session.results([{ ...papers[0], outcome: 'Saved', source: 'Institution' },
            { ...papers[1], outcome: 'Institution not tried' }, { ...papers[2], outcome: 'Institution unavailable' }], 1);
        expect(document.querySelector('.outcome small')?.textContent).toBe(expected);
        expect(document.body.textContent).toContain(`${expected} not tried`);
        expect(document.body.textContent).toContain(`${expected} unavailable`);
        expect(document.body.textContent).not.toContain('Different University');
    });

it('uses the route at confirmation and excludes a disappeared card item from retries', async () => {
    const { service, refs, fetchLibrary, checkUrl } = cardFixture();
    checkUrl.mockResolvedValueOnce(null);
    fetchLibrary.mockResolvedValueOnce({ status: 'added', attachmentKey: 'K', downloaded: true });
    await getCardPdfs('card', refs, service, library);
    library.name = () => 'New University';
    library.connectionVersion++;
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(document.querySelector('footer')?.textContent).toBe('Done'));
    expect(document.querySelector('.outcome small')?.textContent).toBe('New University');
    expect(document.body.textContent).toContain('No longer available');
    expect(fetchLibrary).toHaveBeenCalledTimes(2);
});

it.each(['vpn', null])('reports the route actually taken after a queued card switches to %s', async kind => {
    const { service, refs, deps, fetchLibrary } = cardFixture();
    let release!: () => void;
    const hold = service.runSelection(() => new Promise(resolve => { release = resolve; }));
    vi.mocked(deps.fetch).mockImplementation(async () => {
        // A later settings change must not re-label this file.
        library.kind = () => 'saml';
        return { status: 'added', attachmentKey: 'K', created: true, downloaded: true };
    });
    await getCardPdfs('card', refs.slice(0, 1), service, library);
    await vi.waitFor(() => expect(service.job('card')?.queued).toBe(true));
    library.kind = () => kind;
    library.connected = () => false;
    library.connectionVersion++;
    release();
    await hold;
    await vi.waitFor(() => expect(buttons().at(-1)?.textContent).toBe('Done'));
    expect(fetchLibrary).not.toHaveBeenCalled();
    if (kind === 'vpn') {
        expect(deps.fetch).toHaveBeenCalledOnce();
        expect(document.querySelector('.outcome small')?.textContent).toBe('Network');
    } else {
        expect(deps.fetch).not.toHaveBeenCalled();
        expect(document.querySelector('.outcome strong')?.textContent).toBe('University unavailable');
        expect(document.querySelector('footer button')?.textContent).toBe('Try again');
    }
});

it('offers retries only for temporary item lookups, excluding missing links and deleted items', async () => {
    const { service, refs, fetchLibrary, checkUrl } = cardFixture();
    checkUrl.mockResolvedValueOnce({ reason: 'no_page' }).mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ reason: 'lookup_failed' });
    await getCardPdfs('card', refs, service, library);
    buttons().at(-1)!.click();
    await vi.waitFor(() => expect(document.querySelector('footer')?.textContent).toBe('Review retries (1)Done'));
    expect([...document.querySelectorAll('.outcome strong')].map(el => el?.textContent))
        .toEqual(['No DOI or article link', 'No longer available', 'Could not check item']);
    expect(fetchLibrary).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('footer button')!.click();
    await vi.waitFor(() => expect(document.querySelector('.paper b')?.textContent).toBe('C'));
});
async function myLibrary(count: number) {
    const db = new MockDBConnection();
    const sql = db.getRawDB();
    sql.exec(`
        CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID, itemTypeID, dateAdded);
        CREATE TABLE deletedItems (itemID);
    `);
    const insert = sql.prepare("INSERT INTO items VALUES (?, 1, 1, datetime('now', '-1 day'))");
    items = Array.from({ length: count }, (_, i) => {
        insert.run(i + 1);
        return { ...paper('P' + (i + 1)), id: i + 1 };
    });
    Object.assign(Zotero, {
        DB: db,
        ItemTypes: { getID: (type: string) => ['journalArticle', 'preprint', 'conferencePaper'].indexOf(type) + 1 },
    });
    // Uncached parents can arrive after cached ones.
    Zotero.Items.getAsync = vi.fn(async (ids: number[]) => ids.map(id => items[id - 1]).reverse()) as any;
    mock.read.mockImplementation(async parents => new Map(parents.map((p: Paper) => ['1-' + p.itemKey, []])));
    return { db, sql };
}

const openLibrary = () => findMissing('library', fixture, library, vi.fn());
const titles = () => Array.from(document.querySelectorAll('.paper b'), row => row?.textContent);
const clickButton = (label: string) => buttons().find(b => b.textContent === label)!.click();

it('pages by addition time and id, restores explicit choices and searches only the confirmed page', async () => {
    const { db, sql } = await myLibrary(52);
    sql.exec(`
        UPDATE items SET dateAdded = '2000-01-01' WHERE itemID = 52;
        UPDATE items SET libraryID = 2 WHERE itemID = 51;
        UPDATE items SET itemTypeID = 6 WHERE itemID = 50;
        INSERT INTO deletedItems VALUES (49);
    `);
    items[47] = { ...paper('Extra', { DOI: 'bad', extra: 'DOI: 10.2345/good' }), id: 48 };
    items[46].getAttachments = () => [501];
    items[500] = pdf('FILE');
    items[45].getAttachments = () => [502];
    items[501] = { ...pdf('BOOK'), attachmentContentType: 'application/epub+zip' };
    library.remainingToday = () => 40;
    await openLibrary();
    expect(titles()).toEqual(['Extra', ...Array.from({ length: 39 }, (_, i) => 'P' + (45 - i))]);
    expect(document.querySelector('h1')?.textContent).toBe('Papers without PDFs');
    expect(document.querySelector('select, .allowance-warning')).toBeNull();
    expect(document.body.textContent).toContain('40 of 40 selected on this page');
    expect(document.querySelector('.history-note')?.textContent).toBe('Papers with a DOI and no attached PDF or EPUB.');
    expect(document.body.textContent).not.toContain('Review skipped papers');
    library.remainingToday = () => 39;
    window.dispatchEvent(new Event('focus'));
    const warning = document.querySelector('.allowance-warning');
    expect(warning?.textContent).toContain('39 PDF requests left through Example University today');
    expect(warning?.textContent).toContain('Free copies don’t count');
    expect(warning?.textContent).toContain('may have to wait until tomorrow');
    expect(warning?.querySelector('summary')?.textContent).toBe('Why this limit?');
    expect(warning?.textContent).toContain('40 PDF requests');
    expect(document.body.textContent).not.toContain('Check again');
    paperBoxes()[0].click();
    expect(document.querySelector('.allowance-warning')).toBeNull();
    clickButton('Next');
    await vi.waitFor(() => expect(titles()).toEqual(['P6', 'P5', 'P4', 'P3', 'P2', 'P1', 'P52']));
    clickButton('Previous');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(paperBoxes()[0].checked).toBe(false);
    expect(mock.download).not.toHaveBeenCalled();
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.read.mock.calls.every(([batch]) => batch.length <= 50)).toBe(true);
    clickButton('Next');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(7));
    document.querySelector<HTMLInputElement>('aside input')!.click();
    paperBoxes()[0].click();
    library.remainingToday = () => 0;
    library.dailyLimitReached = () => true;
    window.dispatchEvent(new Event('focus'));
    expect(document.body.textContent).toContain('Daily limit reached');
    clickButton('Find PDF');
    await vi.waitFor(() => expect(mock.save).toHaveBeenCalledOnce());
    expect(mock.save.mock.calls[0][0].itemKey).toBe('P6');
    expect(library.openWindow).not.toHaveBeenCalled();
    expect(mock.report).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it('continues past the reviewed page after a retry, keeping choices without starting another search', async () => {
    const { db } = await myLibrary(42);
    library.connected = () => false;
    mock.download.mockRejectedValueOnce(Error('offline'));
    await openLibrary();
    document.querySelector<HTMLInputElement>('aside input')!.click();
    paperBoxes()[0].click();
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review retries (1)'));
    clickButton('Review retries (1)');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(1));
    expect(titles()).toEqual(['P42']);
    expect(document.querySelector('header')?.textContent).toContain('Review retries');
    expect(mock.download).toHaveBeenCalledOnce();
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review more papers'));
    library.standard.blocksSearch.mockReturnValueOnce(true);
    clickButton('Review more papers');
    expect(document.body.textContent).toContain('Review more papers');
    clickButton('Review more papers');
    await vi.waitFor(() => expect(titles()).toEqual(['P2', 'P1']));
    expect(paperBoxes().every(box => box.checked)).toBe(true);
    clickButton('Previous');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(paperBoxes().some(box => box.checked)).toBe(false);
    expect(mock.download).toHaveBeenCalledTimes(2);
    await db.closeDatabase();
});

it('returns to earlier choices after searching the whole last page', async () => {
    const { db } = await myLibrary(41);
    library.connected = () => false;
    await openLibrary();
    paperBoxes()[0].click();
    clickButton('Next');
    await vi.waitFor(() => expect(titles()).toEqual(['P1']));
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review more papers'));
    clickButton('Review more papers');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(paperBoxes()[0].checked).toBe(false);
    expect(mock.download).toHaveBeenCalledOnce();
    await db.closeDatabase();
});

it('keeps skipped papers reachable from results after confirming all new papers', async () => {
    const { db } = await myLibrary(2);
    library.remainingToday = () => 0;
    library.dailyLimitReached = () => true;
    mock.read.mockResolvedValue(new Map([['1-P1', [failed('no_pdf')]], ['1-P2', []]]));
    await openLibrary();
    expect(titles()).toEqual(['P2']);
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review more papers'));
    clickButton('Review more papers');
    await vi.waitFor(() => expect(titles()).toEqual(['P1']));
    expect(paperBoxes()[0].checked).toBe(false);
    expect(mock.download).toHaveBeenCalledOnce();
    await db.closeDatabase();
});

it('reviews remaining choices after Stop, with a fresh signal and current permissions', async () => {
    const { db } = await myLibrary(3);
    library.connected = () => false;
    await openLibrary();
    paperBoxes()[0].click();
    clickButton('Find PDFs');
    clickButton('Stop');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review more papers'));
    clickButton('Review more papers');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(3));
    expect(paperBoxes().some(box => box.checked)).toBe(false);
    expect(mock.download).not.toHaveBeenCalled();
    paperBoxes()[0].click();
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review more papers'));
    expect(mock.download).toHaveBeenCalledOnce();
    Zotero.Beaver.searchableLibraryIds = [];
    clickButton('Review more papers');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Zotero library excluded'));
    expect(mock.download).toHaveBeenCalledOnce();
    await db.closeDatabase();
});

it('offers earlier searches when all remaining papers were already tried', async () => {
    const { db } = await myLibrary(1);
    mock.read.mockResolvedValue(new Map([['1-P1', [failed('no_pdf')]]]));
    await openLibrary();
    expect(document.body.textContent).toContain('No new papers to search');
    expect(document.querySelector('.history-note')?.textContent).toContain('1 previously checked paper is hidden.');
    expect(document.activeElement?.textContent).toBe('Review skipped papers');
    clickButton('Review skipped papers');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(1));
    expect(paperBoxes()[0].checked).toBe(false);
    clickButton('Back to missing PDFs');
    await vi.waitFor(() => expect(document.body.textContent).toContain('No new papers to search'));
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it('can reach old misses from the first full page and return from an incomplete older page', async () => {
    const { db } = await myLibrary(41);
    mock.hasHistory.mockResolvedValue(true);
    mock.read.mockImplementation(async parents => new Map(parents.map((p: Paper) =>
        ['1-' + p.itemKey, p.itemKey === 'P1' ? [failed('no_pdf')] : []])));
    await openLibrary();
    expect(document.querySelector('.history-note')?.textContent).toContain('Some previously checked papers may be hidden.');
    clickButton('Review skipped papers');
    await vi.waitFor(() => expect(titles()).toEqual(['P1']));
    clickButton('Back to missing PDFs');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    paperBoxes()[0].click();
    clickButton('Next');
    await vi.waitFor(() => expect(document.body.textContent).toContain('No new papers to search'));
    expect(document.querySelector('.history-note')?.textContent).toContain('Some previously checked papers are hidden.');
    clickButton('Previous');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    vi.spyOn(db, 'queryAsync').mockRejectedValueOnce(new Error('busy'));
    clickButton('Next');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Could not check My Library'));
    expect(document.activeElement?.textContent).toBe('Check again');
    clickButton('Previous');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(paperBoxes()[0].checked).toBe(false);
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it('bounds sparse scans and offers the next range even after an empty page', async () => {
    const { db } = await myLibrary(1002);
    for (const item of items.slice(2)) item.getField = () => '';
    await openLibrary();
    expect(document.body.textContent).toContain('No matches on this page');
    expect(mock.read).not.toHaveBeenCalled();
    expect(Zotero.Items.loadDataTypes).toHaveBeenCalledTimes(20);
    clickButton('Next');
    await vi.waitFor(() => expect(titles()).toEqual(['P2', 'P1']));
    expect(buttons().some(b => b.textContent === 'Next')).toBe(false);
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it('offers a way back when local history no longer contains any eligible misses', async () => {
    const { db } = await myLibrary(41);
    mock.hasHistory.mockResolvedValue(true);
    await openLibrary();
    clickButton('Review skipped papers');
    await vi.waitFor(() => expect(document.body.textContent).toContain('No skipped papers to review'));
    expect(document.body.textContent).not.toContain('Select papers to try again');
    clickButton('Back to missing PDFs');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it('makes repeat visits useful, leaving misses and removed saves for an explicit, reviewed retry', async () => {
    const { db } = await myLibrary(46);
    const history = new Map(items.map(item => ['1-' + item.key, [failed('no_pdf')]]));
    history.set('1-P1', []);
    history.set('1-P2', [failed('no_pdf', 'other')]);
    history.set('1-P3', [failed('no_pdf', route, false, 'timed_out')]);
    history.set('1-P4', [{ status: 'saved', attachment_key: 'REMOVED', attempts: [] } as any]);
    mock.read.mockImplementation(async parents => new Map(parents.map((p: Paper) => ['1-' + p.itemKey, history.get('1-' + p.itemKey)])));
    await openLibrary();
    expect(titles()).toEqual(['P3', 'P2', 'P1']);
    expect(document.querySelector('.history-note')?.textContent).toBe(
        'Papers with a DOI and no attached PDF or EPUB. 43 previously checked papers are hidden. Review skipped papers');
    expect(document.querySelector('aside')?.textContent).not.toContain('Review skipped papers');
    clickButton('Review skipped papers');
    await vi.waitFor(() => expect(paperBoxes()).toHaveLength(40));
    expect(document.querySelector('.history-note')?.textContent).toBe('Select papers to try again. Back to missing PDFs');
    expect(paperBoxes().some(box => box.checked)).toBe(false);
    clickButton('Next');
    await vi.waitFor(() => expect(titles()).toEqual(['P6', 'P5', 'P4']));
    expect(document.body.textContent).toContain('Previously saved PDF is missing');
    expect(buttons().at(-1)?.disabled).toBe(true);
    paperBoxes()[2].click();
    expect(mock.download).not.toHaveBeenCalled();
    mock.download.mockResolvedValueOnce({ attachment: pdf('NEW'), accessMethod: 'oa' });
    clickButton('Find PDF');
    await vi.waitFor(() => expect(document.body.textContent).toContain('PDF saved'));
    expect(mock.download).toHaveBeenCalledOnce();
    expect(mock.report).not.toHaveBeenCalled();
    history.set('1-P1', [failed('no_pdf')]);
    await openLibrary();
    expect(titles()).toEqual(['P3', 'P2']);
    await db.closeDatabase();
});

it('recovers from empty, unavailable history and revoked scope without a request', async () => {
    const { db, sql } = await myLibrary(1);
    sql.exec('INSERT INTO deletedItems VALUES (1)');
    await openLibrary();
    expect(document.body.textContent).toContain('No missing PDFs found');
    expect(document.querySelector('.history-note')).toBeNull();
    sql.exec('DELETE FROM deletedItems');
    mock.busy.mockReturnValueOnce(true);
    await openLibrary();
    expect(document.body.textContent).toContain('PDF download in progress');
    mock.read.mockRejectedValueOnce(new Error('offline'));
    clickButton('Check again');
    await vi.waitFor(() => expect(titles()).toEqual(['P1']));
    expect(document.body.textContent).toContain('history is unavailable');
    mock.read.mockImplementationOnce(async () => {
        Zotero.Beaver.searchableLibraryIds = [];
        return new Map();
    });
    clickButton('Check again');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Library access changed'));
    const query = vi.spyOn(db, 'queryAsync');
    clickButton('Check again');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Zotero library excluded'));
    expect(query).not.toHaveBeenCalled();
    expect(paperBoxes()).toHaveLength(0);
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

it.each(['close', 'switch account'])('stops library discovery between batches on %s', async action => {
    const { db } = await myLibrary(150);
    for (const item of items) item.getField = () => '';
    let dismiss!: () => void;
    library.selection.present = (close: () => void) => { dismiss = close; return document; };
    let loads = 0;
    const get = Zotero.Items.getAsync;
    Zotero.Items.getAsync = vi.fn(async (ids: number[]) => {
        if (++loads === 2) {
            if (action === 'close') dismiss();
            else generation++;
        }
        return get(ids);
    }) as any;
    await openLibrary();
    expect(loads).toBe(2);
    expect(Zotero.Items.loadDataTypes).toHaveBeenCalledOnce();
    expect(mock.read).not.toHaveBeenCalled();
    expect(paperBoxes()).toHaveLength(0);
    expect(mock.download).not.toHaveBeenCalled();
    await db.closeDatabase();
});

const reportButton = (name: string) => buttons().find(button => button.textContent === name)!;
async function openReport() {
    reportButton('Report a problem').click();
    await vi.waitFor(() => expect(reportButton('Send report')).toBeDefined());
}

async function reportData() {
    const details = document.querySelector<HTMLDetailsElement>('.pdf-report details')!;
    if (!details.open) details.querySelector('summary')!.click();
    await vi.waitFor(() => expect(details.querySelector('pre')!.textContent).toBeTruthy());
    const note = document.querySelector('textarea')!.value.trim();
    const detailsShown = JSON.parse(details.querySelector('pre')!.textContent!);
    return note ? { note, ...detailsShown } : detailsShown;
}

it('confirms all available results in one step, even without storage, and returns to the same list without retrying', async () => {
    const papers = (await check()).papers;
    mock.save.mockRejectedValue(Error('Unavailable'));
    mock.read.mockRejectedValue(Error('Unavailable'));
    library.connected = () => false;
    await run(papers);
    papers[0].evidence = undefined;
    papers[1].evidence = {
        ...papers[1].evidence!,
        result: { ...papers[1].evidence!.result, attempts: [], attempts_truncated: true, client_version: '0.33.0' },
    };
    await openReport();
    expect(paperBoxes()).toHaveLength(0);
    expect(buttons().map(b => b.textContent)).toEqual(['Back', 'Send report']);
    expect(document.body.textContent).toContain('2 of 3 items');
    expect(reportButton('Send report').disabled).toBe(false);
    const note = document.querySelector('textarea')!;
    expect(document.activeElement).toBe(note);
    expect(document.querySelector('details')!.open).toBe(false);
    note.value = 'Kennwort: abc';
    note.dispatchEvent(new Event('input'));
    expect(reportButton('Send report').disabled).toBe(true);
    expect(document.getElementById('pdf-report-hint')!.textContent).toContain('private sign-in');
    note.value = 'Fehler: z.B. 10.1234/B; keine Rückmeldung…';
    note.dispatchEvent(new Event('input'));
    expect(reportButton('Send report').disabled).toBe(false);
    expect(await reportData()).toEqual({ note: note.value, retrievals: [{
        doi: '10.1234/B', trigger: 'manual', finished_at: expect.any(String), status: 'failed', reason: 'not_found', version: '0.33.0', elapsed_ms: expect.any(Number), attempts: [], truncated: true,
    }, expect.objectContaining({ doi: '10.1234/C' })] });
    expect(document.body.textContent).toContain('Some source attempts were omitted');
    reportButton('Back').click();
    expect(document.activeElement).toBe(reportButton('Report a problem'));
    await openReport();
    expect(document.querySelector('textarea')!.value).toBe('');
    expect(mock.read).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('earlier search details were unavailable');
    expect(mock.report).not.toHaveBeenCalled();
    expect(mock.download).toHaveBeenCalledTimes(3);
});

it.each(['sign_in_refused', 'not_set_up', 'publisher_sign_in', 'no_direct_link', 'page_unverified'] as const)(
    'shows a Direct sign-in %s from this card with the original institution and DOI but no private page or job data', async detail => {
        const { service, refs, finishFetch, deps } = cardFixture();
        const history = new PdfFetchHistory(refs[0], 'manual', generation);
        const attempt = history.library({ ...library, name: () => 'Universität Beispiel' });
        attempt.hooks.onRequest();
        attempt.hooks.onPublisher('link.springer.com');
        attempt.record({ status: 'failed', reason: 'no_pdf', detail, host: 'link.springer.com',
            page: { type: 'publisher', host: 'link.springer.com', path: '/private-article' } });
        finishFetch.mockReturnValueOnce(history.finishForReview(false));
        await getCardPdfs('card', refs.slice(0, 1), service, library);
        await vi.waitFor(() => expect(reportButton('Report a problem')).toBeDefined());
        await openReport();
        expect(document.body.textContent).toContain('this item');
        expect(await reportData()).toEqual({ retrievals: [{
            doi: '10.1234/A', trigger: 'manual', finished_at: expect.any(String), status: 'failed', reason: 'no_pdf', publisher: 'link.springer.com', elapsed_ms: expect.any(Number), truncated: false,
            attempts: [{ source: 'library', institution: 'Universität Beispiel', method: 'saml', host: 'link.springer.com', page_type: 'publisher', outcome: 'no_pdf', detail }],
        }] });
        expect(JSON.stringify(vi.mocked(deps.publish).mock.calls)).not.toContain(detail);
        expect(mock.report).not.toHaveBeenCalled();
    });

it('merges only this item’s retained SQLite history and keeps the current search once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'report-history-'));
    const db = new MockDBConnection(join(dir, 'beaver.sqlite'));
    try {
        const store = new BeaverDB(db).pdfHistory;
        await store.init();
        const [paper, other] = (await check()).papers;
        library.connected = () => false;
        await run([paper, other]);
        const { result, target } = paper.evidence!;
        const prior = {
            ...result, trigger: 'automatic' as const, publisher_host: 'tenant.journals.fachverlag.de',
            failure_reason: 'no_pdf', free_failure: 'timeout', library_config_id: route,
            attempts: [{ access_method: 'library', library_method: 'saml' as const, library_name: 'Universität Bremen',
                outcome: 'no_pdf', host: 'journals.fachverlag.de', detail: 'sign_in_refused',
                page: { type: 'sign_in' as const, host: 'idp.example.de', path: '/private' } }],
        };
        await store.save(other.evidence!.target, { ...other.evidence!.result, publisher_host: 'unrelated.org' });
        for (let i = 1; i <= 6; i++) {
            await store.save(target, { ...prior, id: 'private-' + i, finished_at: `2025-12-0${i}T01:02:03.000Z` });
        }
        mock.read.mockImplementation(store.read.bind(store));
        // The current run has not yet been persisted.
        view.results([paper], 0);
        await openReport();
        expect(document.body.textContent).toContain('recent PDF search history for this item');
        expect(document.body.textContent).toContain('6 searches (5 earlier)');
        const report = await reportData();
        const previous = report.retrievals[0].previous;
        expect(previous.map((run: any) => run.finished_at)).toEqual([6, 5, 4, 3, 2].map(i => `2025-12-0${i}T01:02:03.000Z`));
        expect(previous[0]).toEqual({
            trigger: 'automatic', finished_at: '2025-12-06T01:02:03.000Z', publisher: 'fachverlag.de',
            status: 'failed', reason: 'no_pdf', free_failure: 'timeout', truncated: false, elapsed_ms: expect.any(Number),
            attempts: [{ source: 'library', institution: 'Universität Bremen', method: 'saml', page_type: 'sign_in',
                host: 'fachverlag.de', outcome: 'no_pdf', detail: 'sign_in_refused' }],
        });
        expect(JSON.stringify(report)).not.toMatch(/unrelated|private|idp|tenant|11111111/);
        await store.save(target, result);
        expect((await reportData()).retrievals[0].previous).toHaveLength(5);
        reportButton('Back').click();
        await openReport();
        expect((await reportData()).retrievals[0].previous).toHaveLength(4);
        expect(mock.download).toHaveBeenCalledTimes(2);
    } finally {
        await db.closeDatabase();
        rmSync(dir, { recursive: true });
    }
});

it('leaves an abandoned history read detached and blocks access changes during a second read', async () => {
    const [a] = (await check()).papers;
    library.connected = () => false;
    await run([a]);
    let release!: () => void;
    mock.read.mockImplementation(() => new Promise(resolve => { release = () => resolve(new Map()); }));
    reportButton('Report a problem').click();
    expect(reportButton('Send report')).toBeUndefined();
    reportButton('Back').click();
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector('textarea')).toBeNull();
    reportButton('Report a problem').click();
    Zotero.Beaver.searchableLibraryIds = [];
    release();
    await vi.waitFor(() => expect(document.body.textContent).toContain('access to all items'));
    expect(reportButton('Send report')).toBeUndefined();
    expect(mock.report).not.toHaveBeenCalled();
});

it('strips untrusted data from older attempts, preserves saved sources and handles public suffixes', async () => {
    const [a] = (await check()).papers;
    library.connected = () => false;
    await run([a]);
    const current = a.evidence!.result;
    const rows = ['reader.publisher.co.uk', 'idp.university.de', 'host.proxy.school.de', 'sk-abcdefghij.org', 'co.uk'].map((host, i) => ({
        ...current, id: 'past-' + i, publisher_host: host, status: 'saved', access_method: 'oa',
        trigger: 'untrusted', free_failure: 'untrusted', finished_at: '0000-01-01T00:00:00.000Z', failure_reason: undefined,
        attempts: [{ access_method: 'library', host: 'private.secret.org', outcome: 'ok', library_name: 'https://untrusted',
            page: { type: 'untrusted', path: '/untrusted' } }],
    }));
    mock.read.mockResolvedValue(new Map([['1-A', [current, ...rows, rows[0]]]]));
    await openReport();
    const { previous } = (await reportData()).retrievals[0];
    expect(previous.map((r: any) => r.publisher)).toEqual(['publisher.co.uk', undefined, undefined, undefined, undefined]);
    expect(previous[1]).toEqual({ status: 'saved', access_method: 'oa', elapsed_ms: expect.any(Number),
        truncated: false, attempts: [{ source: 'library', outcome: 'ok' }] });
    expect(JSON.stringify(previous)).not.toMatch(/private|untrusted|secret/);
});

it('rejects unsafe notes and unrecognized source fields and enforces the report bounds', async () => {
    library.connected = () => false;
    const [a] = (await check()).papers;
    await run([a]);
    const item = a.evidence!;
    const unsafe = 'https://idp.example.de/sso?cookie=private';
    const evidence = { target: item.target, result: { ...item.result,
        publisher_host: 'private.link.springer.com', client_version: unsafe, failure_reason: unsafe, elapsed_ms: Infinity,
        attempts: Array(35).fill({ access_method: unsafe, outcome: unsafe, host: unsafe,
            detail: unsafe, status: 999, skipped: unsafe, library_method: unsafe }),
    } };
    const malicious = { ...a, evidence, doi: '10.1234/example?access_token=secret' };
    expect(await previewReport([])).toMatch(/access/);
    expect(await previewReport(Array(2001).fill(a))).toMatch(/too large/);
    expect(await previewReport(Array(2000).fill(malicious))).toMatch(/too large/);
    for (const note of [unsafe, 'www.example.org/abc', '//example.org/abc', 'Cookie: abc', 'Bearer abc', 'sk-0123456789', 'sk-synthetic123value', 'Kennwort=foo',
        'SAMLResponse abc', 'Token: xyz', 'x '.repeat(251)]) {
        expect(noteIssue(note)).toBeTruthy();
    }
    expect(noteIssue('Task-specific article: risk-adjusted returns. Desk-reviewed paper.')).toBeUndefined();
    expect(noteIssue('My password didn’t work. DOI: 10.1016/j.cell.2026.123456; z.B. Wiley.')).toBeUndefined();
    const report = await previewReport([malicious]);
    if (typeof report === 'string') throw Error(report);
    expect(JSON.parse(JSON.stringify({ retrievals: report.retrievals }))).toEqual({ retrievals: [{
        trigger: 'manual', finished_at: expect.any(String), status: 'failed', truncated: true, attempts: Array(12).fill({ source: 'unknown', outcome: 'unknown' }),
    }] });
});

it('keeps all current results and newest history in a large batch without rechecking on note edits', async () => {
    library.connected = () => false;
    const [a] = (await check()).papers;
    await run([a]);
    const evidence = a.evidence!;
    const papers = Array.from({ length: 502 }, (_, i) => {
        const itemKey = 'item' + i;
        items.push(paper(itemKey));
        return { ...a, itemKey, doi: '10.1234/' + i, evidence: {
            target: { ...evidence.target, itemKey, itemId: 999 + items.length },
            result: { ...evidence.result, publisher_host: 'www.degruyter.com' },
        } };
    });
    const rows = [5, 4, 3, 2, 1].map(day => ({
        ...evidence.result, id: 'prior-' + day, finished_at: `2025-12-0${day}T01:02:03.000Z`,
        attempts: Array(3).fill({ access_method: 'library', library_method: 'saml',
            library_name: 'Universität Beispiel', outcome: 'no_pdf', detail: 'sign_in_refused' }),
    }));
    mock.read.mockResolvedValue(new Map(papers.map(p => ['1-' + p.itemKey, rows])));
    view.results(papers, 0);
    const snapshot = vi.spyOn(Zotero.Beaver.account!, 'getSnapshot');
    await openReport();
    expect(document.body.textContent).toContain('all 502 items');
    expect(snapshot.mock.calls.length).toBeLessThan(5);
    const preview = await reportData();
    expect(preview.retrievals).toHaveLength(502);
    expect(preview.retrievals.at(-1)).toMatchObject({ doi: '10.1234/501', publisher: 'www.degruyter.com' });
    expect(document.body.textContent).toContain('Some older searches were omitted');
    expect(document.body.textContent).not.toContain('unavailable');
    expect(preview.retrievals.every((r: any) => r.previous[0].finished_at === rows[0].finished_at)).toBe(true);
    expect(preview.retrievals.every((r: any) => r.previous.length < 5)).toBe(true);
    const bytes = new TextEncoder().encode(JSON.stringify({ ...preview, note: '大'.repeat(500) })).length;
    expect(bytes).toBeLessThanOrEqual(1024 * 1024);
    expect(bytes).toBeGreaterThan(1000 * 1024);
    snapshot.mockClear();
    const content = document.querySelector('pre')!.firstChild;
    const note = document.querySelector('textarea')!;
    note.value = 'Update: 502 items.';
    note.dispatchEvent(new Event('input'));
    expect(document.querySelector('pre')!.firstChild).toBe(content);
    expect((await reportData()).note).toBe(note.value);
    expect(snapshot).not.toHaveBeenCalled();
});

it('refuses stale preview after an account, local identity, permission, exclusion or parent change', async () => {
    library.connected = () => false;
    const [a] = (await check()).papers;
    await run([a]);
    const selected = [a];
    expect(typeof await previewReport(selected)).toBe('object');
    generation++;
    expect(await previewReport(selected)).toMatch(/access/);
    generation--;
    vi.spyOn(Zotero.Users, 'getLocalUserKey').mockReturnValueOnce('another profile');
    expect(await previewReport(selected)).toMatch(/access/);
    vi.spyOn(Zotero.Libraries, 'get').mockReturnValueOnce({ editable: false, filesEditable: false } as any);
    expect(await previewReport(selected)).toMatch(/access/);
    Zotero.Beaver.searchableLibraryIds = [];
    expect(await previewReport(selected)).toMatch(/access/);
    Zotero.Beaver.searchableLibraryIds = [1];
    items[0].deleted = true;
    expect(await previewReport(selected)).toMatch(/access/);
});

async function readyToSend() {
    Object.assign(Zotero, { debug: vi.fn() });
    Object.assign(Zotero.Beaver, { data: { env: 'test' } });
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    const session = { data: { session: { user: { id: 'test' }, access_token: 'synthetic' } } };
    const auth = { getSession: vi.fn().mockResolvedValue(session), refreshSession: vi.fn().mockResolvedValue(session) };
    setCredentialAdapter({ auth: auth as any, getGeneration: () => generation });
    library.connected = () => false;
    const papers = (await check()).papers;
    await run(papers);
    const current = papers[0].evidence!.result;
    mock.read.mockResolvedValue(new Map([['1-A', [current, { ...current, id: 'prior', trigger: 'automatic' }]]]));
    await openReport();
    const note = document.querySelector('textarea')!;
    note.value = 'The article did not open.';
    note.dispatchEvent(new Event('input'));
    expect(document.body.textContent).toContain('all 3 items');
    expect(document.body.textContent).toContain('linked to your account and deleted after 30 days.');
    expect(send).not.toHaveBeenCalled();
    return { send, auth, session };
}

it.each([200, 401, 404, 422, 429, 500, 0])('sends only the preview once, including on a lost or rejected response (%i)', async status => {
    const { send, auth } = await readyToSend();
    const preview = await reportData();
    expect(preview.retrievals.map((r: any) => r.doi)).toEqual(['10.1234/A', '10.1234/B', '10.1234/C']);
    expect(preview.note).toBe('The article did not open.');
    expect(preview.retrievals[0].previous).toEqual([expect.objectContaining({ trigger: 'automatic' })]);
    expect(mock.read).toHaveBeenCalledOnce();
    if (status) send.mockResolvedValue(new Response(JSON.stringify({ accepted: true }), { status }));
    else send.mockRejectedValue(Error('Offline'));
    const button = reportButton('Send report');
    button.click();
    button.click();
    await vi.waitFor(() => expect(reportButton('Back to results')).toBeDefined());
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatch(/\/api\/v1\/account\/pdf-retrieval-report$/);
    expect(send.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual(preview);
    expect(auth.refreshSession).not.toHaveBeenCalled();
    const receipt = status === 200 ? 'Report sent' : status >= 400 && status < 500 ? 'Report not sent' : 'Delivery unconfirmed';
    expect(document.querySelector('h1')!.textContent).toBe(receipt);
    reportButton('Back to results').click();
    expect(reportButton(receipt).disabled).toBe(true);
    expect(mock.download).toHaveBeenCalledTimes(3);
    expect(mock.report).not.toHaveBeenCalled();
});

it('cancels a preview without authenticating or sending', async () => {
    const { send, auth } = await readyToSend();
    reportButton('Back').click();
    expect(auth.getSession).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(mock.download).toHaveBeenCalledTimes(3);
});

it.each(['exclusion', 'account', 'authorization', 'deletion', 'replacement', 'credential'])(
    'does not dispatch after %s while waiting for credentials', async change => {
        const { send, auth, session } = await readyToSend();
        auth.getSession.mockImplementationOnce(async () => {
            if (change === 'exclusion') Zotero.Beaver.searchableLibraryIds = [];
            if (change === 'account') generation++;
            if (change === 'authorization') vi.spyOn(Zotero.Beaver.account!, 'getSnapshot').mockReturnValue({ session: {}, data: null } as any);
            if (change === 'deletion') items[1].deleted = true;
            if (change === 'replacement') document.querySelector('#pdf-selection')!.replaceChildren();
            if (change === 'credential') session.data.session.user.id = 'another account';
            return session;
        });
        reportButton('Send report').click();
        await vi.waitFor(() => expect(reportButton('Sending…')).toBeUndefined());
        expect(auth.getSession).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
        if (change !== 'replacement') expect(document.body.textContent).toContain('Report not sent');
    });
