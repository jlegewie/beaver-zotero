import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock noteHtmlSimplifier
vi.mock('../../../src/utils/noteHtmlSimplifier', () => ({
    getOrSimplify: vi.fn((_noteId: string, _rawHtml: string, _libId: number) => ({
        simplified: 'Line one\nLine two\nLine three\nLine four\nLine five',
        metadata: { elements: new Map() },
        isStale: false,
    })),
    normalizeNoteHtml: vi.fn((html: string) => html),
}));

// Mock noteEditorIO. Must export every symbol handleReadNoteRequest imports;
// missing exports surface as `undefined` at module load and cause cryptic
// "x is not a function" failures.
vi.mock('../../../src/utils/noteEditorIO', () => ({
    getLatestNoteHtml: vi.fn((item: any) => item.getNote()),
    getNoteHtmlForRead: vi.fn(async (item: any) => item.getNote()),
    getLiveNoteHtmlCandidates: vi.fn(() => []),
}));

vi.mock('../../../src/utils/zoteroSerializers', () => ({
    serializeItemSummary: vi.fn(async (item: any) => ({
        id: `${item.libraryID}-${item.key}`,
        title: item.title || item.key,
    })),
    serializeItemStub: vi.fn((item: any) => ({
        library_id: item.libraryID,
        zotero_key: item.key,
        item_type: item.itemType,
        title: item.title || item.key,
    })),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    prepareAttachmentInfoBatchData: vi.fn(async () => ({ bestAttachmentMap: new Map() })),
    processAttachmentInfoBatch: vi.fn(async () => []),
    toAttachmentSummary: vi.fn((attachment: any) => attachment),
    getAttachmentInfoForItem: vi.fn(async item => ({ attachment_id: `u-${item.key}`, content_kind: 'pdf', status: 'readable', is_primary: false })),
    checkLibraryExcluded: vi.fn(() => null),
}));

// Mock logger
vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

// Mock transitive dependencies pulled in by agentDataProvider
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: {
        auth: { getSession: vi.fn() },
    },
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getZoteroUserIdentifier: vi.fn(() => ({ userID: '123', localUserKey: 'abc' })),
    createCitationHTML: vi.fn(),
}));

vi.mock('../../../react/atoms/profile', () => ({
    userIdentifierAtom: {},
    searchableLibraryIdsAtom: {},
    syncWithZoteroAtom: {},
}));

vi.mock('../../../react/atoms/auth', () => ({
    userIdAtom: {},
}));

vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(), set: vi.fn(), sub: vi.fn() },
}));

import { handleReadNoteRequest } from '../../../src/services/agentDataProvider/handleReadNoteRequest';
import { getOrSimplify } from '../../../src/utils/noteHtmlSimplifier';
import { getLatestNoteHtml, getNoteHtmlForRead } from '../../../src/utils/noteEditorIO';
import { getAttachmentInfoForItem } from '../../../src/services/agentDataProvider/utils';
import type { WSReadNoteRequest } from '@beaver/agent-core/protocol/agentProtocol';


// =============================================================================
// Helpers
// =============================================================================

function makeRequest(overrides: Partial<WSReadNoteRequest> = {}): WSReadNoteRequest {
    return {
        event: 'read_note_request',
        request_id: 'req-1',
        note_id: '1-ABCD1234',
        ...overrides,
    };
}

function makeMockItem(overrides: any = {}) {
    return {
        isNote: vi.fn(() => true),
        isAttachment: vi.fn(() => false),
        itemType: 'note',
        libraryID: 1,
        key: 'ABCD1234',
        id: 42,
        parentItem: null,
        loadDataType: vi.fn().mockResolvedValue(undefined),
        getNote: vi.fn(() => '<div data-schema-version="9"><p>Content</p></div>'),
        getNoteTitle: vi.fn(() => 'Test Note'),
        ...overrides,
    };
}

function makeMockRegularItem(key: string, overrides: any = {}) {
    return {
        libraryID: 1,
        key,
        title: `Title ${key}`,
        deleted: false,
        isRegularItem: vi.fn(() => true),
        ...overrides,
    };
}

function makeMockCitedNote(key: string, overrides: any = {}) {
    return {
        libraryID: 1,
        key,
        deleted: false,
        itemType: 'note',
        isRegularItem: vi.fn(() => false),
        isNote: vi.fn(() => true),
        isAnnotation: vi.fn(() => false),
        loadDataType: vi.fn().mockResolvedValue(undefined),
        getNote: vi.fn(() => '<p>Project note body</p>'),
        getNoteTitle: vi.fn(() => 'Project note'),
        ...overrides,
    };
}

function makeMockAnnotation(key: string, overrides: any = {}) {
    return {
        libraryID: 1,
        key,
        deleted: false,
        itemType: 'annotation',
        isRegularItem: vi.fn(() => false),
        isNote: vi.fn(() => false),
        isAnnotation: vi.fn(() => true),
        annotationText: 'Highlighted text',
        annotationComment: 'Annotation comment',
        annotationPageLabel: '12',
        parentKey: 'ATTACH12',
        ...overrides,
    };
}


// =============================================================================
// Setup
// =============================================================================

beforeEach(() => {
    vi.clearAllMocks();

    (globalThis as any).Zotero = {
        ...(globalThis as any).Zotero,
        Items: {
            getByLibraryAndKeyAsync: vi.fn().mockResolvedValue(makeMockItem()),
            loadDataTypes: vi.fn().mockResolvedValue(undefined),
        },
    };
});


// =============================================================================
// Success Cases
// =============================================================================

describe('handleReadNoteRequest — success', () => {
    it('returns success with correct title, total_lines, and content without line numbers', async () => {
        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.title).toBe('Test Note');
        expect(response.total_lines).toBe(5);
        expect(response.content).toContain('Line one');
        expect(response.content).toContain('Line five');
        expect(response.content).not.toContain('1|');
        expect(response.note_id).toBe('1-ABCD1234');
        expect(response.has_more).toBe(false);
        expect(response.next_offset).toBeUndefined();
        expect(response.lines_returned).toBe('1-5');
    });

    it('returns explicit math wrappers alongside literal dollar text using the real simplifier', async () => {
        const actual = await vi.importActual<typeof import('../../../src/utils/noteHtmlSimplifier')>(
            '../../../src/utils/noteHtmlSimplifier'
        );
        vi.mocked(getOrSimplify).mockImplementationOnce(actual.getOrSimplify);
        const html = '<div data-schema-version="9"><p>Literal $x$ and '
            + '<span class="math">$x &lt; y$</span>.</p>'
            + '<pre class="math">$$a + b$$</pre></div>';
        const item = makeMockItem({ getNote: vi.fn(() => html) });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.content).toContain('Literal $x$');
        expect(response.content).toContain('<span class="math">$x &lt; y$</span>');
        expect(response.content).toContain('<pre class="math">$$a + b$$</pre>');
    });

    it('includes parent_item_id and parent_title when note has parent', async () => {
        const parentItem = {
            libraryID: 1,
            key: 'PARENT01',
            loadDataType: vi.fn().mockResolvedValue(undefined),
            getField: vi.fn(() => 'Parent Article'),
        };
        // The parent is not cached (unopened library): only getAsync loads it.
        const item = makeMockItem({ parentID: 99 });
        Object.defineProperty(item, 'parentItem', {
            get: () => { throw new Error('UnloadedDataException: Item 99 not yet loaded'); },
        });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);
        (globalThis as any).Zotero.Items.getAsync = vi.fn(async (id: number) => (id === 99 ? parentItem : false));

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.parent_item_id).toBe('1-PARENT01');
        expect(response.parent_title).toBe('Parent Article');
    });

    it.each(['', '   ', '<div data-schema-version="9"></div>'])(
        'returns a successful zero-line read for an empty body: %s', async (html) => {
            const item = makeMockItem({ getNote: vi.fn(() => html), getNoteTitle: vi.fn(() => '') });
            (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);
            vi.mocked(getOrSimplify).mockReturnValueOnce({
                simplified: html.trim() ? '' : html,
                metadata: { elements: new Map() },
                isStale: false,
            });

            const response = await handleReadNoteRequest(makeRequest());
            expect(response).toMatchObject({
                success: true, note_id: '1-ABCD1234', title: '(untitled)',
                total_lines: 0, content: '', has_more: false,
            });
            expect(response.error).toBeUndefined();
            expect(response.lines_returned).toBeUndefined();
            expect(response.next_offset).toBeUndefined();
        },
    );

    it('returns (untitled) for note without title', async () => {
        const item = makeMockItem({ getNoteTitle: vi.fn(() => '') });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.title).toBe('(untitled)');
    });
});


// =============================================================================
// Pagination
// =============================================================================

describe('handleReadNoteRequest — pagination', () => {
    it('offset starts at correct line (1-indexed)', async () => {
        const response = await handleReadNoteRequest(makeRequest({ offset: 3 }));
        expect(response.success).toBe(true);
        expect(response.content).toContain('Line three');
        expect(response.content).not.toContain('Line one');
        expect(response.content).not.toContain('Line two');
        expect(response.has_more).toBe(false);
        expect(response.next_offset).toBeUndefined();
        expect(response.lines_returned).toBe('3-5');
    });

    it('limit caps output and sets has_more', async () => {
        const response = await handleReadNoteRequest(makeRequest({ limit: 2 }));
        expect(response.success).toBe(true);
        expect(response.content).toContain('Line one');
        expect(response.content).toContain('Line two');
        expect(response.content).not.toContain('Line three');
        expect(response.has_more).toBe(true);
        expect(response.next_offset).toBe(3);
        expect(response.lines_returned).toBe('1-2');
    });

    it('offset + limit combination', async () => {
        const response = await handleReadNoteRequest(makeRequest({ offset: 2, limit: 2 }));
        expect(response.success).toBe(true);
        expect(response.content).toContain('Line two');
        expect(response.content).toContain('Line three');
        expect(response.content).not.toContain('Line one');
        expect(response.content).not.toContain('Line four');
        expect(response.has_more).toBe(true);
        expect(response.next_offset).toBe(4);
        expect(response.lines_returned).toBe('2-3');
    });

    it('offset beyond total returns empty content', async () => {
        const response = await handleReadNoteRequest(makeRequest({ offset: 100 }));
        expect(response.success).toBe(true);
        expect(response.content).toBe('');
        expect(response.total_lines).toBe(5);
        expect(response.has_more).toBe(false);
        expect(response.next_offset).toBeUndefined();
    });

    it('offset defaults to 1 (reads from beginning)', async () => {
        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.content).toContain('Line one');
        expect(response.content).not.toContain('1|');
    });

    it('has_more is false at exact boundary', async () => {
        const response = await handleReadNoteRequest(makeRequest({ limit: 5 }));
        expect(response.success).toBe(true);
        expect(response.has_more).toBe(false);
        expect(response.next_offset).toBeUndefined();
        expect(response.lines_returned).toBe('1-5');
    });

    it('lines_returned shows single line for single-line result', async () => {
        const response = await handleReadNoteRequest(makeRequest({ offset: 3, limit: 1 }));
        expect(response.success).toBe(true);
        expect(response.lines_returned).toBe('3');
        expect(response.has_more).toBe(true);
        expect(response.next_offset).toBe(4);
    });
});

describe('handleReadNoteRequest — cited_items extraction', () => {
    it('lists only the items cited in the returned lines', async () => {
        vi.mocked(getOrSimplify).mockReturnValueOnce({
            simplified: ['<p><citation id="1-SHOWN" ref="c_SHOWN_0"/></p>', '<p><citation id="1-HIDDEN" ref="c_HIDDEN_0"/></p>'].join('\n'),
            metadata: { elements: new Map() },
            isStale: false,
        });
        const note = makeMockItem();
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn(async (_libraryId: number, key: string) =>
            key === 'ABCD1234' ? note : makeMockRegularItem(key));

        const response = await handleReadNoteRequest(makeRequest({ limit: 1 }));

        expect(response.cited_items?.map((item: any) => item.id)).toEqual(['1-SHOWN']);
    });

    it('populates cited_items from unified, compound, and legacy item citations', async () => {
        vi.mocked(getOrSimplify).mockReturnValueOnce({
            simplified: [
                '<p><citation id="1-CITED1" ref="c_CITED1_0"/></p>',
                '<p><citation items="1-A, 1-B:page=4" ref="c_A+B_0"/></p>',
                '<p><citation item_id="1-LEGACY" ref="c_LEGACY_0"/></p>',
            ].join('\n'),
            metadata: { elements: new Map() },
            isStale: false,
        });

        const note = makeMockItem();
        const items = new Map([
            ['1-CITED1', makeMockRegularItem('CITED1')],
            ['1-A', makeMockRegularItem('A')],
            ['1-B', makeMockRegularItem('B')],
            ['1-LEGACY', makeMockRegularItem('LEGACY')],
        ]);
        const getByLibraryAndKeyAsync = vi.fn(async (libraryId: number, key: string) => {
            if (key === 'ABCD1234') return note;
            return items.get(`${libraryId}-${key}`) ?? null;
        });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = getByLibraryAndKeyAsync;

        const response = await handleReadNoteRequest(makeRequest());

        expect(response.success).toBe(true);
        expect(response.cited_items?.map((item: any) => item.id)).toEqual([
            '1-CITED1',
            '1-A',
            '1-B',
            '1-LEGACY',
        ]);
        expect((globalThis as any).Zotero.Items.loadDataTypes).toHaveBeenCalledWith(
            expect.arrayContaining([...items.values()]),
            ["primaryData", "itemData", "creators", "tags", "collections", "childItems"],
        );
    });

    it('resolves legacy attachment citations', async () => {
        vi.mocked(getOrSimplify).mockReturnValueOnce({
            simplified: '<p><citation att_id="1-ATTACH1" page="3"/></p>',
            metadata: { elements: new Map() },
            isStale: false,
        });

        const note = makeMockItem();
        const getByLibraryAndKeyAsync = vi.fn(async (_libraryId: number, key: string) => {
            return key === 'ABCD1234' ? note : makeMockRegularItem(key);
        });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = getByLibraryAndKeyAsync;

        const response = await handleReadNoteRequest(makeRequest());

        expect(response.success).toBe(true);
        expect(response.cited_items).toHaveLength(1);
        expect(getByLibraryAndKeyAsync).toHaveBeenCalledWith(1, 'ATTACH1');
    });

    it('preserves the identity of a portable attachment citation without a ref attribute', async () => {
        Zotero.Libraries.userLibraryID = 1;
        vi.mocked(getOrSimplify).mockReturnValueOnce({ simplified: '<p><citation id="u-PDF12345" loc="page2"/></p>', metadata: { elements: new Map() }, isStale: false });
        const attachment = { libraryID: 1, key: 'PDF12345', isAttachment: () => true, loadDataType: vi.fn(), getField: () => 'Source PDF' };
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockImplementation(async (_library, key) => key === 'ABCD1234' ? makeMockItem() : attachment as any);
        const result = await handleReadNoteRequest(makeRequest());
        expect(result.cited_items).toEqual([expect.objectContaining({ zotero_key: 'PDF12345', item_type: 'attachment', title: 'Source PDF' })]);
    });

    it('reports a cited Beaver table as a table, keeping its attachment info', async () => {
        Zotero.Libraries.userLibraryID = 1;
        vi.mocked(getOrSimplify).mockReturnValueOnce({ simplified: '<p><citation id="u-TABLE123" ref="c_TABLE123_0"/></p>', metadata: { elements: new Map() }, isStale: false });
        const table = { libraryID: 1, key: 'TABLE123', isAttachment: () => true, loadDataType: vi.fn(), getField: () => 'Study comparison' };
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockImplementation(async (_library, key) => key === 'ABCD1234' ? makeMockItem() : table as any);
        const tableInfo = { attachment_id: 'u-TABLE123', status: 'unreadable', is_primary: false, is_table: true };
        vi.mocked(getAttachmentInfoForItem).mockResolvedValueOnce(tableInfo as any);

        const result = await handleReadNoteRequest(makeRequest());

        expect(result.cited_items).toEqual([expect.objectContaining({
            zotero_key: 'TABLE123', item_type: 'table', title: 'Study comparison', attachments: [tableInfo],
        })]);
    });

    it('populates cited_items for note and annotation link citations', async () => {
        vi.mocked(getOrSimplify).mockReturnValueOnce({
            simplified: [
                '<p><citation id="1-NOTE9999" ref="c_NOTE9999_0"/></p>',
                '<p><citation id="1-ANNOT999" ref="c_ANNOT999_0"/></p>',
            ].join('\n'),
            metadata: { elements: new Map() },
            isStale: false,
        });

        const note = makeMockItem();
        const citedNote = makeMockCitedNote('NOTE9999');
        const annotation = makeMockAnnotation('ANNOT999');
        const getByLibraryAndKeyAsync = vi.fn(async (_libraryId: number, key: string) => {
            if (key === 'ABCD1234') return note;
            if (key === 'NOTE9999') return citedNote;
            if (key === 'ANNOT999') return annotation;
            return null;
        });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = getByLibraryAndKeyAsync;

        const response = await handleReadNoteRequest(makeRequest());

        expect(response.success).toBe(true);
        expect(response.cited_items).toEqual([
            expect.objectContaining({
                library_id: 1,
                zotero_key: 'NOTE9999',
                item_type: 'note',
                title: 'Project note',
                preview: 'body',
            }),
            expect.objectContaining({
                library_id: 1,
                zotero_key: 'ANNOT999',
                item_type: 'annotation',
                annotation_text: 'Highlighted text',
                annotation_comment: 'Annotation comment',
                page_label: '12',
                parent_key: 'ATTACH12',
            }),
        ]);
        expect((globalThis as any).Zotero.Items.loadDataTypes).toHaveBeenCalledWith([citedNote], ["itemData", "note"]);
        expect((globalThis as any).Zotero.Items.loadDataTypes).toHaveBeenCalledWith([annotation], ["annotation", "annotationDeferred"]);
    });
});


// =============================================================================
// Error Cases
// =============================================================================

describe('handleReadNoteRequest — errors', () => {
    it('rejects invalid note_id format (no dash)', async () => {
        const response = await handleReadNoteRequest(makeRequest({ note_id: 'NODASH' }));
        expect(response.success).toBe(false);
        expect(response.error).toContain('Invalid note_id format');
    });

    it('rejects non-numeric library ID', async () => {
        const response = await handleReadNoteRequest(makeRequest({ note_id: 'abc-KEY' }));
        expect(response.success).toBe(false);
        expect(response.error).toContain('Invalid note_id format');
    });

    it('rejects empty key', async () => {
        const response = await handleReadNoteRequest(makeRequest({ note_id: '1-' }));
        expect(response.success).toBe(false);
        expect(response.error).toContain('Invalid note_id format');
    });

    it('returns error when note not found', async () => {
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(null);
        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(false);
        expect(response.error).toContain('Note not found');
    });

    it('returns error when item is not a note', async () => {
        const item = makeMockItem({ isNote: vi.fn(() => false), itemType: 'journalArticle' });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(false);
        expect(response.error).toContain('not a note');
        expect(response.error).toContain('journalArticle');
    });

    it('handles Zotero API throwing gracefully', async () => {
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockRejectedValue(new Error('DB error'));
        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(false);
        expect(response.error).toContain('DB error');
    });

    it('handles getOrSimplify throwing gracefully', async () => {
        vi.mocked(getOrSimplify).mockImplementationOnce(() => { throw new Error('Simplification failed'); });
        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(false);
        expect(response.error).toContain('Simplification failed');
    });
});


// =============================================================================
// Read-only path integration
// =============================================================================
//
// Narrow scope: this only verifies the handler integrates correctly with
// `getNoteHtmlForRead`. The fallback / multi-editor / retry behavior is
// covered against fake `Zotero.Notes._editorInstances` in
// `tests/unit/notes/noteEditorIO.test.ts` — testing it through a mocked
// helper here would not exercise the real fallback.

describe('handleReadNoteRequest — read-only path', () => {
    it('awaits getNoteHtmlForRead and surfaces its return value', async () => {
        // Helper returns content distinct from getNote so we can prove the
        // handler sourced its raw HTML from the helper, not from item.getNote.
        const sentinel = '<div data-schema-version="9"><p>FROM HELPER</p></div>';
        vi.mocked(getNoteHtmlForRead).mockResolvedValueOnce(sentinel);

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(getNoteHtmlForRead).toHaveBeenCalledTimes(1);
        // The simplifier mock just returns its preset lines, but the handler
        // must have called it — proving rawHtml made it through.
        expect(getOrSimplify).toHaveBeenCalledTimes(1);
        expect(vi.mocked(getOrSimplify).mock.calls[0][1]).toBe(sentinel);
    });

    it.each(['', '   \n\t'])('reads an empty helper snapshot successfully: %j', async (html) => {
        vi.mocked(getNoteHtmlForRead).mockResolvedValueOnce(html);
        vi.mocked(getOrSimplify).mockReturnValueOnce({
            simplified: html, metadata: { elements: new Map() }, isStale: false,
        });
        const response = await handleReadNoteRequest(makeRequest());
        expect(response).toMatchObject({ success: true, content: '', total_lines: 0 });
        expect(response.error).toBeUndefined();
        expect(getLatestNoteHtml).not.toHaveBeenCalled();
    });

    it('NEVER calls item.setNote from the read path (regression guard)', async () => {
        // The whole point of using getNoteHtmlForRead instead of
        // flushLiveEditorToDB is that the read path must never persist a
        // transient empty live-editor snapshot.
        const setNote = vi.fn();
        const item = makeMockItem({ setNote });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);

        await handleReadNoteRequest(makeRequest());
        expect(setNote).not.toHaveBeenCalled();
    });
});


// =============================================================================
// Portable note ids
// =============================================================================

describe('handleReadNoteRequest — portable note ids', () => {
    let savedLibraries: any;
    let savedGroups: any;

    beforeEach(() => {
        const Z = (globalThis as any).Zotero;
        savedLibraries = Z.Libraries;
        savedGroups = Z.Groups;
        Z.Libraries = { ...Z.Libraries, userLibraryID: 1 };
        Z.Groups = {
            getLibraryIDFromGroupID: vi.fn((groupID: number) => (groupID === 4321 ? 7 : false)),
            getGroupIDFromLibraryID: vi.fn((libraryID: number) => {
                if (libraryID === 7) return 4321;
                throw new Error('Group not found');
            }),
        };
    });

    afterEach(() => {
        const Z = (globalThis as any).Zotero;
        Z.Libraries = savedLibraries;
        Z.Groups = savedGroups;
    });

    it('resolves a personal-library portable note_id and echoes it back', async () => {
        const response = await handleReadNoteRequest(makeRequest({ note_id: 'u-ABCD1234' }));
        expect(response.success).toBe(true);
        expect((globalThis as any).Zotero.Items.getByLibraryAndKeyAsync).toHaveBeenCalledWith(1, 'ABCD1234');
        expect(response.note_id).toBe('u-ABCD1234');
    });

    it('resolves a group portable note_id via the local group mapping', async () => {
        const item = makeMockItem({ libraryID: 7 });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);

        const response = await handleReadNoteRequest(makeRequest({ note_id: 'g4321-ABCD1234' }));
        expect(response.success).toBe(true);
        expect((globalThis as any).Zotero.Items.getByLibraryAndKeyAsync).toHaveBeenCalledWith(7, 'ABCD1234');
    });

    it('reports an unavailable library for an unmapped group ref without a lookup', async () => {
        const response = await handleReadNoteRequest(makeRequest({ note_id: 'g9999-ABCD1234' }));
        expect(response.success).toBe(false);
        expect(response.error).toContain('not available on this computer');
        expect((globalThis as any).Zotero.Items.getByLibraryAndKeyAsync).not.toHaveBeenCalled();
    });

    it('keys the simplification cache by the device-local id regardless of the requested grammar', async () => {
        await handleReadNoteRequest(makeRequest({ note_id: 'u-ABCD1234' }));
        expect(vi.mocked(getOrSimplify).mock.calls[0][0]).toBe('1-ABCD1234');
    });

    it('emits a portable parent_item_id when the parent library maps', async () => {
        const parentItem = {
            libraryID: 1,
            key: 'PARENT01',
            loadDataType: vi.fn().mockResolvedValue(undefined),
            getField: vi.fn(() => 'Parent Article'),
        };
        // The parent is not cached (unopened library): only getAsync loads it.
        const item = makeMockItem({ parentID: 99 });
        Object.defineProperty(item, 'parentItem', {
            get: () => { throw new Error('UnloadedDataException: Item 99 not yet loaded'); },
        });
        (globalThis as any).Zotero.Items.getByLibraryAndKeyAsync = vi.fn().mockResolvedValue(item);
        (globalThis as any).Zotero.Items.getAsync = vi.fn(async (id: number) => (id === 99 ? parentItem : false));

        const response = await handleReadNoteRequest(makeRequest());
        expect(response.success).toBe(true);
        expect(response.parent_item_id).toBe('u-PARENT01');
    });
});
