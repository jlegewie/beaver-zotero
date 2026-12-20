/**
 * edit_item_tags / edit_item_collections: validation (per-item plan, display
 * preview, per-library collections, annotations), the shared executor (one
 * transaction, no-ops, apply-time re-checks, result_data) and undo.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getDeferredToolPreference: vi.fn(() => 'always_ask'),
    checkLibraryExcluded: (id: number) => (Zotero.Beaver.searchableLibraryIds.includes(id) ? null : { message: `Library ${id} is excluded from Beaver` }),
    excludedLibraryMessage: (id: number) => `Library ${id} is excluded from Beaver`,
    formatCreatorsString: (creators: any[] | undefined) => {
        const names = (creators ?? []).map((c) => c.lastName).filter(Boolean);
        if (names.length === 0) return null;
        if (names.length === 1) return names[0];
        if (names.length === 2) return `${names[0]} & ${names[1]}`;
        return `${names[0]} et al.`;
    },
    extractYear: (date: string | undefined) => {
        const match = date?.match(/(\d{4})/);
        return match ? Number(match[1]) : null;
    },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    applyItemChanges,
    executeItemChangesAction,
    validateItemChangesAction,
} from '../../../src/services/agentDataProvider/actions/organizeItems';
import * as manual from '../../../src/services/manualActions/organizeItemsActions';
import { getDeferredToolPreference } from '../../../src/services/agentDataProvider/utils';
import { toAgentAction } from '@beaver/agent-core/agents/agentActionTypes';

const USER = 1;
const GROUP = 7;
const GROUP_ID = 12345;

let collections: any[];
let items: any[];
let libraries: any[];

const context = () => ({ signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() });
const request = (action_data: any, operation?: string) => ({ request_id: 'test', action_data, operation } as any);
const action = (action_type: string, proposed_data: any, result_data?: any) =>
    toAgentAction({ action_type, proposed_data, result_data });

function collection(libraryID: number, key: string, name: string, parentKey: string | null = null) {
    const row: any = { libraryID, key, name, id: collections.length + 10, parentKey, deleted: false };
    collections.push(row);
    return row;
}

interface ItemOptions {
    tags?: string[];
    memberships?: number[];
    type?: 'regular' | 'attachment' | 'note' | 'annotation';
    parentKey?: string;
    title?: string;
    creators?: string[];
    date?: string;
}

function item(libraryID: number, key: string, options: ItemOptions = {}) {
    const type = options.type ?? 'regular';
    const state = { tags: [...(options.tags ?? [])], memberships: [...(options.memberships ?? [])] };
    const parent = options.parentKey ? items.find((entry) => entry.key === options.parentKey) : null;
    const row: any = {
        id: items.length + 100, key, libraryID, state,
        itemTypeID: { regular: 1, attachment: 2, note: 3, annotation: 4 }[type],
        parentKey: options.parentKey ?? false,
        parentItemID: parent?.id ?? false,
        isTopLevelItem: () => !options.parentKey,
        isRegularItem: () => type === 'regular',
        isAttachment: () => type === 'attachment',
        isNote: () => type === 'note',
        isAnnotation: () => type === 'annotation',
        getTags: () => state.tags.map((tag) => ({ tag })),
        getCollections: () => [...state.memberships],
        addTag: (tag: string) => { if (!state.tags.includes(tag)) state.tags.push(tag); return true; },
        removeTag: (tag: string) => {
            const at = state.tags.indexOf(tag);
            if (at === -1) return false;
            state.tags.splice(at, 1);
            return true;
        },
        addToCollection: (id: number) => { if (!state.memberships.includes(id)) state.memberships.push(id); },
        removeFromCollection: (id: number) => { state.memberships = state.memberships.filter((m) => m !== id); },
        getField: (field: string) => (field === 'title' ? options.title ?? '' : field === 'date' ? options.date ?? '' : ''),
        getDisplayTitle: () => options.title ?? '',
        getNoteTitle: () => options.title ?? '',
        getCreators: () => (options.creators ?? []).map((lastName) => ({ lastName })),
        save: vi.fn(async () => undefined),
        saveTx: vi.fn(async () => undefined),
        setTags: vi.fn((tags: Array<{ tag: string }>) => { state.tags = tags.map((tag) => tag.tag); }),
        setCollections: vi.fn((ids: number[]) => { state.memberships = [...ids]; }),
    };
    items.push(row);
    return row;
}

/** Tag names of every item in a library, as the similar-tag SQL reads them. */
function libraryTagNames(libraryID: number): Set<string> {
    return new Set(items.filter((entry) => entry.libraryID === libraryID).flatMap((entry) => entry.state.tags));
}

beforeEach(() => {
    vi.clearAllMocks();
    collections = [];
    items = [];
    libraries = [USER, GROUP].map((libraryID) => ({ libraryID, editable: true, name: `Library ${libraryID}` }));
    vi.stubGlobal('Zotero', {
        Beaver: { libraryScopeInitialized: true, searchableLibraryIds: [USER, GROUP] },
        Libraries: { userLibraryID: USER, get: (id: number) => libraries.find((l) => l.libraryID === id), getAll: () => libraries },
        Groups: {
            getLibraryIDFromGroupID: (groupID: number) => (groupID === GROUP_ID ? GROUP : false),
            getGroupIDFromLibraryID: (id: number) => (id === GROUP ? GROUP_ID : false),
        },
        ItemTypes: { getName: (id: number) => ({ 1: 'journalArticle', 2: 'attachment', 3: 'note', 4: 'annotation' } as any)[id] },
        Collections: {
            get: (id: number) => collections.find((c) => c.id === id),
            getByLibrary: (id: number) => collections.filter((c) => c.libraryID === id),
            getByLibraryAndKey: (id: number, key: string) => collections.find((c) => c.libraryID === id && c.key === key),
        },
        Items: {
            getByLibraryAndKeyAsync: async (id: number, key: string) => items.find((i) => i.libraryID === id && i.key === key),
            getAsync: async (ids: number[]) => ids.map((id) => items.find((i) => i.id === id)),
            loadDataTypes: vi.fn(async () => undefined),
        },
        DB: {
            executeTransaction: vi.fn(async (fn: () => unknown) => fn()),
            queryAsync: vi.fn(async (sql: string, params: any[], { onRow }: { onRow: (row: any) => void }) => {
                const emit = (...values: unknown[]) => onRow({ getResultByIndex: (index: number) => values[index] });
                if (sql.startsWith('SELECT name FROM tags')) {
                    const all = new Set(items.flatMap((entry) => entry.state.tags));
                    for (const name of all) emit(name);
                    return;
                }
                const [libraryID, ...names] = params;
                const present = libraryTagNames(libraryID);
                for (const name of new Set<string>(names)) {
                    if (!present.has(name)) continue;
                    if (!sql.includes('GROUP BY')) {
                        emit(name);
                        continue;
                    }
                    // Fake items carry only manual tags.
                    const carriers = items.filter((entry) => entry.libraryID === libraryID && entry.state.tags.includes(name));
                    emit(name, carriers.length, 1);
                }
            }),
        },
    });
});

describe('validate edit_item_tags', () => {
    it('returns the per-item plan, a tags-only snapshot and a display preview across libraries', async () => {
        item(USER, 'AAAA1111', { tags: ['inbox'], title: 'Walkable cities', creators: ['Smith', 'Jones'], date: '2021-03-01' });
        item(GROUP, 'BBBB2222', { tags: ['air pollution'], title: 'Clean air' });
        item(USER, 'NOTE0001', { type: 'note', parentKey: 'AAAA1111', title: 'Reading notes' });

        const result = await validateItemChangesAction('edit_item_tags', request({
            items: [
                { item_id: '1-AAAA1111', add_tags: ['to-read', 'walkability'], remove_tags: ['inbox'] },
                { item_id: 'g12345-BBBB2222', add_tags: ['Air Pollution', 'to-read'] },
                { item_id: 'u-NOTE0001', add_tags: ['to-read'] },
            ],
        }, 'auto'));

        expect(result.valid).toBe(true);
        expect(getDeferredToolPreference).toHaveBeenCalledWith('edit_item_tags', undefined, 'auto');
        expect(result.normalized_action_data).toEqual({
            items: [
                { item_id: 'u-AAAA1111', add_tags: ['to-read', 'walkability'], remove_tags: ['inbox'] },
                { item_id: `g${GROUP_ID}-BBBB2222`, add_tags: ['Air Pollution', 'to-read'] },
                { item_id: 'u-NOTE0001', add_tags: ['to-read'] },
            ],
        });
        expect(result.current_value).toEqual({
            'u-AAAA1111': { tags: ['inbox'] },
            [`g${GROUP_ID}-BBBB2222`]: { tags: ['air pollution'] },
            'u-NOTE0001': { tags: [] },
        });
        const preview = result.item_edit_preview!;
        expect(preview.items['u-AAAA1111']).toEqual({ item_type: 'journalArticle', title: 'Walkable cities', creators: 'Smith & Jones', year: 2021 });
        expect(preview.items['u-NOTE0001']).toMatchObject({
            item_type: 'note', title: 'Reading notes',
            parent: { title: 'Walkable cities', creators: 'Smith & Jones', year: 2021 },
        });
        // "New" is per library: both libraries lack to-read.
        expect(preview.new_tags).toEqual(expect.arrayContaining([
            { tag: 'to-read', library_ref: 'u' },
            { tag: 'walkability', library_ref: 'u' },
            { tag: 'Air Pollution', library_ref: `g${GROUP_ID}` },
            { tag: 'to-read', library_ref: `g${GROUP_ID}` },
        ]));
        expect(preview.similar_tags).toEqual([{
            tag: 'Air Pollution',
            library_ref: `g${GROUP_ID}`,
            existing: ['air pollution'],
            existing_details: [{ name: 'air pollution', items: 1, automatic: false }],
        }]);
        expect(preview.collections).toBeUndefined();
    });

    it.each([12, 40, 41])('previews all %i spelling conflicts but reports only ten after apply', async (count) => {
        const tags = Array.from({ length: count }, (_, i) => `topic ${i}`);
        item(USER, 'AAAA1111');
        item(USER, 'BBBB2222', { tags: tags.flatMap(tag => [
            tag.toUpperCase(), tag.replace(' ', '-'), tag.replace(' ', '_'), tag.replace('topic', 'Topic'),
        ]) });
        const data = { items: [{ item_id: 'u-AAAA1111', add_tags: tags }] };

        const validation = await validateItemChangesAction('edit_item_tags', request(data));
        const preview = validation.item_edit_preview?.similar_tags ?? [];
        expect(preview.map(entry => entry.tag)).toEqual(tags);
        for (const entry of preview) {
            expect(entry.existing).toHaveLength(3);
            expect(entry.existing_details?.map(detail => detail.name)).toEqual(entry.existing);
        }

        const result = await applyItemChanges('edit_item_tags', data, context());
        expect(result).toMatchObject({ similar_existing_tags: preview.slice(0, 10) });
    });

    it.each([
        { scenario: 'another library', library: GROUP, present: true, suppressed: false },
        { scenario: 'a no-op removal', library: USER, present: false, suppressed: false },
        { scenario: 'a replacement in the same library', library: USER, present: true, suppressed: true },
    ])('checks actual replacements at preview and apply for $scenario', async ({ library, present, suppressed }) => {
        item(USER, 'AAAA1111');
        item(library, 'BBBB2222', { tags: present ? ['Ethics'] : [] });
        if (!suppressed) item(USER, 'CCCC3333', { tags: ['Ethics'] });
        const data = { items: [
            { item_id: 'u-AAAA1111', add_tags: ['ethics'] },
            { item_id: library === GROUP ? 'g12345-BBBB2222' : 'u-BBBB2222', remove_tags: ['Ethics'] },
        ] };
        const expected = suppressed ? undefined : [{
            tag: 'ethics', library_ref: 'u', existing: ['Ethics'],
            existing_details: [{ name: 'Ethics', items: 1, automatic: false }],
        }];

        const validation = await validateItemChangesAction('edit_item_tags', request(data));
        expect(validation.valid).toBe(true);
        expect(validation.item_edit_preview?.similar_tags).toEqual(expected);

        const result = await applyItemChanges('edit_item_tags', data, context());
        expect(result).toMatchObject({ items_modified: present ? 2 : 1 });
        expect('similar_existing_tags' in result ? result.similar_existing_tags : undefined).toEqual(expected);
    });

    it('rejects an annotation with a pointer to edit_annotations', async () => {
        item(USER, 'AAAA1111');
        item(USER, 'ANNO0001', { type: 'annotation', parentKey: 'AAAA1111' });

        const result = await validateItemChangesAction('edit_item_tags', request({
            items: [{ item_id: 'u-ANNO0001', add_tags: ['x'] }],
        }));

        expect(result).toMatchObject({
            valid: false,
            error_code: 'annotation_not_supported',
            error: "Item 'u-ANNO0001' is an annotation. Tag annotations with edit_annotations.",
        });
    });

    it('reports every bad item in one numbered error', async () => {
        item(USER, 'AAAA1111');
        Zotero.Beaver.searchableLibraryIds = [USER];
        item(GROUP, 'BBBB2222');

        const result = await validateItemChangesAction('edit_item_tags', request({
            items: [
                { item_id: 'u-MISSING1', add_tags: ['x'] },
                { item_id: `g${GROUP_ID}-BBBB2222`, add_tags: ['x'] },
                { item_id: 'u-AAAA1111', add_tags: ['x'] },
            ],
        }));

        expect(result.valid).toBe(false);
        expect(result.error).toContain('2 problems found');
        expect(result.error).toContain('Item not found: u-MISSING1.');
        // The exclusion code survives being mixed with other problems.
        expect(result.error_code).toBe('library_not_searchable');
    });

    it('merges a legacy numeric id with its portable spelling into one entry', async () => {
        item(USER, 'AAAA1111');
        const result = await validateItemChangesAction('edit_item_tags', request({
            items: [
                { item_id: '1-AAAA1111', add_tags: ['a'] },
                { item_id: 'u-AAAA1111', add_tags: ['b'], remove_tags: ['c'] },
            ],
        }));
        expect(result.normalized_action_data).toEqual({ items: [{ item_id: 'u-AAAA1111', add_tags: ['a', 'b'], remove_tags: ['c'] }] });
    });

    it('rejects calls over 100 items before reading any item', async () => {
        const result = await validateItemChangesAction('edit_item_tags', request({
            items: Array.from({ length: 101 }, (_, index) => ({ item_id: `u-K${String(index).padStart(7, '0')}`, add_tags: ['x'] })),
        }));
        expect(result).toMatchObject({ valid: false, error_code: 'too_many_items' });
        expect(result.error).toContain('101');
    });
});

describe('validate edit_item_collections', () => {
    it('resolves each item\'s collections in its own library and previews names and paths', async () => {
        const parent = collection(USER, 'DISS0001', 'Dissertation');
        const methods = collection(USER, 'METH0001', 'Methods', parent.key);
        const inbox = collection(USER, 'INBX0001', 'Inbox');
        const groupReading = collection(GROUP, 'READ0001', 'Reading');
        item(USER, 'AAAA1111', { memberships: [inbox.id], title: 'Walkable cities' });
        item(GROUP, 'BBBB2222', { title: 'Clean air' });

        const result = await validateItemChangesAction('edit_item_collections', request({
            items: [
                { item_id: 'u-AAAA1111', add_to_collections: [`u-${methods.key}`], remove_from_collections: [`u-${inbox.key}`] },
                { item_id: `g${GROUP_ID}-BBBB2222`, add_to_collections: [`g${GROUP_ID}-${groupReading.key}`] },
            ],
        }));

        expect(result.valid).toBe(true);
        expect(result.normalized_action_data).toEqual({
            items: [
                { item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['u-INBX0001'] },
                { item_id: `g${GROUP_ID}-BBBB2222`, add_to_collections: [`g${GROUP_ID}-READ0001`] },
            ],
        });
        expect(result.current_value).toEqual({
            'u-AAAA1111': { collections: ['u-INBX0001'] },
            [`g${GROUP_ID}-BBBB2222`]: { collections: [] },
        });
        expect(result.item_edit_preview?.collections).toEqual({
            'u-METH0001': { name: 'Methods', path: 'Dissertation / Methods' },
            'u-INBX0001': { name: 'Inbox' },
            [`g${GROUP_ID}-READ0001`]: { name: 'Reading' },
        });
        expect(result.item_edit_preview?.new_tags).toBeUndefined();
    });

    it('names the item, the collection and both libraries for a collection of another library', async () => {
        const groupReading = collection(GROUP, 'READ0001', 'Reading');
        item(USER, 'AAAA1111');

        const result = await validateItemChangesAction('edit_item_collections', request({
            items: [{ item_id: 'u-AAAA1111', add_to_collections: [`g${GROUP_ID}-${groupReading.key}`] }],
        }));

        expect(result.valid).toBe(false);
        expect(result.error_code).toBe('collection_library_mismatch');
        expect(result.error).toContain(`'g${GROUP_ID}-READ0001'`);
        expect(result.error).toContain(`library 'g${GROUP_ID}'`);
        expect(result.error).toContain("item 'u-AAAA1111' is in library 'u'");
    });

    it('rejects adding and removing the same collection through two spellings', async () => {
        collection(USER, 'METH0001', 'Methods');
        item(USER, 'AAAA1111');
        const result = await validateItemChangesAction('edit_item_collections', request({
            items: [{ item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['1-METH0001'] }],
        }));
        expect(result).toMatchObject({ valid: false, error_code: 'opposing_changes' });
    });

    it('refuses at apply time a collection both added and removed through two spellings', async () => {
        collection(USER, 'METH0001', 'Methods');
        item(USER, 'AAAA1111');
        await expect(applyItemChanges('edit_item_collections', {
            items: [{ item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['1-METH0001'] }],
        }, context())).rejects.toMatchObject({ code: 'opposing_changes' });
        expect(Zotero.DB.executeTransaction).not.toHaveBeenCalled();
    });

    it('names a missing collection once even when several items ask for it', async () => {
        item(USER, 'AAAA1111');
        item(USER, 'BBBB2222');
        const result = await validateItemChangesAction('edit_item_collections', request({
            items: [
                { item_id: 'u-AAAA1111', add_to_collections: ['u-GONE0001'] },
                { item_id: 'u-BBBB2222', add_to_collections: ['u-GONE0001'] },
            ],
        }));
        expect(result).toMatchObject({ valid: false, error_code: 'collection_not_found' });
        expect(result.error?.match(/GONE0001/g)).toHaveLength(1);
    });

    it('sends a child item to its parent', async () => {
        collection(USER, 'METH0001', 'Methods');
        item(USER, 'AAAA1111');
        item(USER, 'ATTA0001', { type: 'attachment', parentKey: 'AAAA1111' });
        const result = await validateItemChangesAction('edit_item_collections', request({
            items: [{ item_id: 'u-ATTA0001', add_to_collections: ['u-METH0001'] }],
        }));
        expect(result).toMatchObject({ valid: false, error_code: 'item_not_top_level' });
        expect(result.error).toContain("parent item 'u-AAAA1111'");
    });
});

describe('apply edit_item_tags', () => {
    it('writes only real changes in one transaction and reports them per item', async () => {
        item(USER, 'AAAA1111', { tags: ['inbox', 'walkability'] });
        item(GROUP, 'BBBB2222', { tags: ['air pollution'] });
        item(USER, 'CCCC3333', { tags: ['to-read'] });

        const result = await applyItemChanges('edit_item_tags', {
            items: [
                { item_id: 'u-AAAA1111', add_tags: ['to-read', 'walkability'], remove_tags: ['inbox', 'absent'] },
                { item_id: `g${GROUP_ID}-BBBB2222`, add_tags: ['Air Pollution'] },
                { item_id: 'u-CCCC3333', add_tags: ['to-read'] },
                { item_id: 'u-GONE0001', add_tags: ['to-read'] },
            ],
        }, context());

        expect(Zotero.DB.executeTransaction).toHaveBeenCalledTimes(1);
        expect(result).toEqual({
            items_modified: 2,
            item_changes: {
                'u-AAAA1111': { added: ['to-read'], removed: ['inbox'] },
                [`g${GROUP_ID}-BBBB2222`]: { added: ['Air Pollution'] },
            },
            tags_added: ['to-read', 'Air Pollution'],
            tags_removed: ['inbox'],
            // to-read already exists in the personal library (on CCCC3333).
            tags_created: [{ tag: 'Air Pollution', library_ref: `g${GROUP_ID}` }],
            similar_existing_tags: [{
                tag: 'Air Pollution',
                library_ref: `g${GROUP_ID}`,
                existing: ['air pollution'],
                existing_details: [{ name: 'air pollution', items: 1, automatic: false }],
            }],
            unchanged_items: ['u-CCCC3333'],
            skipped_items: ['u-GONE0001'],
            current_state: {
                'u-AAAA1111': { tags: ['inbox', 'walkability'] },
                [`g${GROUP_ID}-BBBB2222`]: { tags: ['air pollution'] },
                'u-CCCC3333': { tags: ['to-read'] },
            },
        });
        expect(items[0].state.tags).toEqual(['walkability', 'to-read']);
        expect(items[2].save).not.toHaveBeenCalled();
    });

    it('reports tags_created as [] when every added tag already existed', async () => {
        item(USER, 'AAAA1111', { tags: [] });
        item(USER, 'BBBB2222', { tags: ['to-read'] });
        const result = await applyItemChanges('edit_item_tags', {
            items: [{ item_id: 'u-AAAA1111', add_tags: ['to-read'] }],
        }, context()) as any;
        expect(result.tags_created).toEqual([]);
    });

    it('rolls every item back when one save fails', async () => {
        const first = item(USER, 'AAAA1111', { tags: ['keep'] });
        const second = item(USER, 'BBBB2222', { tags: [] });
        second.save.mockRejectedValueOnce(new Error('disk full'));

        const response = await executeItemChangesAction('edit_item_tags', {
            request_id: 'r', action_data: {
                items: [
                    { item_id: 'u-AAAA1111', add_tags: ['x'] },
                    { item_id: 'u-BBBB2222', add_tags: ['x'] },
                ],
            },
        } as any, context());

        expect(response).toMatchObject({ success: false, error_code: 'transaction_failed' });
        expect(first.setTags).toHaveBeenCalledWith([{ tag: 'keep' }]);
        expect(first.state.tags).toEqual(['keep']);
    });

    it('loads tags and collections of an item from a library Zotero has not opened yet', async () => {
        const target = item(GROUP, 'BBBB2222', { tags: ['old'] });
        let loaded = false;
        const getTags = target.getTags;
        target.getTags = () => {
            if (!loaded) throw new Error("'tags' not loaded for item");
            return getTags();
        };
        vi.mocked(Zotero.Items.loadDataTypes).mockImplementation(async () => { loaded = true; });

        const result = await applyItemChanges('edit_item_tags', {
            items: [{ item_id: `g${GROUP_ID}-BBBB2222`, add_tags: ['new'] }],
        }, context());

        expect(Zotero.Items.loadDataTypes).toHaveBeenCalledWith([target], ['tags', 'collections']);
        expect(result.items_modified).toBe(1);
    });

    it('records tag names as Zotero stores them: trimmed and NFC', async () => {
        item(USER, 'AAAA1111', { tags: ['café'] });
        const result = await applyItemChanges('edit_item_tags', {
            items: [{ item_id: 'u-AAAA1111', add_tags: [' cafe\u0301 ', 'new '] }],
        }, context());
        expect(result).toMatchObject({ item_changes: { 'u-AAAA1111': { added: ['new'] } } });
    });

    it('restores trashed-collection memberships when the transaction rolls back', async () => {
        const trashed = collection(USER, 'TRSH0001', 'Old');
        trashed.deleted = true;
        const target = item(USER, 'AAAA1111', { memberships: [trashed.id] });
        target.getCollections = (includeTrashed?: boolean) => target.state.memberships
            .filter((id: number) => includeTrashed || !collections.find((c) => c.id === id)?.deleted);
        target.save.mockRejectedValueOnce(new Error('disk full'));

        await expect(applyItemChanges('edit_item_tags', {
            items: [{ item_id: 'u-AAAA1111', add_tags: ['x'] }],
        }, context())).rejects.toMatchObject({ code: 'transaction_failed' });

        expect(target.setCollections).toHaveBeenCalledWith([trashed.id]);
    });

    it('keeps organize_items tag names as sent', async () => {
        const target = item(USER, 'AAAA1111', { tags: ['café'] });
        const result = await applyItemChanges('organize_items', {
            item_ids: ['u-AAAA1111'], tags: { remove: [' cafe\u0301 '] },
        }, context());
        expect(result).toMatchObject({ unchanged_items: ['u-AAAA1111'] });
        expect(target.state.tags).toEqual(['café']);
    });

    it('rejects tag spellings that add and remove the same stored tag', async () => {
        item(USER, 'AAAA1111');
        const data = { items: [{ item_id: 'u-AAAA1111', add_tags: ['cafe\u0301'], remove_tags: ['café'] }] };
        expect(await validateItemChangesAction('edit_item_tags', request(data)))
            .toMatchObject({ valid: false, error_code: 'opposing_changes' });
        await expect(applyItemChanges('edit_item_tags', data, context()))
            .rejects.toMatchObject({ code: 'opposing_changes' });
        expect(Zotero.DB.executeTransaction).not.toHaveBeenCalled();
    });

    it('refuses at apply time a library excluded after approval', async () => {
        item(USER, 'AAAA1111');
        Zotero.Beaver.searchableLibraryIds = [GROUP];
        const response = await executeItemChangesAction('edit_item_tags', {
            request_id: 'r', action_data: { items: [{ item_id: 'u-AAAA1111', add_tags: ['x'] }] },
        } as any, context());
        expect(response.success).toBe(false);
        expect(items[0].save).not.toHaveBeenCalled();
    });
});

describe('apply edit_item_collections', () => {
    it('re-checks memberships at apply time and records portable ids', async () => {
        const methods = collection(USER, 'METH0001', 'Methods');
        const inbox = collection(USER, 'INBX0001', 'Inbox');
        const reading = collection(GROUP, 'READ0001', 'Reading');
        // Moved out of the inbox by the user while the card waited.
        const moved = item(USER, 'AAAA1111', { memberships: [] });
        const filed = item(USER, 'BBBB2222', { memberships: [inbox.id] });
        const group = item(GROUP, 'CCCC3333', { memberships: [reading.id] });

        const result = await applyItemChanges('edit_item_collections', {
            items: [
                { item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['u-INBX0001'] },
                { item_id: 'u-BBBB2222', add_to_collections: ['u-METH0001'], remove_from_collections: ['u-INBX0001'] },
                { item_id: `g${GROUP_ID}-CCCC3333`, add_to_collections: [`g${GROUP_ID}-READ0001`] },
            ],
        }, context());

        expect(result).toEqual({
            items_modified: 2,
            item_changes: {
                'u-AAAA1111': { added: ['u-METH0001'] },
                'u-BBBB2222': { added: ['u-METH0001'], removed: ['u-INBX0001'] },
            },
            collections_added: ['u-METH0001'],
            collections_removed: ['u-INBX0001'],
            unchanged_items: [`g${GROUP_ID}-CCCC3333`],
            current_state: {
                'u-AAAA1111': { collections: [] },
                'u-BBBB2222': { collections: ['u-INBX0001'] },
                [`g${GROUP_ID}-CCCC3333`]: { collections: [`g${GROUP_ID}-READ0001`] },
            },
        });
        expect(moved.state.memberships).toEqual([methods.id]);
        expect(filed.state.memberships).toEqual([methods.id]);
        expect(group.state.memberships).toEqual([reading.id]);
    });

    it('fails before writing when a destination was deleted after approval', async () => {
        const methods = collection(USER, 'METH0001', 'Methods');
        item(USER, 'AAAA1111');
        methods.deleted = true;
        const response = await executeItemChangesAction('edit_item_collections', {
            request_id: 'r', action_data: { items: [{ item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'] }] },
        } as any, context());
        expect(response).toMatchObject({ success: false, error_code: 'collection_not_found' });
        expect(Zotero.DB.executeTransaction).not.toHaveBeenCalled();
    });

    it('treats a source deleted after approval as already left', async () => {
        collection(USER, 'METH0001', 'Methods');
        const inbox = collection(USER, 'INBX0001', 'Inbox');
        item(USER, 'AAAA1111');
        inbox.deleted = true;
        const result = await applyItemChanges('edit_item_collections', {
            items: [{ item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['u-INBX0001'] }],
        }, context());
        expect(result).toMatchObject({ items_modified: 1, item_changes: { 'u-AAAA1111': { added: ['u-METH0001'] } } });
    });
});

describe('undo', () => {
    it('reverts only the tags an edit_item_tags apply changed', async () => {
        const target = item(USER, 'AAAA1111', { tags: ['inbox', 'kept'] });
        const data = { items: [{ item_id: 'u-AAAA1111', add_tags: ['kept', 'new'], remove_tags: ['inbox'] }] };
        const result = await manual.executeOrganizeItemsAction(action('edit_item_tags', data));
        expect(target.state.tags).toEqual(['kept', 'new']);
        // A tag the user added afterwards survives the undo.
        target.state.tags.push('later');

        await manual.undoOrganizeItemsAction(action('edit_item_tags', data, result));

        expect(target.state.tags.sort()).toEqual(['inbox', 'kept', 'later']);
        expect(target.saveTx).toHaveBeenCalledTimes(1);
    });

    it('restores collection memberships, leaving tags untouched', async () => {
        const methods = collection(USER, 'METH0001', 'Methods');
        const inbox = collection(USER, 'INBX0001', 'Inbox');
        const target = item(USER, 'AAAA1111', { memberships: [inbox.id], tags: ['inbox'] });
        const data = { items: [{ item_id: 'u-AAAA1111', add_to_collections: ['u-METH0001'], remove_from_collections: ['u-INBX0001'] }] };
        const result = await manual.executeOrganizeItemsAction(action('edit_item_collections', data));
        expect(target.state.memberships).toEqual([methods.id]);

        await manual.undoOrganizeItemsAction(action('edit_item_collections', data, result));

        expect(target.state.memberships).toEqual([inbox.id]);
        expect(target.state.tags).toEqual(['inbox']);
    });

    it('leaves an item the apply skipped, even when it exists by undo time', async () => {
        item(USER, 'AAAA1111', { tags: [] });
        const data = {
            items: [{ item_id: 'u-AAAA1111', add_tags: ['x'] }, { item_id: 'u-LATE0001', add_tags: ['x'] }],
            current_state: { 'u-AAAA1111': { tags: [] }, 'u-LATE0001': { tags: [] } },
        };
        const result = await manual.executeOrganizeItemsAction(action('edit_item_tags', data));
        expect(result).toMatchObject({ skipped_items: ['u-LATE0001'] });
        const late = item(USER, 'LATE0001', { tags: ['x'] });

        await manual.undoOrganizeItemsAction(action('edit_item_tags', data, result));

        expect(items[0].state.tags).toEqual([]);
        expect(late.state.tags).toEqual(['x']);
        expect(late.saveTx).not.toHaveBeenCalled();
    });

    it('reverses the recorded changes', async () => {
        const target = item(USER, 'AAAA1111', { tags: ['x'] });
        await manual.undoOrganizeItemsAction(action('edit_item_tags',
            { items: [{ item_id: 'u-AAAA1111', add_tags: ['x'] }] },
            { items_modified: 1, item_changes: { 'u-AAAA1111': { added: ['x'] } } }));
        expect(target.state.tags).toEqual([]);
    });
});
