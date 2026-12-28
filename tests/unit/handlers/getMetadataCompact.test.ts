/**
 * `handleGetMetadataRequest` — the `compact` projection.
 *
 * Thread history stores bare refs, so a client without a local Zotero needs a
 * key → display lookup to render an old message; what it does not need is the
 * whole item. These tests pin that `compact` serves the same chip projection
 * quick search does (so one item has one name everywhere), that it costs less
 * than `full`, and that omitting `detail` still serves `full`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

const mocks = vi.hoisted(() => ({
    resolveObjectId: vi.fn(),
    resolveItemReference: vi.fn(),
    checkLibraryExcluded: vi.fn<() => { message: string } | null>(() => null),
    getAttachmentInfoForItem: vi.fn(),
    getCreatorTypeInfo: vi.fn(() => null),
}));

vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveObjectId: mocks.resolveObjectId,
    resolveItemReference: mocks.resolveItemReference,
    libraryRefForLibraryID: vi.fn(() => 'u'),
    modelObjectId: vi.fn((libraryId: number, key: string) => `u-${key}`),
    UNRESOLVED_LIBRARY_ID: -1,
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    checkLibraryExcluded: mocks.checkLibraryExcluded,
    getAttachmentInfoForItem: mocks.getAttachmentInfoForItem,
    degradedAttachmentInfo: vi.fn(),
    formatCreatorsString: vi.fn(() => null),
    extractYear: vi.fn(() => null),
    prepareAttachmentInfoBatchData: vi.fn(async () => ({})),
    processAttachmentInfoBatch: vi.fn(async () => []),
}));

vi.mock('../../../src/utils/zoteroSerializers', () => ({
    serializeNote: vi.fn(),
    serializeAnnotation: vi.fn(),
    serializeItemStub: vi.fn(),
    serializeItem: vi.fn(),
    getYearFromItem: vi.fn((item: any) => item.year),
}));

// `getItemDisplayName` is deliberately NOT mocked: the point of the compact
// projection is that the label comes from Zotero's own formatter, so a test
// that stubbed it could not tell whether an item type gets a usable name.

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getCreatorTypeInfo: mocks.getCreatorTypeInfo,
}));

import { libraryRefForLibraryID } from '../../../src/utils/libraryIdentity';

import { handleGetMetadataRequest } from '../../../src/services/agentDataProvider/handleGetMetadataRequest';

function regularItem(key: string, overrides: Record<string, any> = {}) {
    return {
        key,
        libraryID: 1,
        itemType: 'journalArticle',
        itemTypeID: 4,
        firstCreator: 'Legewie and DiPrete',
        year: 2014,
        getCreators: () => [
            { creatorTypeID: 1, fieldMode: 0, lastName: 'Legewie', firstName: 'Joscha' },
            { creatorTypeID: 1, fieldMode: 0, lastName: 'DiPrete', firstName: 'Thomas A.' },
        ],
        isAttachment: () => false,
        isNote: () => false,
        isAnnotation: () => false,
        isRegularItem: () => true,
        getField: (field: string) => {
            if (field === 'title') return `Title ${key}`;
            if (field === 'date') return '2014-05-01';
            return '';
        },
        getDisplayTitle: () => `Title ${key}`,
        getAttachments: () => [42],
        getCollections: () => [],
        getNotes: () => [],
        toJSON: () => ({ itemType: 'journalArticle', title: `Title ${key}` }),
        ...overrides,
    };
}

/** An annotation, which has neither creators nor a title of its own. */
function annotationItem(key: string) {
    return regularItem(key, {
        itemType: 'annotation',
        firstCreator: '',
        year: undefined,
        isAnnotation: () => true,
        isRegularItem: () => false,
        getField: () => '',
        getDisplayTitle: () => '“outcomes are across the categories…”',
        getAttachments: () => [],
    });
}

const loadDataTypes = vi.fn(async () => {});
const getAsync = vi.fn(async () => []);

function request(overrides: Record<string, any> = {}) {
    return {
        event: 'get_metadata_request',
        request_id: 'r1',
        item_ids: ['u-AAAAAAAA'],
        include_attachments: false,
        include_notes: false,
        ...overrides,
    } as any;
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(libraryRefForLibraryID).mockReturnValue('u');
    mocks.resolveObjectId.mockReturnValue({ library_id: 1, zotero_key: 'AAAAAAAA' });
    mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('AAAAAAAA') });
    mocks.checkLibraryExcluded.mockReturnValue(null);

    const zotero = (globalThis as any).Zotero;
    getAsync.mockResolvedValue([]);
    zotero.Items = { ...(zotero.Items ?? {}), loadDataTypes, getAsync };
    zotero.CreatorTypes = {
        getID: (name: string) => (name === 'author' ? 1 : false),
        getPrimaryIDForType: () => 1,
    };
});

describe('metadata identity and field quality', () => {
    it('includes an EPUB print marker when only the async parent lookup resolves', async () => {
        const { serializeAnnotation } = await vi.importActual<typeof import('../../../src/utils/zoteroSerializers')>(
            '../../../src/utils/zoteroSerializers',
        );
        const serializers = await import('../../../src/utils/zoteroSerializers');
        vi.mocked(serializers.serializeAnnotation).mockImplementationOnce(serializeAnnotation);
        const item = {
            ...annotationItem('AAAAAAAA'), parentItemID: 42, annotationPageLabel: 'iv',
            annotationPosition: '{"type":"FragmentSelector"}',
        };
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item });
        getAsync.mockResolvedValueOnce({ libraryID: 1, key: 'PARENT01', attachmentContentType: 'application/epub+zip' } as any);
        const result = await handleGetMetadataRequest(request());
        expect(result.items[0]).toMatchObject({ itemType: 'annotation', page: null, printed_page_label: 'iv' });
    });

    it('checks permission before resolving a parent ID or inspecting its files', async () => {
        mocks.checkLibraryExcluded.mockReturnValueOnce({ message: 'Excluded' });
        const result = await handleGetMetadataRequest(request({ include_attachments: true }));
        expect(result.items).toEqual([]);
        expect(result.not_found).toEqual(['u-AAAAAAAA']);
        expect(mocks.resolveItemReference).not.toHaveBeenCalled();
    });

    it('withholds a trashed work and its files before expanding the parent', async () => {
        const item = regularItem('AAAAAAAA', { deleted: true });
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item });
        const result = await handleGetMetadataRequest(request({ include_attachments: true }));
        expect(result.items).toEqual([]);
        expect(result.not_found).toEqual(['u-AAAAAAAA']);
        expect(getAsync).not.toHaveBeenCalled();
    });

    it('adds qualified memberships without changing legacy key and name fields', async () => {
        vi.mocked(libraryRefForLibraryID).mockReturnValue('g12345');
        mocks.resolveObjectId.mockReturnValue({ library_id: 7, zotero_key: 'AAAAAAAA' });
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('AAAAAAAA', {
            libraryID: 7, toJSON: () => ({ itemType: 'journalArticle', collections: ['ABCD2345'] }),
        }) });
        (globalThis as any).Zotero.Collections = { getByLibraryAndKey: vi.fn((id, key) => ({
            libraryID: id, key, name: 'Methods', parentKey: 'PARENT23',
        })) };
        const result = await handleGetMetadataRequest(request());
        expect(result.items[0].collections).toEqual([{
            collection_key: 'ABCD2345', name: 'Methods', collection_id: 'g12345-ABCD2345',
            library_ref: 'g12345', parent_collection_id: 'g12345-PARENT23',
        }]);
    });

    it('adds complete ancestor chains to nested memberships of items and attachments', async () => {
        const tree = [
            { id: 1, libraryID: 1, key: 'TOPLEVEL', name: 'PhD' },
            { id: 2, libraryID: 1, key: 'PARENT23', name: 'Imaging', parentKey: 'TOPLEVEL' },
            { id: 3, libraryID: 1, key: 'LEAFEEG2', name: 'EEG', parentKey: 'PARENT23' },
            { id: 4, libraryID: 1, key: 'ORPHAN23', name: 'EEG', parentKey: 'MISSING1' },
        ];
        (globalThis as any).Zotero.Collections = {
            get: (id: number) => tree.find(c => c.id === id) ?? false,
            getByLibraryAndKey: (_id: number, key: string) => tree.find(c => c.key === key) ?? false,
        };
        const expected = [
            { collection_key: 'TOPLEVEL', collection_id: 'u-TOPLEVEL', library_ref: 'u', name: 'PhD' },
            {
                collection_key: 'LEAFEEG2', collection_id: 'u-LEAFEEG2', library_ref: 'u', name: 'EEG',
                parent_collection_id: 'u-PARENT23',
                ancestors: [
                    { collection_key: 'TOPLEVEL', collection_id: 'u-TOPLEVEL', name: 'PhD' },
                    { collection_key: 'PARENT23', collection_id: 'u-PARENT23', name: 'Imaging' },
                ],
            },
            {
                collection_key: 'ORPHAN23', collection_id: 'u-ORPHAN23', library_ref: 'u', name: 'EEG',
                parent_collection_id: 'u-MISSING1',
            },
        ];

        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('AAAAAAAA', {
            toJSON: () => ({ collections: ['TOPLEVEL', 'LEAFEEG2', 'ORPHAN23'] }),
        }) });
        expect((await handleGetMetadataRequest(request())).items[0].collections).toEqual(expected);

        mocks.getAttachmentInfoForItem.mockResolvedValue({});
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('ATTACH11', {
            isAttachment: () => true,
            isRegularItem: () => false,
            getCollections: () => [1, 3, 4],
            getTags: () => [],
        }) });
        expect((await handleGetMetadataRequest(request())).items[0].collections).toEqual(expected);
    });

    it('omits trashed and missing memberships from full metadata', async () => {
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('AAAAAAAA', {
            toJSON: () => ({ collections: ['LIVE0001', 'TRASH001', 'MISSING1'] }),
        }) });
        (globalThis as any).Zotero.Collections = { getByLibraryAndKey: (_id: number, key: string) =>
            key === 'MISSING1' ? null : { libraryID: 1, key, name: key, deleted: key === 'TRASH001' },
        };
        const result = await handleGetMetadataRequest(request());
        expect(result.items[0].collections).toEqual([{
            collection_key: 'LIVE0001', name: 'LIVE0001', collection_id: 'u-LIVE0001', library_ref: 'u',
        }]);
    });

    it('reports unavailable collection mapping rather than inventing an ID or claiming the item is missing', async () => {
        vi.mocked(libraryRefForLibraryID).mockReturnValue(null);
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: regularItem('AAAAAAAA', {
            toJSON: () => ({ collections: ['ABCD2345'] }),
        }) });
        (globalThis as any).Zotero.Collections = { getByLibraryAndKey: () => ({ libraryID: 7, key: 'ABCD2345', name: 'Methods' }) };
        const result = await handleGetMetadataRequest(request());
        expect(result.error_code).toBe('library_unavailable');
        expect(result.not_found).toEqual([]);
        expect(result.items).toEqual([]);
    });

    it('omits raw relations that identify a copy in another library', async () => {
        const item = regularItem('AAAAAAAA', { toJSON: () => ({
            title: 'Copy', relations: { 'owl:sameAs': 'http://zotero.org/groups/123/items/PRIVATE1' },
        }) });
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item });
        const result = await handleGetMetadataRequest(request());
        expect(result.items[0]).toMatchObject({ item_id: 'u-AAAAAAAA', title: 'Copy' });
        expect(result.items[0]).not.toHaveProperty('relations');
    });

    it('normalizes a legacy ID and removes escaped control-only URLs', async () => {
        const item = regularItem('AAAAAAAA', { toJSON: () => ({ itemType: 'journalArticle', title: 'Source', url: String.raw`\u0000\u0000` }) });
        mocks.resolveItemReference.mockResolvedValue({ status: 'found', item });
        const result = await handleGetMetadataRequest(request({ item_ids: ['1-AAAAAAAA'] }));
        expect(result.items[0]).toMatchObject({ item_id: 'u-AAAAAAAA', url: null });
    });
});

describe('handleGetMetadataRequest compact projection', () => {
    it('returns one chip-sized row per item, keyed back to the requested id', async () => {
        const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

        expect(res.detail).toBe('compact');
        expect(res.items).toEqual([
            {
                item_id: 'u-AAAAAAAA',
                library_id: 1,
                library_ref: 'u',
                zotero_key: 'AAAAAAAA',
                item_type: 'journalArticle',
                // Zotero's own et-al-aware creator string plus the year, which
                // is why a client must render this rather than rebuild it.
                display_name: 'Legewie and DiPrete 2014',
                description: 'Title AAAAAAAA',
                title: 'Title AAAAAAAA',
                year: 2014,
                formatted_citation: 'Legewie, Joscha, and Thomas A. DiPrete (2014). Title AAAAAAAA.',
                has_attachment: true,
                score: undefined,
            },
        ]);
    });

    it('renders a citation on every compact row', async () => {
        const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

        expect(res.items[0].formatted_citation)
            .toBe('Legewie, Joscha, and Thomas A. DiPrete (2014). Title AAAAAAAA.');
    });

    it('skips the child payloads the projection has no place for', async () => {
        const res = await handleGetMetadataRequest(
            request({ detail: 'compact', include_attachments: true, include_notes: true })
        );

        expect(res.items[0]).not.toHaveProperty('attachments');
        expect(res.items[0]).not.toHaveProperty('notes');
        expect(mocks.getAttachmentInfoForItem).not.toHaveBeenCalled();
    });

    it('loads only the data the compact row reads', async () => {
        await handleGetMetadataRequest(request({ detail: 'compact' }));

        expect(loadDataTypes).toHaveBeenCalledWith(expect.anything(), [
            'itemData', 'creators', 'childItems',
        ]);
    });

    describe('data the compact row needs but a bare field load leaves behind', () => {
        it('loads note text so a note is described by its content', async () => {
            // getNoteTitle() only needs itemData, so the display name looks
            // right either way; getNote() requires the separate `note` type and
            // throws without it, silently degrading the content preview to a
            // bare relationship label.
            const note = regularItem('NOTE1111', {
                itemType: 'note',
                firstCreator: '',
                isNote: () => true,
                isRegularItem: () => false,
                parentItem: null,
                getNoteTitle: () => 'Meeting notes',
                getNote: () => '<p>Meeting notes</p><p>Discussed the sampling frame.</p>',
            });
            mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: note });

            const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

            expect(loadDataTypes).toHaveBeenCalledWith([note], ['note']);
            expect(res.items[0].description).toBe('Discussed the sampling frame.');
        });

        it('leaves annotation data to Zotero, which back-fills it with itemData', async () => {
            // An annotation's label does read lazily-loaded properties, but
            // loading itemData runs Zotero's updateDisplayTitle(), which
            // catches the unloaded-data error and loads the `annotation` type
            // itself. Requesting it here would be a redundant round trip.
            const annotation = annotationItem('ANNOT111');
            mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: annotation });

            await handleGetMetadataRequest(request({ detail: 'compact' }));

            expect(loadDataTypes).not.toHaveBeenCalledWith(expect.anything(), ['annotation']);
        });

        it('resolves an uncached parent so a child attachment is not called standalone', async () => {
            // `parentItem` is a synchronous cache read, so an unresolved parent
            // is indistinguishable from no parent at all.
            const parent = regularItem('PARENT11', { firstCreator: 'Legewie and DiPrete' });
            const attachment = regularItem('ATTACH11', {
                itemType: 'attachment',
                firstCreator: '',
                isAttachment: () => true,
                isRegularItem: () => false,
                parentItemID: 2519,
                getField: (field: string) => (field === 'title' ? 'Accepted Version' : ''),
            });
            // Defined after construction: a getter in a spread literal would be
            // evaluated once, not carried across. Undefined until the parent
            // has actually been pulled into the cache, which is what makes an
            // unresolved parent look exactly like no parent.
            Object.defineProperty(attachment, 'parentItem', {
                get: () => (getAsync.mock.calls.length > 0 ? parent : undefined),
            });
            mocks.resolveItemReference.mockResolvedValue({ status: 'found', item: attachment });
            getAsync.mockResolvedValue([parent]);

            const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

            expect(getAsync).toHaveBeenCalledWith([2519]);
            expect(res.items[0].description).toBe('Attached to Legewie and DiPrete 2014');
        });

        it('does not resolve parents for a plain top-level item', async () => {
            // The common case must still cost the one load it always did.
            await handleGetMetadataRequest(request({ detail: 'compact' }));

            expect(getAsync).not.toHaveBeenCalled();
            expect(loadDataTypes).toHaveBeenCalledTimes(1);
        });
    });

    it('serves the full row when detail is omitted', async () => {
        const res = await handleGetMetadataRequest(request());

        expect(res.detail).toBe('full');
        expect(res.items[0]).toMatchObject({
            item_id: 'u-AAAAAAAA',
            itemType: 'journalArticle',
            title: 'Title AAAAAAAA',
        });
    });

    it('names an annotation by its text rather than "Unknown Author"', async () => {
        mocks.resolveItemReference.mockResolvedValue({
            status: 'found',
            item: annotationItem('BBBBBBBB'),
        });

        const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

        expect(res.items[0].display_name).toContain('outcomes are across');
        // No bibliography entry for something that is not a work: an
        // annotation would format as a citation of nothing.
        expect(res.items[0].formatted_citation).toBeUndefined();
    });

    it('still reports ids it could not resolve', async () => {
        mocks.resolveItemReference.mockResolvedValue({ status: 'not_found' });

        const res = await handleGetMetadataRequest(request({ detail: 'compact' }));

        expect(res.items).toEqual([]);
        expect(res.not_found).toEqual(['u-AAAAAAAA']);
    });
});
