import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { BeaverDB } from '../../../src/services/database';
import { pdfTarget } from '../../../src/services/pdfHistoryStore';
import { localPdfHistoryEvidence, triedLocally } from '../../../src/services/pdfRecovery/historyEvidence';
import type { PdfRetrieval } from '../../../src/services/pdfFetchHistory';

const paper = { libraryId: 1, itemKey: 'PARENT22' };
const group = { ...paper, libraryId: 2 };
const attempt = { access_method: 'library', outcome: 'no_pdf', library_config_id: 'A', detail: 'no_pdf_link' };
const result = (id: string, fields: Partial<PdfRetrieval> = {}): PdfRetrieval => ({
    id, trigger: 'manual', status: 'failed', failure_reason: 'no_pdf', attempts: [attempt],
    finished_at: '2026-01-01T00:00:00.000Z', elapsed_ms: 7, attempts_truncated: false, ...fields,
});
let directory: string;
let conn: MockDBConnection;
let store: BeaverDB['pdfHistory'];
let generation: number, user: number, groupID: number;
let trashed: boolean, removed: boolean;
let notify: (event: string, type: string, ids: number[]) => void;
const publish = vi.fn();
const account = { userId: 'one', getGeneration: () => generation, subscribe: (fn: (s: object) => void) => { fn({ generation }); return vi.fn(); } };
async function open() {
    conn = new MockDBConnection(join(directory, 'beaver.sqlite'));
    store = new BeaverDB(conn).pdfHistory;
    await store.init();
}
beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'retrievals-'));
    generation = 1;
    user = 10;
    groupID = 32;
    removed = trashed = false;
    account.userId = 'one';
    publish.mockClear();
    vi.stubGlobal('Zotero', {
        Beaver: { account, libraryScopeInitialized: true, searchableLibraryIds: [1, 2], runtime: { publish } },
        Users: { getLocalUserKey: () => 'profile', getCurrentUserID: () => user },
        Groups: { getGroupIDFromLibraryID: () => groupID, getLibraryIDFromGroupID: (id: number) => id === groupID && 2 },
        Libraries: { userLibraryID: 1 },
        Items: { getIDFromLibraryAndKey: (id: number) => !removed && id * 5, getAsync: vi.fn(),
            get: () => ({ isRegularItem: () => true, deleted: trashed }) },
        Notifier: { registerObserver: (observer: any) => { notify = observer.notify; }, unregisterObserver: vi.fn() },
    });
    await open();
});
afterEach(async () => {
    await conn.closeDatabase();
    rmSync(directory, { recursive: true });
    vi.unstubAllGlobals();
});
const read = async () => (await store.read([paper, group], generation));
const count = async () => (await conn.queryAsync('SELECT count(*) AS n FROM pdf_retrievals'))[0].n;

it('retains five per scoped item across restart with concurrent inserts, deterministic ties and delayed duplicates', async () => {
    const parent = pdfTarget(paper, generation)!;
    await Promise.all(['a', 'b', 'g', 'c', 'e', 'd', 'f'].map(id => store.save(parent, result(id))));
    await store.save(parent, result('g', { failure_reason: 'error' }));
    await store.save(parent, result('z', { finished_at: '2025-12-31T00:00:00.000Z' }));
    await store.save(pdfTarget(group, generation)!, result('group'));
    await conn.closeDatabase();
    await open();
    const rows = await read();
    expect(rows.get('1-PARENT22')?.map(r => r.id)).toEqual(['g', 'f', 'e', 'd', 'c']);
    expect(rows.get('1-PARENT22')?.[0].failure_reason).toBe('no_pdf');
    expect(rows.get('2-PARENT22')).toEqual([result('group')]);
    expect(await count()).toBe(6);
    expect(await store.read([], generation)).toEqual(new Map());
    account.userId = 'two';
    expect((await read()).get('1-PARENT22')).toEqual([]);
    account.userId = 'one';
    user++;
    expect((await read()).get('1-PARENT22')).toEqual([]);
    user--;
    groupID++;
    expect((await read()).get('2-PARENT22')).toEqual([]);
    Zotero.Beaver.searchableLibraryIds = [2];
    expect((await read()).has('1-PARENT22')).toBe(false);
});

it.each(['delete', 'exclude', 'generation', 'user'])('rolls back when %s intervenes during insert', async change => {
    const query = conn.queryAsync.bind(conn);
    vi.spyOn(conn, 'queryAsync').mockImplementation(async (...args) => {
        const rows = await query(...args);
        if (args[0].startsWith('INSERT')) {
            if (change === 'delete') removed = true;
            if (change === 'exclude') Zotero.Beaver.searchableLibraryIds = [];
            if (change === 'generation') generation++;
            if (change === 'user') user++;
        }
        return rows;
    });
    await expect(store.save(pdfTarget(paper, generation)!, result('a'))).rejects.toThrow();
    expect(await count()).toBe(0);
    expect(publish).not.toHaveBeenCalled();
});

it('hides trash, keeps attachment deletions, cleans up parent and group deletions and missed events', async () => {
    await store.save(pdfTarget(paper, generation)!, result('a'));
    await store.save(pdfTarget(group, generation)!, result('b'));
    const stop = store.observe(vi.fn());
    trashed = true;
    notify('delete', 'item', [77]);
    expect((await read()).size).toBe(0);
    trashed = false;
    expect(await count()).toBe(2);
    notify('delete', 'item', [5]);
    expect(await count()).toBe(1);
    notify('delete', 'group', [32]);
    expect(await count()).toBe(0);
    stop();
    await store.save(pdfTarget(paper, generation)!, result('c'));
    removed = true;
    const again = store.observe(vi.fn());
    await vi.waitFor(async () => expect(await count()).toBe(0));
    again();
});

it('distinguishes evidence after a route change, resolved gate, lost file and a temporary error', () => {
    const current = { key: null, libraryConfigId: 'B', canRetry: true };
    const advice = (rows?: PdfRetrieval[]) => localPdfHistoryEvidence(current, rows);
    expect(advice().known).toBe(false);
    expect(advice([])).toMatchObject({ known: true, newRoute: false });
    const tried = result('a', { attempts: [{ ...attempt, library_config_id: 'B' }] });
    expect(advice([result('b'), tried])).toMatchObject({ newRoute: false, retry: 'manual' });
    expect(advice([result('b')])).toMatchObject({ newRoute: true, retry: 'suggest' });
    expect(triedLocally([result('c', { attempts: [{ ...attempt, skipped: true }, { ...attempt, outcome: 'cancelled' }] })], 'A')).toBe(false);
    expect(advice([result('d', { status: 'saved', attachment_key: 'ABC22222' })])).toMatchObject({ removedSave: true, retry: 'manual' });
    expect(advice([result('e', { attempts: [], failure_reason: 'timeout' })]).retry).toBe('suggest');
    const gate = result('f', { attempts: [{ ...attempt, library_config_id: 'B', outcome: 'needs_sign_in', skipped: true }] });
    expect(localPdfHistoryEvidence({ ...current, gateResolved: true }, [gate]).retry).toBe('suggest');
});

it('sweeps only the missing parent when a numeric item id has been reused', async () => {
    await store.save(pdfTarget({ ...paper, itemKey: 'OLDKEY22' }, generation)!, result('old'));
    await store.save(pdfTarget(paper, generation)!, result('new'));
    vi.spyOn(Zotero.Items, 'getIDFromLibraryAndKey').mockImplementation((id, key) => key === paper.itemKey ? id * 5 : false);
    const stop = store.observe(vi.fn());
    await vi.waitFor(async () => expect(await count()).toBe(1));
    expect((await read()).get('1-PARENT22')).toEqual([result('new')]);
    stop();
});
