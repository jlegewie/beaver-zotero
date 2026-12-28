/** Note validation resolves collections before applying a default library. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));
vi.mock('../../../src/utils/zoteroUtils', () => ({
    safeIsInTrash: vi.fn(),
    safeFileExists: vi.fn(),
    isLinkedUrlAttachment: vi.fn(),
}));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: vi.fn(),
}));
vi.mock('../../../src/utils/webAPI', () => ({
    isAttachmentOnServer: vi.fn(),
}));
vi.mock('../../../react/utils/popupMessageUtils', () => ({
    addPopupMessageAtom: {},
}));
vi.mock('../../../react/utils/sourceUtils', () => ({
    wasItemAddedBeforeLastSync: vi.fn(),
}));
vi.mock('../../../react/atoms/deferredToolPreferences', () => ({
    deferredToolPreferencesAtom: {},
}));
vi.mock('../../../src/utils/agentItemSupport', () => ({
    isAgentSupportedItem: vi.fn(),
}));
vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(() => [1, 100]) },
}));
vi.mock('@beaver/agent-core/run-state/atoms', () => ({
    activeRunAtom: Symbol('activeRunAtom'),
}));
vi.mock('../../../react/atoms/profile', () => ({
    searchableLibraryIdsAtom: Symbol('searchableLibraryIdsAtom'),
}));
vi.mock('../../../src/services/documentExtraction/attachmentInfo', () => ({
    getAttachmentInfo: vi.fn(),
}));
vi.mock('../../../src/services/documentExtraction/attachmentInfoBatch', () => ({
    getBestAttachmentBatch: vi.fn(),
    prepareAttachmentInfoBatchData: vi.fn(),
    processAttachmentInfoBatch: vi.fn(),
}));
vi.mock('../../../src/services/documentExtraction', () => ({
    loadPdfData: vi.fn(),
    isRemoteAccessAvailable: vi.fn(),
    validateZoteroItemReference: vi.fn(),
    checkRemotePdfSize: vi.fn(),
    preflightCachedPdfMeta: vi.fn(),
    resolveToPdfAttachment: vi.fn(),
    resolveToImageAttachment: vi.fn(),
}));

vi.mock('../../../src/utils/noteCitationExpand', () => ({ preloadNotePageLabels: vi.fn() }));
vi.mock('../../../src/utils/noteEditorIO', () => ({ getLatestNoteHtml: vi.fn() }));
vi.mock('../../../src/utils/noteHtmlSimplifier', () => ({ getOrSimplify: vi.fn() }));
vi.mock('../../../src/services/agentDataProvider/lookupZoteroReferences', () => ({ lookupZoteroReferences: vi.fn() }));
vi.mock('../../../src/services/agentDataProvider/actions/noteCitationRendering', () => ({
    INVALID_NOTE_CITATION_CODE: 'invalid_citation',
    checkNoteMarkdownCitations: vi.fn(async () => ({ error: null, warnings: [] })),
    renderNoteMarkdown: vi.fn(async (markdown: string) => ({ html: markdown, warnings: [] })),
    wrapNewNoteHtml: vi.fn((html: string) => html),
}));

import { validateCreateNoteAction } from '../../../src/services/agentDataProvider/actions/createNote';
const personal = { id: 10, libraryID: 1, key: 'USER2345', name: 'Shared' };
const group = { id: 20, libraryID: 7, key: 'GROUP234', name: 'Group only' };
let previous: any;
let collections: any[];
beforeEach(() => {
    previous = (globalThis as any).Zotero;
    collections = [personal, group, { id: 21, libraryID: 7, key: 'OTHER234', name: 'Shared' }];
    const libraries = [{ libraryID: 1, name: 'Personal', editable: true }, { libraryID: 7, name: 'Group', editable: true }];
    (globalThis as any).Zotero = {
        Beaver: { libraryScopeInitialized: true, searchableLibraryIds: [1, 7] },
        Libraries: { userLibraryID: 1, userLibrary: libraries[0], getAll: () => libraries, get: (id: number) => libraries.find(l => l.libraryID === id) },
        Groups: { getLibraryIDFromGroupID: (id: number) => id === 12345 ? 7 : false, getGroupIDFromLibraryID: (id: number) => id === 7 ? 12345 : false },
        Collections: {
            get: (id: number) => collections.find(c => c.id === id),
            getByLibraryAndKey: (id: number, key: string) => collections.find(c => c.libraryID === id && c.key === key),
            getByLibrary: (id: number) => collections.filter(c => c.libraryID === id),
        },
        Utilities: { isValidObjectKey: (key: string) => /^[A-Z0-9]{8}$/.test(key) },
    };
});
afterEach(() => { (globalThis as any).Zotero = previous; });
const validate = (data: any) => validateCreateNoteAction({
    event: 'agent_action_validate', request_id: 'r', action_type: 'create_note',
    action_data: { title: 'Note', content: 'Body', ...data },
    operation: { preference: () => 'always_ask' },
} as any);

it.each(['g12345-GROUP234', 'GROUP234', 'Group only'])('infers a group target from %s without an explicit library', async collection => {
    const result = await validate({ collections: [collection] });
    expect(result.valid).toBe(true);
    expect(result.normalized_action_data).toMatchObject({ library_id: 7, library_ref: 'g12345', collection_keys: ['GROUP234'] });
});
it('rejects an ambiguous name instead of using the default library to settle it', async () => {
    await expect(validate({ collections: ['Shared'] })).rejects.toMatchObject({ code: 'ambiguous_collection' });
    expect((await validate({ library_id: 1, collections: ['Shared'] })).normalized_action_data).toMatchObject({ library_id: 1, collection_keys: ['USER2345'] });
});
it('requires memberships in one library and respects an explicit library', async () => {
    await expect(validate({ collections: ['USER2345', 'GROUP234'] })).rejects.toMatchObject({ code: 'library_collection_mismatch' });
    await expect(validate({ library_id: 1, collections: ['g12345-GROUP234'] })).rejects.toMatchObject({ code: 'library_collection_mismatch' });
});
it('uses the default only when no parent or collection determines the library', async () => {
    expect((await validate({})).normalized_action_data).toMatchObject({ library_id: 1, collection_keys: [] });
});
it('checks exclusions and editability on the inferred target', async () => {
    (globalThis as any).Zotero.Libraries.get(7).editable = false;
    expect(await validate({ collections: ['GROUP234'] })).toMatchObject({ valid: false, error_code: 'library_not_editable' });
    (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
    await expect(validate({ collections: ['g12345-GROUP234'] })).rejects.toMatchObject({ code: 'library_not_searchable' });
});
it('can infer an allowed group even when the personal default is excluded', async () => {
    (globalThis as any).Zotero.Beaver.searchableLibraryIds = [7];
    expect((await validate({ collections: ['GROUP234'] })).normalized_action_data?.library_id).toBe(7);
});

it('retains the parent library and ignores direct memberships for child notes', async () => {
    (globalThis as any).Zotero.Items = { getByLibraryAndKeyAsync: async () => ({
        libraryID: 7, key: 'PARENT23', isRegularItem: () => true,
    }) };
    const result = await validate({ parent_item_id: 'g12345-PARENT23', collections: ['Missing'] });
    expect(result.normalized_action_data).toMatchObject({ library_id: 7, parent_key: 'PARENT23', collection_keys: [] });
    expect(await validate({ parent_item_id: 'g12345-PARENT23', library_id: 1 })).toMatchObject({ valid: false, error_code: 'library_collection_mismatch' });
});

import { executeCreateNoteAction } from '../../../src/services/agentDataProvider/actions/createNote';
import * as manualNote from '../../../src/services/manualActions/createNoteActions';
import { TimeoutError } from '../../../src/services/agentDataProvider/timeout';

describe('create_note database errors', () => {
    it('reports a parent lookup failure without the query or parameters', async () => {
        const lookup = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce({
            message: 'Error: Error(s) encountered during statement execution: database disk image is malformed [QUERY: SELECT ?] [PARAMS: 1]',
        });
        (Zotero as any).Items = { getByLibraryAndKeyAsync: lookup };
        expect(await validate({ parent_item_id: 'u-PARENT23' })).toEqual({
            type: 'agent_action_validate_response', request_id: 'r', valid: false, preference: 'always_ask',
            error_code: 'zotero_database_error', error: 'database disk image is malformed',
        });
    });

    it('preserves a read-only failure for a library named after an SQLite error', async () => {
        Object.assign(Zotero.Libraries.get(7), { editable: false, name: 'disk I/O error' });
        expect(await validate({ library_id: 7 })).toMatchObject({
            valid: false, error_code: 'library_not_editable',
            error: "Library 'disk I/O error' is read-only and cannot be modified",
        });
    });

    const failSave = (error: unknown) => {
        (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx: vi.fn().mockRejectedValue(error) }; };
        return executeCreateNoteAction({
            event: 'agent_action_execute', request_id: 'execute', action_type: 'create_note',
            action_data: { title: 'Note', content: 'Body', library_id: 1 },
        }, { signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() });
    };

    it.each([
        ['disk I/O error', 'disk I/O error'],
        ['Error(s) encountered during statement execution: database disk image is malformed [QUERY: INSERT INTO notes VALUES (?)] [PARAMS: "Body"]', 'database disk image is malformed'],
    ])('reports only the SQLite cause for a failed save with %s', async (message, error) => {
        expect(await failSave(new Error(message))).toMatchObject({
            request_id: 'execute', success: false, error, error_code: 'zotero_database_error',
            timing: { save_tx_ms: expect.any(Number), total_ms: expect.any(Number) },
        });
    });

    it.each([
        'database is locked',
        'Error(s) encountered during statement execution: UNIQUE constraint failed [QUERY: SELECT "disk I/O error"]',
        'constraint failed [PARAMS: "database disk image is malformed"]',
    ])('preserves other save failures for %s', async error => {
        expect(await failSave(new Error(error))).toMatchObject({ success: false, error, error_code: 'create_failed' });
    });

    it('keeps explicit action codes and propagates timeouts', async () => {
        const coded = Object.assign(new Error('disk I/O error'), { code: 'invalid_citation' });
        expect(await failSave(coded)).toMatchObject({ success: false, error_code: 'invalid_citation' });
        const timeout = new TimeoutError(60, 61000, 'save');
        await expect(failSave(timeout)).rejects.toBe(timeout);
    });
});

it.each(['automatic', 'manual'])('keeps note memberships fixed from approval through %s execution and undo', async route => {
    const created: any[] = [];
    (Zotero as any).Item = function () {
        const note: any = { key: 'NOTEKEY1', setNote: vi.fn(), addTag: vi.fn(),
            addToCollection: vi.fn(), saveTx: vi.fn(async () => 100), eraseTx: vi.fn() };
        created.push(note);
        return note;
    };
    (Zotero as any).Items = { getByLibraryAndKeyAsync: async () => created[0] };
    const prepared = await validate({ library_ref: 'g12345', collections: ['Group only'] });
    const target = collections.find(c => c.key === 'GROUP234');
    const oldName = target.name;
    target.name = 'Renamed';
    collections.push({ id: 22, libraryID: 7, key: 'NEWKEY12', name: 'Group only' });
    const data = prepared.normalized_action_data!;
    const context = {};
    try {
        const result = route === 'manual'
            ? await manualNote.executeCreateNoteAction({ proposed_data: data } as any, undefined, context)
            : (await executeCreateNoteAction({ request_id: 'r', action_data: data, operation: context } as any,
                { signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() })).result_data;
        expect(created[0].addToCollection).toHaveBeenCalledExactlyOnceWith(target.id);
        expect(result).toMatchObject({ collection_keys: ['GROUP234'], collection_ids: ['g12345-GROUP234'] });
        await manualNote.undoCreateNoteAction({ result_data: result } as any);
        expect(created[0].eraseTx).toHaveBeenCalledOnce();
    } finally { target.name = oldName; }
});

it('saves the note unfiled when an approved membership was deleted', async () => {
    const prepared = await validate({ library_ref: 'g12345', collections: ['Group only'] });
    collections = collections.filter(c => c.key !== 'GROUP234');
    const save = vi.fn();
    const addToCollection = vi.fn();
    (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx: save, addToCollection, libraryID: 7, key: 'NOTEKEY1' }; };
    const result = await executeCreateNoteAction({ request_id: 'r', action_data: prepared.normalized_action_data,
        operation: {} } as any,
        { signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() });
    expect(result).toMatchObject({ success: true });
    expect(save).toHaveBeenCalledOnce();
    expect(addToCollection).not.toHaveBeenCalled();
});

import { checkNoteMarkdownCitations, renderNoteMarkdown } from '../../../src/services/agentDataProvider/actions/noteCitationRendering';
import { preloadNotePageLabels } from '../../../src/utils/noteCitationExpand';
import { getLatestNoteHtml } from '../../../src/utils/noteEditorIO';
import { getOrSimplify } from '../../../src/utils/noteHtmlSimplifier';
import { lookupZoteroReferences } from '../../../src/services/agentDataProvider/lookupZoteroReferences';

describe('create_note citations', () => {
    const deadline = () => ({ signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() });

    it('rejects a citation the note could not store before approval', async () => {
        vi.mocked(checkNoteMarkdownCitations).mockResolvedValueOnce({ error: 'Item not found: u-MISSING1', warnings: [] });

        const result = await validate({ content: 'Claim <citation id="u-MISSING1"/>' });

        expect(checkNoteMarkdownCitations).toHaveBeenCalledWith('Claim <citation id="u-MISSING1"/>', expect.anything());
        expect(result).toMatchObject({ valid: false, error: 'Item not found: u-MISSING1', error_code: 'invalid_citation' });
    });

    it('passes citation warnings through validation', async () => {
        vi.mocked(checkNoteMarkdownCitations).mockResolvedValueOnce({ error: null, warnings: ['file link unavailable'] });

        expect(await validate({})).toMatchObject({ valid: true, warnings: ['file link unavailable'] });
    });

    it('fails without saving when a citation cannot be stored at execution', async () => {
        const save = vi.fn();
        (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx: save, addToCollection: vi.fn() }; };
        vi.mocked(renderNoteMarkdown).mockRejectedValueOnce(
            Object.assign(new Error('Cannot cite id="g12345-ITEM0001": library excluded'), { code: 'invalid_citation' }));
        const prepared = await validate({});

        const result = await executeCreateNoteAction({ request_id: 'r', action_data: prepared.normalized_action_data,
            operation: {} } as any, deadline());

        expect(result).toMatchObject({ success: false, error_code: 'invalid_citation' });
        expect(save).not.toHaveBeenCalled();
    });

    it('reports citation warnings with the created note', async () => {
        (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx: vi.fn(), addToCollection: vi.fn(), libraryID: 1, key: 'NOTEKEY1' }; };
        vi.mocked(renderNoteMarkdown).mockResolvedValueOnce({ html: '<h1>Note</h1>', warnings: ['saved without a locator'] });
        const prepared = await validate({});

        const result = await executeCreateNoteAction({ request_id: 'r', action_data: prepared.normalized_action_data,
            operation: {} } as any, deadline());

        expect(result).toMatchObject({ success: true, result_data: { warnings: ['saved without a locator'] } });
    });

    describe('read-back after saving', () => {
        const execute = async (extra: Record<string, unknown>) => {
            (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx, addToCollection: vi.fn(), libraryID: 1, key: 'NOTEKEY1' }; };
            vi.mocked(getLatestNoteHtml).mockReturnValue('<h1>Note</h1>');
            vi.mocked(preloadNotePageLabels).mockResolvedValue(new Map() as any);
            vi.mocked(getOrSimplify).mockReturnValue({ simplified: '<simplified/>' } as any);
            vi.mocked(lookupZoteroReferences).mockResolvedValue({ items: [], attachments: [], notes: [], errors: [] } as any);
            const prepared = await validate({ content: 'Claim <citation att_id="1-ITEM0001"/>' });
            return executeCreateNoteAction({ request_id: 'r',
                action_data: { ...prepared.normalized_action_data, ...extra }, operation: {} } as any, deadline());
        };
        const saveTx = vi.fn();
        beforeEach(() => {
            saveTx.mockClear();
            vi.mocked(getLatestNoteHtml).mockClear();
            vi.mocked(getOrSimplify).mockClear();
            vi.mocked(lookupZoteroReferences).mockClear();
        });

        it('skips the note and citation read-back when the backend sends read_back: false', async () => {
            const result = await execute({ read_back: false });

            expect(result).toMatchObject({ success: true });
            expect(saveTx).toHaveBeenCalledOnce();
            expect(getLatestNoteHtml).not.toHaveBeenCalled();
            expect(getOrSimplify).not.toHaveBeenCalled();
            expect(lookupZoteroReferences).not.toHaveBeenCalled();
            expect(result.result_data).not.toHaveProperty('note_content');
            expect(result.result_data).not.toHaveProperty('cited_items_data');
        });

        it('reads the note and its citations back when the backend omits read_back', async () => {
            const result = await execute({});

            expect(getOrSimplify).toHaveBeenCalledOnce();
            expect(lookupZoteroReferences).toHaveBeenCalledOnce();
            expect(result.result_data).toMatchObject({ note_content: '<simplified/>', cited_items_data: { items: [], attachments: [] } });
        });
    });
});

it('rechecks library access after rendering and before saving a note', async () => {
    const prepared = await validate({ library_ref: 'g12345' });
    const save = vi.fn();
    (Zotero as any).Item = function () { return { setNote: vi.fn(), saveTx: save, libraryID: 7, key: 'NOTEKEY1' }; };
    vi.mocked(renderNoteMarkdown).mockImplementationOnce(async () => {
        Zotero.Beaver.searchableLibraryIds = [1];
        return { html: 'Note', warnings: [] };
    });
    const result = await executeCreateNoteAction({ request_id: 'r', action_data: prepared.normalized_action_data,
        operation: {} } as any, { signal: new AbortController().signal, timeoutSeconds: 60, startTime: Date.now() });
    expect(result).toMatchObject({ success: false, error_code: 'library_not_searchable' });
    expect(save).not.toHaveBeenCalled();
});
