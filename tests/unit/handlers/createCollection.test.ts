import { installMutationInstance } from '../../helpers/mutationInstance';
/**
 * Unit tests for create_collection validate + execute handlers, focused on
 * dual-form item_ids[] parsing (portable "<library_ref>-<key>" vs legacy
 * "<library_id>-<key>") and the same-library mismatch check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(() => [1, 100]) },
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

import {
    validateCreateCollectionAction,
    executeCreateCollectionAction,
} from '../../../src/services/agentDataProvider/actions/createCollection';
import type { WSAgentActionValidateRequest, WSAgentActionExecuteRequest } from '@beaver/agent-core/protocol/agentProtocol';

function makeItem(libraryID: number, key: string) {
    return {
        id: `${libraryID}:${key}`,
        libraryID,
        key,
        isAttachment: () => false,
        isNote: () => false,
        isAnnotation: () => false,
        addToCollection: vi.fn(),
        save: vi.fn(async () => undefined),
    };
}

function buildValidateRequest(actionData: Record<string, any>): WSAgentActionValidateRequest {
    return {
        type: 'agent_action_validate_request',
        request_id: 'req-1',
        action_type: 'create_collection',
        action_data: actionData,
    } as unknown as WSAgentActionValidateRequest;
}

describe('validateCreateCollectionAction', () => {
    let previousZotero: any;

    beforeEach(() => {
        vi.clearAllMocks();
        previousZotero = (globalThis as any).Zotero;
        (globalThis as any).Zotero = {
            Libraries: {
                get: vi.fn((id: number) =>
                    id === 1 || id === 100
                        ? { libraryID: id, name: id === 1 ? 'My Library' : 'Group Library', editable: true }
                        : null
                ),
                getAll: vi.fn(() => [
                    { libraryID: 1, name: 'My Library', editable: true },
                    { libraryID: 100, name: 'Group Library', editable: true },
                ]),
                userLibraryID: 1,
            },
            // Group 12345 <-> local library 100. Any other group id is unknown.
            Groups: {
                getGroupIDFromLibraryID: vi.fn((libId: number) => (libId === 100 ? 12345 : false)),
                getLibraryIDFromGroupID: vi.fn((groupId: number) => (groupId === 12345 ? 100 : false)),
            },
            Collections: {
                getByLibrary: vi.fn(() => []),
                getByLibraryAndKey: vi.fn(() => null),
            },
            Items: {
                getByLibraryAndKeyAsync: vi.fn((libId: number, key: string) => makeItem(libId, key)),
            },
        };

    installMutationInstance();
    (Zotero as any).Beaver.searchableLibraryIds = [1, 100];
});

    afterEach(() => {
        (globalThis as any).Zotero = previousZotero;
    });

    it('rejects a trashed parent before approval', async () => {
        vi.mocked(Zotero.Collections.getByLibraryAndKey).mockReturnValue({
            deleted: true, libraryID: 1, key: 'PARENT01', name: 'Parent', id: 2,
        } as any);
        const response = await validateCreateCollectionAction(buildValidateRequest({
            name: 'Child', parent_key: 'PARENT01',
        }));
        expect(response.valid).toBe(false);
        expect(response.error_code).toBe('parent_not_found');
    });

    it('accepts a portable "u-<key>" item_id resolving to the default (personal) target library', async () => {
        const res = await validateCreateCollectionAction(
            buildValidateRequest({ name: 'New Collection', item_ids: ['u-ABCD1234'] })
        );
        expect(res.valid).toBe(true);
    });

    it('accepts a portable "g<id>-<key>" item_id resolving to a matching group target library', async () => {
        const res = await validateCreateCollectionAction(
            buildValidateRequest({
                library_ref: 'g12345',
                name: 'New Collection',
                item_ids: ['g12345-GRPITEM1'],
            })
        );
        expect(res.valid).toBe(true);
    });

    it('accepts a legacy numeric item_id matching the target library', async () => {
        const res = await validateCreateCollectionAction(
            buildValidateRequest({ name: 'New Collection', item_ids: ['1-ABCD1234'] })
        );
        expect(res.valid).toBe(true);
    });

    it('rejects an item_id resolving to a different library with item_library_mismatch', async () => {
        // item_ids resolves to library 100 (group), but the target defaults
        // to the personal library (1) since no library params were given.
        const res = await validateCreateCollectionAction(
            buildValidateRequest({ name: 'New Collection', item_ids: ['g12345-GRPITEM1'] })
        );
        expect(res.valid).toBe(false);
        expect(res.error_code).toBe('item_library_mismatch');
    });

    it('rejects an unresolvable portable group item_id with library_unavailable, not a mismatch', async () => {
        const res = await validateCreateCollectionAction(
            buildValidateRequest({ name: 'New Collection', item_ids: ['g99999-ZZZZ0000'] })
        );
        expect(res.valid).toBe(false);
        expect(res.error_code).toBe('library_unavailable');
    });

    it('rejects a malformed item_id', async () => {
        const res = await validateCreateCollectionAction(
            buildValidateRequest({ name: 'New Collection', item_ids: ['not-valid-###'] })
        );
        expect(res.valid).toBe(false);
        expect(res.error_code).toBe('invalid_item_id');
    });
});

describe('executeCreateCollectionAction', () => {
    const ctx: any = { signal: { aborted: false }, timeoutSeconds: 25, startTime: Date.now() };
    let previousZotero: any;

    beforeEach(() => {
        vi.clearAllMocks();
        previousZotero = (globalThis as any).Zotero;
        (globalThis as any).Zotero = {
            Libraries: {
                get: vi.fn(() => ({ libraryID: 1, name: 'My Library', editable: true })),
                userLibraryID: 1,
            },
            Collection: vi.fn(function (this: any, params: any) {
                this.name = params.name;
                this.libraryID = params.libraryID;
                this.parentID = params.parentID;
                this.key = 'NEWCOLL1';
                this.saveTx = vi.fn(async () => undefined);
                this.save = vi.fn(async () => undefined);
                this.eraseTx = vi.fn(async () => undefined);
                this.loadDataType = vi.fn(async () => undefined);
            }),
            Collections: {
                getByLibrary: vi.fn(() => []), getByLibraryAndKey: vi.fn(() => null) },
            Items: {
                getByLibraryAndKeyAsync: vi.fn((libId: number, key: string) => makeItem(libId, key)),
            },
            DB: {
                executeTransaction: vi.fn(async (fn: any) => fn()),
            },
        };

    installMutationInstance();
    (Zotero as any).Beaver.searchableLibraryIds = [1, 100];
});

    afterEach(() => {
        (globalThis as any).Zotero = previousZotero;
    });

    function buildExecuteRequest(actionData: Record<string, any>): WSAgentActionExecuteRequest {
        return {
            type: 'agent_action_execute_request',
            request_id: 'e1',
            action_type: 'create_collection',
            action_data: actionData,
        } as unknown as WSAgentActionExecuteRequest;
    }

    it('rejects a parent trashed after validation without creating a collection', async () => {
        vi.mocked(Zotero.Collections.getByLibraryAndKey).mockReturnValue({
            deleted: true, libraryID: 1, key: 'PARENT01', name: 'Parent', id: 2,
        } as any);
        const response = await executeCreateCollectionAction(buildExecuteRequest({
            name: 'Child', parent_key: 'PARENT01',
        }), ctx);
        expect(response.success).toBe(false);
        expect(response.error_code).toBe('parent_not_found');
        expect(Zotero.Collection).not.toHaveBeenCalled();
    });

    it('adds items resolved via both portable and legacy item_id forms', async () => {
        const res = await executeCreateCollectionAction(
            buildExecuteRequest({ name: 'New Collection', item_ids: ['u-ABCD1234', '1-EFGH5678'] }),
            ctx
        );
        expect(res.success).toBe(true);
        expect(res.result_data?.items_added).toBe(2);
        expect(res.result_data?.skipped_item_ids).toEqual([]);
    });

    it.each(['stop', 'exclude'])('refuses an empty collection after a queued %s', async change => {
        let stopped = false;
        vi.mocked(Zotero.DB.executeTransaction as any).mockImplementationOnce(async fn => {
            if (change === 'exclude') Zotero.Beaver.searchableLibraryIds = [];
            else stopped = true;
            return fn();
        });
        const result = await executeCreateCollectionAction(buildExecuteRequest({ name: 'New Collection' }), {
            ...ctx, assertCurrent: () => { if (stopped) throw new Error('Stopped'); },
        });
        expect(result.success).toBe(false);
        expect(vi.mocked(Zotero.Collection as any).mock.instances[0].save).not.toHaveBeenCalled();
    });

    it('checks its run before each item it adds, so a stopped run ends the one transaction that also saves the collection within one save', async () => {
        let added = 0;
        const stopping: any = {
            ...ctx,
            // The run's socket closes (Zotero quitting) once the first item is added.
            assertCurrent: () => { if (added >= 1) throw Object.assign(new Error('Request connection closed'), { code: 'operation_cancelled' }); },
        };
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync as any).mockImplementation((libId: number, key: string) => ({
            ...makeItem(libId, key),
            save: vi.fn(async () => { added++; }),
        }));
        const res = await executeCreateCollectionAction(
            buildExecuteRequest({ name: 'New Collection', item_ids: ['u-ABCD1234', 'u-EFGH5678', 'u-IJKL9012'] }),
            stopping,
        );
        expect(res.success).toBe(false);
        expect(added).toBe(1);
        // The collection is saved in the same transaction, which fails with it: Zotero rolls both back.
        const collection = vi.mocked(Zotero.Collection as any).mock.instances[0];
        expect(collection.save).toHaveBeenCalledOnce();
        expect(collection.saveTx).not.toHaveBeenCalled();
        expect(vi.mocked(Zotero.DB.executeTransaction)).toHaveBeenCalledOnce();
    });

    it('skips an item_id whose portable library ref is unresolvable on this device', async () => {
        const res = await executeCreateCollectionAction(
            buildExecuteRequest({ name: 'New Collection', item_ids: ['u-ABCD1234', 'g99999-ZZZZ0000'] }),
            ctx
        );
        expect(res.success).toBe(true);
        expect(res.result_data?.items_added).toBe(1);
        expect(res.result_data?.skipped_item_ids).toEqual(['g99999-ZZZZ0000']);
    });
});

describe('a create_collection stopped after some of its item saves', () => {
    let previousZotero: any;
    beforeEach(() => { previousZotero = (globalThis as any).Zotero; });
    afterEach(() => { (globalThis as any).Zotero = previousZotero; });

    it.each([2, 5])('rolls back database and memory when stopped during save %i of five', async stopAfter => {
        const { MockDBConnection } = await import('../../mocks/mockDBConnection');
        const db = new MockDBConnection();
        await db.queryAsync('CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER)');
        await db.queryAsync('INSERT INTO collectionItems VALUES (9, 1)');
        let saves = 0;
        const readCollections = async (itemId: number) =>
            (await db.queryAsync('SELECT collectionID FROM collectionItems WHERE itemID = ?', [itemId]) as any[]).map((row) => row.collectionID);
        const items = [1, 2, 3, 4, 5].map((id) => {
            const item: any = {
                ...makeItem(1, `ITEMKEY${id}`), id,
                collections: id === 1 ? [9] : [],
                // As Zotero's: `reload(types, true)` reads them from the database again.
                async reload(types: string[], reloadUnchanged: boolean) {
                    if (types.includes('collections') && reloadUnchanged) item.collections = await readCollections(id);
                },
                addToCollection(collectionId: number) { if (!item.collections.includes(collectionId)) item.collections.push(collectionId); },
                async save() {
                    for (const collectionId of item.collections) {
                        await db.queryAsync('INSERT INTO collectionItems SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM collectionItems WHERE collectionID = ? AND itemID = ?)', [collectionId, id, collectionId, id]);
                    }
                    saves++;
                },
            };
            return item;
        });
        const before = items.map((item) => [...item.collections]);
        (globalThis as any).Zotero = {
            ...previousZotero,
            Libraries: { get: vi.fn(() => ({ libraryID: 1, name: 'My Library', editable: true })), userLibraryID: 1 },
            Collection: vi.fn(function (this: any, params: any) {
                Object.assign(this, params, { key: 'NEWCOLL1', id: 477 });
                this.save = vi.fn(async () => 477);
                this.loadDataType = vi.fn(async () => undefined);
            }),
            Collections: { getByLibrary: vi.fn(() => []), getByLibraryAndKey: vi.fn(() => null) },
            Items: {
                getByLibraryAndKeyAsync: vi.fn(async (_libraryId: number, key: string) => items.find((item) => item.key === key)),
                // As Zotero's: an item whose collections are loaded already is skipped.
                loadDataTypes: vi.fn(async () => undefined),
            },
            DB: { executeTransaction: (fn: () => Promise<void>) => db.executeTransaction(fn) },
        };
        installMutationInstance();
        (Zotero as any).Beaver.searchableLibraryIds = [1];
        const stopping: any = {
            signal: { aborted: false }, timeoutSeconds: 25, startTime: Date.now(),
            assertCurrent: () => { if (saves >= stopAfter) throw Object.assign(new Error('Request connection closed'), { code: 'operation_cancelled' }); },
        };

        const res = await executeCreateCollectionAction({
            type: 'agent_action_execute_request', request_id: 'e1', action_type: 'create_collection',
            action_data: { name: 'New Collection', item_ids: items.map((item) => `u-${item.key}`) },
        } as any, stopping);

        expect(res.success).toBe(false);
        expect(saves).toBe(stopAfter);
        expect(await db.queryAsync('SELECT collectionID, itemID FROM collectionItems')).toEqual([{ collectionID: 9, itemID: 1 }]);
        expect(items.map((item) => item.collections)).toEqual(before);
    });
});
