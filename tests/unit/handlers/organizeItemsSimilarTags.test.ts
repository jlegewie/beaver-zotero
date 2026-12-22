/**
 * Unit tests for organize_items' `similar_existing_tags`: tags a write created
 * that differ from a tag already in the library only in form (case, spacing,
 * hyphens, plural ending). Advisory, so it must never block or alter the write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDBConnection } from '../../mocks/mockDBConnection';

vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(() => [1]) },
}));

vi.mock('../../../react/atoms/profile', () => ({
    searchableLibraryIdsAtom: Symbol('searchableLibraryIdsAtom'),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    checkLibraryExcluded: vi.fn(() => null),
    excludedLibraryMessage: vi.fn((id: number) => `Library ${id} excluded`),
    getDeferredToolPreference: vi.fn(() => 'always_ask'),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

import { executeOrganizeItemsAction } from '../../../src/services/agentDataProvider/actions/organizeItems';
import { similarExistingTags, similarTagKey } from '../../../src/services/agentDataProvider/actions/similarTags';
import type { TimeoutContext } from '../../../src/services/agentDataProvider/timeout';
import type { WSAgentActionExecuteRequest } from '@beaver/agent-core/protocol/agentProtocol';

function timeoutCtx(): TimeoutContext {
    return { signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() };
}

function makeItem(key: string, tags: string[], libraryID = 1) {
    const state = { tags: [...tags] };
    return {
        key,
        libraryID,
        state,
        isTopLevelItem: () => true,
        getTags: () => state.tags.map((tag) => ({ tag })),
        getCollections: () => [],
        addTag: (tag: string) => state.tags.push(tag),
        removeTag: (tag: string) => {
            const at = state.tags.indexOf(tag);
            if (at === -1) return false;
            state.tags.splice(at, 1);
            return true;
        },
        save: vi.fn(async () => undefined),
        setTags: vi.fn(),
        setCollections: vi.fn(),
    };
}

function buildRequest(actionData: Record<string, any>): WSAgentActionExecuteRequest {
    return {
        type: 'agent_action_execute_request',
        request_id: 'req-1',
        action_type: 'organize_items',
        action_data: actionData,
    } as unknown as WSAgentActionExecuteRequest;
}

/** How a fake library uses a tag: distinct items carrying it, and whether any carries it as manual. */
type FakeUsage = { items: number; manual: boolean };

/**
 * Answers the three queries the check makes: names on items of one library,
 * every name in the global tags table, and the usage of candidate names in
 * one library. `usage` overrides the default (one item, manual tag) by name.
 */
function fakeTagQueries(
    libraryTags: Record<number, string[]>,
    otherNames: string[] = [],
    usage: Record<string, FakeUsage> = {},
) {
    return vi.fn(async (sql: string, params: any[], opts: { onRow: (row: any) => void }) => {
        const row = (...values: unknown[]) => ({ getResultByIndex: (index: number) => values[index] });
        if (sql.trim() === 'SELECT name FROM tags') {
            const all = new Set([...Object.values(libraryTags).flat(), ...otherNames]);
            for (const name of all) opts.onRow(row(name));
            return;
        }
        const [libraryID, ...names] = params;
        const grouped = sql.includes('GROUP BY');
        for (const name of new Set(names)) {
            if (!(libraryTags[libraryID] ?? []).includes(name)) continue;
            const { items, manual } = usage[name] ?? { items: 1, manual: true };
            opts.onRow(grouped ? row(name, items, manual ? 1 : 0) : row(name));
        }
    });
}

describe('similarTagKey', () => {
    it.each([
        ['Machine Learning', 'machine-learning'],
        ['sandwich panel', 'Sandwich  panels'],
        ['therapy', 'therapies'],
        ['gut_microbiome', 'Gut microbiome'],
    ])('treats %s and %s as one name', (a, b) => {
        expect(similarTagKey(a)).toBe(similarTagKey(b));
    });

    it.each([
        ['analysis', 'analysi'],
        ['virus', 'viru'],
        ['p53', 'p63'],
        ['in vitro', 'in vivo'],
    ])('keeps %s apart from %s', (a, b) => {
        expect(similarTagKey(a)).not.toBe(similarTagKey(b));
    });
});

describe('similarExistingTags existing_details', () => {
    beforeEach(() => {
        (globalThis as any).Zotero = { Libraries: { userLibraryID: 1 }, Groups: { getGroupIDFromLibraryID: () => false } };
    });

    it('omits the details when the usage of a reported spelling is unknown', () => {
        const snapshot = {
            existing: new Set<string>(),
            similar: new Map([[similarTagKey('ethics'), ['Ethics', 'ETHICS']]]),
            usage: new Map([['Ethics', { items: 4, automatic: true }]]),
        };

        const report = similarExistingTags(new Map([[1, new Set(['ethics'])]]), new Map([[1, snapshot]]), []);

        expect(report).toEqual([{ tag: 'ethics', library_ref: 'u', existing: ['Ethics', 'ETHICS'] }]);
    });

    it('omits the details for a snapshot without usage', () => {
        const snapshot = { existing: new Set<string>(), similar: new Map([[similarTagKey('ethics'), ['Ethics']]]) };

        const report = similarExistingTags(new Map([[1, new Set(['ethics'])]]), new Map([[1, snapshot]]), []);

        expect(report).toEqual([{ tag: 'ethics', library_ref: 'u', existing: ['Ethics'] }]);
    });
});

describe('executeOrganizeItemsAction similar_existing_tags', () => {
    let previousZotero: any;
    let items: Record<string, ReturnType<typeof makeItem>>;

    function installZotero(queryAsync: any) {
        (globalThis as any).Zotero = {
            Beaver: { libraryScopeInitialized: true, searchableLibraryIds: [1, 7] },
            Libraries: {
                get: vi.fn((id: number) => ({ libraryID: id, name: 'Library', editable: true })),
                userLibraryID: 1,
            },
            Groups: {
                getGroupIDFromLibraryID: vi.fn((id: number) => (id === 7 ? 42 : false)),
                getLibraryIDFromGroupID: vi.fn((id: number) => (id === 42 ? 7 : false)),
            },
            Collections: { get: vi.fn(() => null), getByLibraryAndKey: vi.fn(() => null) },
            Items: {
                loadDataTypes: vi.fn(async () => undefined),
                getByLibraryAndKeyAsync: vi.fn((_lib: number, key: string) => items[key] ?? null),
            },
            DB: {
                executeTransaction: vi.fn(async (fn: () => Promise<void>) => fn()),
                queryAsync,
            },
        };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        items = {};
        previousZotero = (globalThis as any).Zotero;
    });

    afterEach(() => {
        (globalThis as any).Zotero = previousZotero;
    });

    it('reports a new tag that differs from an existing one only in case', async () => {
        installZotero(fakeTagQueries({ 1: ['Machine Learning', 'Ethics'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['machine learning', 'ethics'] } }),
            timeoutCtx(),
        );

        expect(response.success).toBe(true);
        expect(items.AAAAAAAA.state.tags).toEqual(['machine learning', 'ethics']);
        expect(response.result_data?.similar_existing_tags).toEqual([
            {
                tag: 'machine learning',
                library_ref: 'u',
                existing: ['Machine Learning'],
                existing_details: [{ name: 'Machine Learning', items: 1, automatic: false }],
            },
            {
                tag: 'ethics',
                library_ref: 'u',
                existing: ['Ethics'],
                existing_details: [{ name: 'Ethics', items: 1, automatic: false }],
            },
        ]);
    });

    it('stays silent when the added tag already exists in the library', async () => {
        // Both spellings already exist: reusing one of them creates nothing.
        const queryAsync = fakeTagQueries({ 1: ['Machine Learning', 'machine learning'] });
        installZotero(queryAsync);
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['machine learning'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.similar_existing_tags).toBeUndefined();
        // The indexed lookup settles it; no scan of every tag name.
        expect(queryAsync.mock.calls.some(([sql]) => sql === 'SELECT name FROM tags')).toBe(false);
    });

    it('ignores a spelling that exists only in another library', async () => {
        installZotero(fakeTagQueries({ 1: [], 7: ['Machine Learning'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['machine learning'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.similar_existing_tags).toBeUndefined();
    });

    it('names the group library the similar tag lives in', async () => {
        installZotero(fakeTagQueries({ 7: ['Sandwich panels'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', [], 7);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['g42-AAAAAAAA'], tags: { add: ['sandwich panel'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.similar_existing_tags).toEqual([
            {
                tag: 'sandwich panel',
                library_ref: 'g42',
                existing: ['Sandwich panels'],
                existing_details: [{ name: 'Sandwich panels', items: 1, automatic: false }],
            },
        ]);
    });

    it('ignores trashed items when reporting similar spellings, counts and automatic status', async ({ onTestFinished }) => {
        const db = new MockDBConnection();
        onTestFinished(() => db.closeDatabase());
        db.getRawDB().exec(`
            CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER);
            CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
            CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
            INSERT INTO items VALUES (1, 1), (2, 1);
            INSERT INTO deletedItems VALUES (2);
            INSERT INTO tags VALUES (1, 'Ethics'), (2, 'ETHICS');
            INSERT INTO itemTags VALUES (1, 1, 1), (2, 1, 0), (2, 2, 0);
        `);
        installZotero(db.queryAsync.bind(db));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['ethics'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.similar_existing_tags).toEqual([{
            tag: 'ethics',
            library_ref: 'u',
            existing: ['Ethics'],
            existing_details: [{ name: 'Ethics', items: 1, automatic: true }],
        }]);
    });

    it('says how many items carry each existing spelling and whether it is only an imported tag', async () => {
        // An imported keyword, a spelling the user typed, and one that is
        // imported on some items but typed on another.
        installZotero(fakeTagQueries(
            { 1: ['RNA processing', 'RNA-processing', 'RNA Processing'] },
            [],
            {
                'RNA processing': { items: 12, manual: false },
                'RNA-processing': { items: 2, manual: true },
                'RNA Processing': { items: 5, manual: true },
            },
        ));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['rna processing'] } }),
            timeoutCtx(),
        );

        expect(response.success).toBe(true);
        const [entry] = response.result_data?.similar_existing_tags ?? [];
        expect(entry.existing).toEqual(['RNA processing', 'RNA-processing', 'RNA Processing']);
        // Same names, same order as `existing`.
        expect(entry.existing_details?.map(detail => detail.name)).toEqual(entry.existing);
        expect(Object.fromEntries(entry.existing_details!.map(({ name, ...rest }) => [name, rest]))).toEqual({
            'RNA processing': { items: 12, automatic: true },
            'RNA-processing': { items: 2, automatic: false },
            'RNA Processing': { items: 5, automatic: false },
        });
    });

    it('keeps a late manual spelling ahead of automatic ones when only three fit', async () => {
        const spellings = ['Gut microbiome', 'gut-microbiome', 'gut_microbiome', 'Gut Microbiome', 'GUT MICROBIOME'];
        installZotero(fakeTagQueries({ 1: spellings }, [], {
            'gut-microbiome': { items: 3, manual: false },
            'gut_microbiome': { items: 2, manual: false },
            'Gut Microbiome': { items: 7, manual: false },
        }));
        items.AAAAAAAA = makeItem('AAAAAAAA', ['Gut microbiome']);

        const response = await executeOrganizeItemsAction(
            buildRequest({
                item_ids: ['u-AAAAAAAA'],
                tags: { add: ['gut microbiome'], remove: ['Gut microbiome'] },
            }),
            timeoutCtx(),
        );

        const [entry] = response.result_data?.similar_existing_tags ?? [];
        expect(entry.existing).toEqual(['GUT MICROBIOME', 'gut-microbiome', 'gut_microbiome']);
        expect(entry.existing_details).toEqual([
            { name: 'GUT MICROBIOME', items: 1, automatic: false },
            { name: 'gut-microbiome', items: 3, automatic: true },
            { name: 'gut_microbiome', items: 2, automatic: true },
        ]);
    });

    it.each([10, 11])('prioritizes manual matches only on overflow with %i new tags', async (count) => {
        const imported = Array.from({ length: count - 1 }, (_, i) => `Topic ${i}`);
        const added = [...imported.map(name => name.toLowerCase()), 'ethics'];
        installZotero(fakeTagQueries({ 1: [...imported, 'Ethics', 'ETHICS'] }, [], {
            ...Object.fromEntries(imported.map(name => [name, { items: 1, manual: false }])),
            Ethics: { items: 2, manual: false },
        }));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: added } }),
            timeoutCtx(),
        );

        const report = response.result_data?.similar_existing_tags ?? [];
        expect(report.map(entry => entry.tag)).toEqual(count === 10 ? added : ['ethics', ...added.slice(0, 9)]);
        expect(report.find(entry => entry.tag === 'ethics')?.existing).toEqual(['Ethics', 'ETHICS']);
    });

    it.each([true, false])('honors a legacy replacement even for a no-op removal (present: %s)', async (present) => {
        installZotero(fakeTagQueries({ 1: ['Machine Learning'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', present ? ['Machine Learning'] : []);

        const response = await executeOrganizeItemsAction(
            buildRequest({
                item_ids: ['u-AAAAAAAA'],
                tags: { add: ['machine learning'], remove: ['Machine Learning'] },
            }),
            timeoutCtx(),
        );

        expect(items.AAAAAAAA.state.tags).toEqual(['machine learning']);
        expect(response.result_data?.similar_existing_tags).toBeUndefined();
    });

    it('applies the write unchanged when the lookup fails', async () => {
        installZotero(vi.fn(async () => { throw new Error('database is locked'); }));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['machine learning'] } }),
            timeoutCtx(),
        );

        expect(response.success).toBe(true);
        expect(items.AAAAAAAA.state.tags).toEqual(['machine learning']);
        expect(response.result_data?.similar_existing_tags).toBeUndefined();
        // Which tags are new is unknown, so the field is left out.
        expect(response.result_data?.tags_created).toBeUndefined();
    });
});

describe('executeOrganizeItemsAction tags_created', () => {
    let previousZotero: any;
    let items: Record<string, ReturnType<typeof makeItem>>;

    function installZotero(queryAsync: any) {
        (globalThis as any).Zotero = {
            Beaver: { libraryScopeInitialized: true, searchableLibraryIds: [1, 7] },
            Libraries: {
                get: vi.fn((id: number) => ({ libraryID: id, name: 'Library', editable: true })),
                userLibraryID: 1,
            },
            Groups: {
                getGroupIDFromLibraryID: vi.fn((id: number) => (id === 7 ? 42 : false)),
                getLibraryIDFromGroupID: vi.fn((id: number) => (id === 42 ? 7 : false)),
            },
            Collections: { get: vi.fn(() => null), getByLibraryAndKey: vi.fn(() => null) },
            Items: {
                loadDataTypes: vi.fn(async () => undefined),
                getByLibraryAndKeyAsync: vi.fn((_lib: number, key: string) => items[key] ?? null),
            },
            DB: {
                executeTransaction: vi.fn(async (fn: () => Promise<void>) => fn()),
                queryAsync,
            },
        };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        items = {};
        previousZotero = (globalThis as any).Zotero;
    });

    afterEach(() => {
        (globalThis as any).Zotero = previousZotero;
    });

    it('lists the added tags that are new to their library', async () => {
        installZotero(fakeTagQueries({ 1: ['ethics'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', []);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['ethics', 'deep learning'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.tags_created).toEqual([
            { tag: 'deep learning', library_ref: 'u' },
        ]);
    });

    it('reports an empty list when every added tag already existed', async () => {
        installZotero(fakeTagQueries({ 7: ['ethics'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', [], 7);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['g42-AAAAAAAA'], tags: { add: ['ethics'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.tags_created).toEqual([]);
    });

    it('omits the field when the write added no tag', async () => {
        installZotero(fakeTagQueries({ 1: ['ethics'] }));
        items.AAAAAAAA = makeItem('AAAAAAAA', ['ethics']);

        const response = await executeOrganizeItemsAction(
            buildRequest({ item_ids: ['u-AAAAAAAA'], tags: { add: ['ethics'] } }),
            timeoutCtx(),
        );

        expect(response.result_data?.tags_created).toBeUndefined();
    });
});
