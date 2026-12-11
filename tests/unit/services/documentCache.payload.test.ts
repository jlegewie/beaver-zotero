import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverDB } from '../../../src/services/database';
import { DocumentCache } from '../../../src/services/documentCache';
import { gzipString } from '../../../src/utils/gzip';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { createMockAttachment } from '../../helpers/factories';
import { SCHEMA_VERSION, type BeaverExtractResult } from '@beaver/agent-core/extract/schema';
import type { PageGeometry } from '../../../src/services/documentCache';
import type { EpubDocument } from '../../../src/services/documentExtraction/epub';
import { computeStructuredDocumentHash } from '../../../src/services/documentExtraction/structuredDocumentHash';
import { expectedExtractionSchemaVersion } from '../../../src/services/documentExtraction/shared/extractionSchemaVersions';

const mockIOUtils = (globalThis as any).IOUtils as {
    exists: ReturnType<typeof vi.fn>;
    stat: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    makeDirectory: ReturnType<typeof vi.fn>;
};

type CacheAttachmentItem = Parameters<DocumentCache['putResult']>[0]['item'];
const onePageGeometry: PageGeometry[] = [
    { viewBox: [0, 0, 100, 200], width: 100, height: 200, rotation: 0 },
];

function createCacheAttachment(): CacheAttachmentItem {
    return createMockAttachment({ id: 100, key: 'ABCD1234', libraryID: 1 }) as unknown as CacheAttachmentItem;
}

const structuredResult: BeaverExtractResult = {
    schemaVersion: SCHEMA_VERSION,
    mode: 'structured',
    document: {
        pageCount: 1,
        pageLabels: { '0': '1' },
        bboxOrigin: 'top-left',
        bboxPrecision: 2,
        pages: [{ index: 0, label: '1', width: 100, height: 200, viewBox: [0, 0, 100, 200], rotation: 0, items: [] }],
        citationIndex: {},
    },
};

function structuredResultWithLabel(label: string): BeaverExtractResult {
    const result = structuredClone(structuredResult);
    result.document.pages[0].label = label;
    return result;
}

const epubDocument: EpubDocument = {
    content_kind: 'epub',
    schemaVersion: '2',
    sectionCount: 1,
    sections: [
        {
            index: 0,
            rawHref: 'EPUB/chapter.xhtml',
            label: 'Chapter 1',
            items: [
                {
                    id: 'p1',
                    kind: 'text',
                    sectionIndex: 0,
                    order: 0,
                    text: 'First sentence.',
                    sentences: [{ id: 's1', text: 'First sentence.' }],
                },
            ],
        },
    ],
    citationIndex: {
        s1: {
            id: 's1',
            kind: 'sentence',
            sectionIndex: 0,
            itemId: 'p1',
            sentenceId: 's1',
        },
    },
    diagnostics: {
        extractedTextChars: 15,
        sourceTextChars: 15,
        textCoverage: 1,
    },
};

describe('DocumentCache payloads', () => {
    let conn: MockDBConnection;
    let db: BeaverDB;
    let cache: DocumentCache;
    let files: Map<string, Uint8Array>;
    // Keys that exist in the mock Zotero items table.
    let existingItemKeys: Set<string>;
    // Keys whose item (or parent) is in the trash.
    let trashedItemKeys: Set<string>;
    const sourcePath = '/tmp/source.pdf';

    beforeEach(async () => {
        vi.clearAllMocks();
        files = new Map([[sourcePath, new Uint8Array([1, 2, 3])]]);
        mockIOUtils.exists.mockImplementation(async (path: string) => files.has(path) || path === sourcePath);
        mockIOUtils.stat.mockResolvedValue({ lastModified: 10, size: 3 } as any);
        mockIOUtils.write.mockImplementation(async (path: string, bytes: Uint8Array) => {
            files.set(path, new Uint8Array(bytes));
        });
        mockIOUtils.read.mockImplementation(async (path: string) => {
            const bytes = files.get(path);
            if (!bytes) throw new Error(`missing ${path}`);
            return bytes;
        });
        mockIOUtils.remove.mockImplementation(async (path: string) => {
            files.delete(path);
        });
        mockIOUtils.makeDirectory.mockResolvedValue(undefined);
        existingItemKeys = new Set(['ABCD1234']);
        trashedItemKeys = new Set();
        // Mock the Zotero database lookup used by startup GC. Returns a row only
        // for keys that exist; trashed state is reported via the second column.
        (globalThis as any).Zotero.DB = {
            queryAsync: vi.fn(async (_sql: string, params: any[], options?: any) => {
                if (!options?.onRow) return [];
                for (const key of params.slice(1)) {
                    if (!existingItemKeys.has(key)) continue;
                    const trashed = trashedItemKeys.has(key) ? 1 : 0;
                    options.onRow({ getResultByIndex: (i: number) => [key, trashed, 0][i] });
                }
                return [];
            }),
        };

        conn = new MockDBConnection();
        db = new BeaverDB(conn);
        await db.initDatabase('0.99.0');
        cache = new DocumentCache(db);
        (cache as any).payloadCacheDir = '/mock/profile/beaver/document-cache';
    });

    afterEach(async () => {
        await conn.closeDatabase();
    });

    async function putStructured(result = structuredResult, extractionSource?: 'ocr', sourceMd5?: string) {
        await cache.putResult({
            item: createCacheAttachment(), filePath: sourcePath, mode: 'structured',
            sourceSizeBytes: 3, contentType: 'application/pdf', result,
            metadata: { pageCount: 1, pageLabels: { '0': '1' }, pages: onePageGeometry,
                ...(extractionSource ? { extractionSource } : {}), ...(sourceMd5 ? { sourceMd5 } : {}) },
        });
    }

    it('discards a native structured payload whose bytes match the rejected result', async () => {
        await putStructured();
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const hash = await computeStructuredDocumentHash('pdf', structuredResult);
        expect(await cache.discardRejectedStructuredPayload(ref, 'pdf', sourcePath, hash)).toBe('discarded');
        expect(await db.getDocumentCachePayload(1, 'ABCD1234', 'structured')).toBeNull();
        expect(await cache.getResult(ref, 'structured', sourcePath)).toBeNull();
    });

    it('keeps a replacement written after the rejected payload was read', async () => {
        await putStructured();
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const replacement = structuredResultWithLabel('Replaced');
        const originalGet = cache.getResult.bind(cache);
        vi.spyOn(cache, 'getResult').mockImplementationOnce(async (...args) => {
            const result = await originalGet(...args);
            await putStructured(replacement);
            return result;
        });
        const hash = await computeStructuredDocumentHash('pdf', structuredResult);
        expect(await cache.discardRejectedStructuredPayload(ref, 'pdf', sourcePath, hash)).toBe('changed');
        expect(await cache.getResult(ref, 'structured', sourcePath)).toEqual(replacement);
    });

    it('keeps a current payload when its hash differs from the rejected result', async () => {
        const replacement = structuredResultWithLabel('Replaced');
        await putStructured(replacement);
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const rejectedHash = await computeStructuredDocumentHash('pdf', structuredResult);
        expect(await cache.discardRejectedStructuredPayload(ref, 'pdf', sourcePath, rejectedHash)).toBe('changed');
        expect(await cache.getResult(ref, 'structured', sourcePath)).toEqual(replacement);
    });

    it('preserves protected OCR bytes when their structured hash is rejected', async () => {
        await putStructured(structuredResult, 'ocr');
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const hash = await computeStructuredDocumentHash('pdf', structuredResult);
        expect(await cache.discardRejectedStructuredPayload(ref, 'pdf', sourcePath, hash)).toBe('protected');
        expect(await cache.getResult(ref, 'structured', sourcePath)).toEqual(structuredResult);
    });

    describe('retained OCR preparation after a version update', () => {
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };

        it('is not reported while the OCR preparation can be served', async () => {
            await putStructured(structuredResult, 'ocr');
            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toBeNull();
            expect(await cache.getProtectedRepreparationKeys(1)).toEqual([]);
        });

        it('is reported for the same source after a payload-format update', async () => {
            await putStructured(structuredResult, 'ocr');
            await conn.queryAsync('UPDATE document_cache_payloads SET cache_format_version = 0');

            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toEqual({ pageCount: 1, sourceSizeBytes: 3 });
            expect(await cache.getProtectedRepreparationKeys(1)).toEqual(['ABCD1234']);
            expect((await cache.getStats()).ocr_repreparation_required_count).toBe(1);
            expect(await cache.getResult(ref, 'structured', sourcePath)).toBeNull();
            expect(await db.getDocumentCachePayload(1, 'ABCD1234', 'structured')).not.toBeNull();
        });

        it('is reported for the same source after an extraction-schema update', async () => {
            await putStructured(structuredResult, 'ocr');
            await conn.queryAsync("UPDATE document_cache_metadata SET extraction_schema_version = 'old'");
            await conn.queryAsync("UPDATE document_cache_payloads SET extraction_schema_version = 'old'");

            expect(await cache.getMetadata(ref, sourcePath)).toBeNull();
            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toEqual({ pageCount: 1, sourceSizeBytes: 3 });
            expect(await cache.getProtectedRepreparationKeys(1)).toEqual(['ABCD1234']);
        });

        it('is reported for the same source when a payload file is gone', async () => {
            await putStructured(structuredResult, 'ocr');
            for (const path of [...files.keys()]) if (path !== sourcePath) files.delete(path);

            expect(await cache.getResult(ref, 'structured', sourcePath)).toBeNull();
            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toEqual({ pageCount: 1, sourceSizeBytes: 3 });
            // Detection cannot record a no-text verdict over the retained rows.
            await cache.putErrorMetadata({
                item: createCacheAttachment(), filePath: sourcePath, sourceSizeBytes: 3,
                contentType: 'application/pdf', errorCode: 'no_text_layer', pageCount: 1, pageLabels: null, pages: null,
            });
            expect((await cache.getMetadata(ref, sourcePath))?.errorCode).toBeNull();
        });

        it('is not reported for a missing payload file once the source file changed', async () => {
            await putStructured(structuredResult, 'ocr');
            for (const path of [...files.keys()]) if (path !== sourcePath) files.delete(path);
            mockIOUtils.stat.mockResolvedValue({ lastModified: 11, size: 3 } as any);

            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toBeNull();
        });

        it('is not reported once the source file changed', async () => {
            await putStructured(structuredResult, 'ocr');
            await conn.queryAsync('UPDATE document_cache_payloads SET cache_format_version = 0');
            mockIOUtils.stat.mockResolvedValue({ lastModified: 11, size: 3 } as any);

            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toBeNull();
        });

        it('is not reported for native text', async () => {
            await putStructured();
            await conn.queryAsync('UPDATE document_cache_payloads SET cache_format_version = 0');

            expect(await cache.getProtectedRepreparation(ref, sourcePath)).toBeNull();
            expect(await cache.getProtectedRepreparationKeys(1)).toEqual([]);
        });
    });

    describe('relocated source', () => {
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const renamedPath = '/tmp/renamed.pdf';
        const from = { filePath: sourcePath, mtimeMs: 10, sizeBytes: 3 };

        it('serves the cached result from the new path and mtime', async () => {
            await putStructured();
            files.set(renamedPath, files.get(sourcePath)!);
            mockIOUtils.stat.mockResolvedValue({ lastModified: 20, size: 3 } as any);

            expect(await cache.relocateSource(ref, from, { filePath: renamedPath, mtimeMs: 20 })).toBe('relocated');

            expect(await cache.getResult(ref, 'structured', renamedPath)).toEqual(structuredResult);
        });

        it('keeps a protected OCR preparation servable and re-preparable after a rename', async () => {
            await putStructured(structuredResult, 'ocr');
            files.set(renamedPath, files.get(sourcePath)!);

            await cache.relocateSource(ref, from, { filePath: renamedPath, mtimeMs: 10 });

            expect(await cache.getResult(ref, 'structured', renamedPath)).toEqual(structuredResult);
            await conn.queryAsync('UPDATE document_cache_payloads SET cache_format_version = 0');
            expect(await cache.getProtectedRepreparation(ref, renamedPath)).toEqual({ pageCount: 1, sourceSizeBytes: 3 });
        });

        it('leaves an entry recorded for a different source untouched', async () => {
            await putStructured();

            expect(await cache.relocateSource(ref, { ...from, mtimeMs: 9 },
                { filePath: renamedPath, mtimeMs: 20 })).toBe('missing');

            const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
            expect(metadata).toMatchObject({ filePath: sourcePath, fileSignature: { mtime_ms: 10, size_bytes: 3 } });
            expect(await cache.getResult(ref, 'structured', sourcePath)).toEqual(structuredResult);
        });

        it('reports a payload already rebuilt for the new location as current', async () => {
            files.set(renamedPath, files.get(sourcePath)!);
            await cache.putResult({
                item: createCacheAttachment(), filePath: renamedPath, mode: 'structured',
                sourceSizeBytes: 3, contentType: 'application/pdf', result: structuredResult,
                metadata: { pageCount: 1, pageLabels: { '0': '1' }, pages: onePageGeometry },
            });

            expect(await cache.relocateSource(ref, from, { filePath: renamedPath, mtimeMs: 10 })).toBe('current');
        });

        it('reports a discarded entry as missing', async () => {
            await putStructured(structuredResult, 'ocr');
            files.set(renamedPath, files.get(sourcePath)!);
            // A read at the new path before relocation discards the entry.
            expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

            expect(await cache.relocateSource(ref, from, { filePath: renamedPath, mtimeMs: 10 })).toBe('missing');
        });

        describe('read before the reconciler relocates a protected OCR preparation', () => {
            const md5Async = vi.fn();

            beforeEach(async () => {
                (Zotero.Utilities as any).Internal = { md5Async };
                md5Async.mockResolvedValue('scan-md5');
                // The processing ledger hashed the bytes at the cached location.
                await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'ABCD1234', itemId: 100, contentKind: 'pdf' });
                await conn.queryAsync(`UPDATE attachment_processing_state SET extract_status = 'done',
                    file_hash = 'scan-md5', extraction_source = ? WHERE zotero_key = 'ABCD1234'`,
                [JSON.stringify(['pdf', expectedExtractionSchemaVersion('pdf'), sourcePath, 10, 3])]);
                await putStructured(structuredResult, 'ocr');
            });

            afterEach(() => {
                delete (Zotero.Utilities as any).Internal;
            });

            it.each([
                ['rename', renamedPath, 10],
                ['mtime change', sourcePath, 20],
            ])('serves and relocates the OCR text after a %s with unchanged bytes', async (_label, path, mtime) => {
                files.set(path, files.get(sourcePath)!);
                mockIOUtils.stat.mockResolvedValue({ lastModified: mtime, size: 3 } as any);

                expect(await cache.getResult(ref, 'structured', path)).toEqual(structuredResult);

                expect(md5Async).toHaveBeenCalledWith(path);
                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234'))
                    .toMatchObject({ filePath: path, fileSignature: { mtime_ms: mtime, size_bytes: 3 } });
                expect(await db.getDocumentCachePayload(1, 'ABCD1234', 'structured'))
                    .toMatchObject({ extractionSource: 'ocr', sourceFilePath: path });
                // The reconciler's own relocation then finds the entry already moved.
                expect(await cache.relocateSource(ref, from, { filePath: path, mtimeMs: mtime })).toBe('current');
            });

            it('keeps a moved preparation that a version update made unservable', async () => {
                files.set(renamedPath, files.get(sourcePath)!);
                await conn.queryAsync('UPDATE document_cache_payloads SET cache_format_version = 0');

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(await cache.getProtectedRepreparation(ref, renamedPath)).toEqual({ pageCount: 1, sourceSizeBytes: 3 });
            });

            it('discards the OCR text when the renamed file has different bytes', async () => {
                files.set(renamedPath, new Uint8Array([4, 5, 6]));
                md5Async.mockResolvedValue('other-md5');

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
            });

            it.each([false, true])('discards the OCR text when the ledger did not hash the cached location (stored md5=%s)', async (storedMd5) => {
                // A prepared ledger row is authoritative over the md5 stored with the payloads.
                if (storedMd5) await putStructured(structuredResult, 'ocr', 'scan-md5');
                await conn.queryAsync(`UPDATE attachment_processing_state SET extraction_source = ?`,
                    [JSON.stringify(['pdf', expectedExtractionSchemaVersion('pdf'), sourcePath, 9, 3])]);
                files.set(renamedPath, files.get(sourcePath)!);

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(md5Async).not.toHaveBeenCalled();
                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
            });

            async function ledgerLocation() {
                const row = await db.getAttachmentProcessingState(1, 'ABCD1234');
                return { extractionSource: row?.extractionSource, fileMtimeMs: row?.fileMtimeMs };
            }

            it.each([
                ['mtime changes', [[sourcePath, 20], [sourcePath, 30]]],
                ['renames', [[renamedPath, 10], ['/tmp/renamed-again.pdf', 10]]],
            ] as const)('keeps the OCR text across two successive %s, each followed by a read', async (_label, moves) => {
                for (const [path, mtime] of moves) {
                    files.set(path, files.get(sourcePath)!);
                    mockIOUtils.stat.mockResolvedValue({ lastModified: mtime, size: 3 } as any);

                    expect(await cache.getResult(ref, 'structured', path)).toEqual(structuredResult);

                    expect(await db.getDocumentCachePayload(1, 'ABCD1234', 'structured'))
                        .toMatchObject({ extractionSource: 'ocr', sourceFilePath: path, sourceFileSignature: { mtime_ms: mtime } });
                    // The ledger moves with the entry, so the next change is verified against this location.
                    expect(await ledgerLocation()).toEqual({
                        extractionSource: JSON.stringify(['pdf', expectedExtractionSchemaVersion('pdf'), path, mtime, 3]),
                        fileMtimeMs: mtime,
                    });
                }
                expect(md5Async).toHaveBeenCalledTimes(2);
                expect(await db.getAttachmentProcessingState(1, 'ABCD1234'))
                    .toMatchObject({ extractStatus: 'done', fileHash: 'scan-md5' });
            });

            it('leaves the ledger in place when the cache entry could not be relocated', async () => {
                files.set(renamedPath, files.get(sourcePath)!);
                const before = await ledgerLocation();
                vi.spyOn(cache, 'relocateSource').mockResolvedValueOnce('missing');

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(await ledgerLocation()).toEqual(before);
            });

            it('does not move a ledger row that changed while the bytes were hashed', async () => {
                files.set(renamedPath, files.get(sourcePath)!);
                md5Async.mockImplementation(async () => {
                    await conn.queryAsync(`UPDATE attachment_processing_state SET file_hash = 'replaced-md5'`);
                    return 'scan-md5';
                });

                await cache.getResult(ref, 'structured', renamedPath);

                expect((await ledgerLocation()).extractionSource)
                    .toBe(JSON.stringify(['pdf', expectedExtractionSchemaVersion('pdf'), sourcePath, 10, 3]));
            });

            it('does not relocate bytes that changed while they were hashed', async () => {
                files.set(renamedPath, files.get(sourcePath)!);
                md5Async.mockImplementation(async () => {
                    mockIOUtils.stat.mockResolvedValue({ lastModified: 30, size: 3 } as any);
                    return 'scan-md5';
                });

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).not.toMatchObject({ filePath: renamedPath });
                expect((await ledgerLocation()).extractionSource)
                    .toBe(JSON.stringify(['pdf', expectedExtractionSchemaVersion('pdf'), sourcePath, 10, 3]));
            });
        });

        describe('protected OCR preparation without a prepared ledger row', () => {
            const md5Async = vi.fn();

            beforeEach(() => {
                (Zotero.Utilities as any).Internal = { md5Async };
                md5Async.mockResolvedValue('scan-md5');
            });

            afterEach(() => {
                delete (Zotero.Utilities as any).Internal;
            });

            async function excludeLibraryAndRename() {
                await putStructured(structuredResult, 'ocr', 'scan-md5');
                // Exclusion drops the ledger and keeps the OCR preparation.
                await cache.invalidateByLibrary(1, { retainProtectedOcr: true });
                files.set(renamedPath, files.get(sourcePath)!);
            }

            it('verifies a renamed file against the md5 stored with the OCR text', async () => {
                await excludeLibraryAndRename();

                expect(await cache.getResult(ref, 'structured', renamedPath)).toEqual(structuredResult);

                expect(md5Async).toHaveBeenCalledWith(renamedPath);
                expect(await db.getDocumentCachePayload(1, 'ABCD1234', 'structured'))
                    .toMatchObject({ extractionSource: 'ocr', sourceFilePath: renamedPath, sourceMd5: 'scan-md5' });
                expect(await db.getAttachmentProcessingState(1, 'ABCD1234')).toBeNull();
            });

            it('verifies against the stored md5 while a re-created ledger row is not yet prepared', async () => {
                await excludeLibraryAndRename();
                await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'ABCD1234', itemId: 100, contentKind: 'pdf' });

                expect(await cache.getResult(ref, 'structured', renamedPath)).toEqual(structuredResult);

                expect(await db.getAttachmentProcessingState(1, 'ABCD1234'))
                    .toMatchObject({ extractStatus: null, extractionSource: null });
            });

            it('discards the OCR text when the renamed file has different bytes', async () => {
                await excludeLibraryAndRename();
                md5Async.mockResolvedValue('other-md5');

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
            });

            it('discards an entry written without a stored md5, as before', async () => {
                await putStructured(structuredResult, 'ocr');
                await cache.invalidateByLibrary(1, { retainProtectedOcr: true });
                files.set(renamedPath, files.get(sourcePath)!);

                expect(await cache.getResult(ref, 'structured', renamedPath)).toBeNull();

                expect(md5Async).not.toHaveBeenCalled();
                expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
            });

            it('does not store an md5 with native payloads', async () => {
                await putStructured(structuredResult, undefined, 'scan-md5');

                expect((await db.getDocumentCachePayload(1, 'ABCD1234', 'structured'))?.sourceMd5).toBeNull();
            });
        });
    });

    it('does not claim a deletion succeeded when its compare-and-set fails', async () => {
        await putStructured();
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        const hash = await computeStructuredDocumentHash('pdf', structuredResult);
        vi.spyOn(db, 'deleteDocumentCachePayloadIfUnchanged').mockResolvedValueOnce(null);
        expect(await cache.discardRejectedStructuredPayload(ref, 'pdf', sourcePath, hash)).toBe('changed');
        expect(await cache.getResult(ref, 'structured', sourcePath)).toEqual(structuredResult);
    });

    it('putResult then getResult returns the cached extraction result', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: [{ viewBox: [0, 0, 100, 200], width: 100, height: 200, rotation: 0 }],
            },
        });

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toEqual(structuredResult);

        const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
        expect(metadata?.contentKind).toBe('pdf');
        expect(metadata?.documentMetadata).toMatchObject({
            content_kind: 'pdf',
            pageCount: 1,
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(payload?.contentKind).toBe('pdf');
    });

    it('putSerializedResult stores bytes readable by serialized and object cache APIs', async () => {
        const item = createCacheAttachment();
        const jsonBytes = new TextEncoder().encode(JSON.stringify(structuredResult));

        await cache.putSerializedResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: {
                schemaVersion: structuredResult.schemaVersion,
                mode: structuredResult.mode,
                document: { pageCount: structuredResult.document.pageCount },
                byteLength: jsonBytes.byteLength,
                jsonBytes,
                metadata: {
                    pageCount: 1,
                    pageLabels: { '0': '1' },
                    pages: onePageGeometry,
                },
            },
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });

        const serialized = await cache.getSerializedResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        );
        expect(serialized?.byteLength).toBe(jsonBytes.byteLength);
        expect(new TextDecoder().decode(serialized?.jsonBytes)).toBe(JSON.stringify(structuredResult));

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toEqual(structuredResult);
    });

    it('serialized PDF probe does not accept pageCount substring matches', () => {
        const bytes = new TextEncoder().encode(
            JSON.stringify({
                schemaVersion: SCHEMA_VERSION,
                mode: 'structured',
                document: { pageCount: 15, pages: [] },
            }),
        );

        expect((cache as any).isLikelySerializedPdfResult(bytes, 'structured', 1)).toBe(false);
        expect((cache as any).isLikelySerializedPdfResult(bytes, 'structured', 15)).toBe(true);
    });

    it('putResult then getEpubResult returns the cached EPUB document', async () => {
        const item = createCacheAttachment();

        await cache.putResult<EpubDocument>({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/epub+zip',
            result: epubDocument,
            metadata: {
                contentKind: 'epub',
                pageCount: null,
                pageLabels: null,
                pages: null,
                epubSections: [{ index: 0, rawHref: 'EPUB/chapter.xhtml', label: 'Chapter 1', itemCount: 1 }],
                epubExtractedTextChars: 1234,
            },
        });

        await expect(cache.getEpubResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            sourcePath,
        )).resolves.toEqual(epubDocument);

        const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
        expect(metadata?.contentKind).toBe('epub');
        expect(metadata?.documentMetadata).toEqual({
            content_kind: 'epub',
            sectionCount: 1,
            sections: [{ index: 0, rawHref: 'EPUB/chapter.xhtml', label: 'Chapter 1', itemCount: 1 }],
            pageCount: null,
            extractedTextChars: 1234,
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(payload?.contentKind).toBe('epub');
    });

    it('PDF getResult misses an EPUB row without deleting it', async () => {
        const item = createCacheAttachment();
        await cache.putResult<EpubDocument>({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/epub+zip',
            result: epubDocument,
            metadata: {
                contentKind: 'epub',
                pageCount: null,
                pageLabels: null,
                pages: null,
                epubSections: [{ index: 0, rawHref: 'EPUB/chapter.xhtml', itemCount: 1 }],
            },
        });

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toBeNull();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).not.toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
        await expect(cache.getEpubResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            sourcePath,
        )).resolves.toEqual(epubDocument);
    });

    it('a lookup that keeps other sources misses an entry cached from another path without discarding it', async () => {
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };
        await cache.putResult<EpubDocument>({
            item: createCacheAttachment(),
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/epub+zip',
            result: epubDocument,
            metadata: {
                contentKind: 'epub',
                pageCount: null,
                pageLabels: null,
                pages: null,
                epubSections: [{ index: 0, rawHref: 'EPUB/chapter.xhtml', itemCount: 1 }],
            },
        });

        await expect(cache.getEpubResult(ref, 'remote:k:1-ABCD1234-v3', { keepOtherSource: true }))
            .resolves.toBeNull();
        await expect(cache.getEpubResult(ref, sourcePath)).resolves.toEqual(epubDocument);

        // A plain lookup by another path treats the entry as stale.
        await expect(cache.getEpubResult(ref, 'remote:k:1-ABCD1234-v3')).resolves.toBeNull();
        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
    });

    it.each(['text', 'snapshot'] as const)(
        'does not write payload files for uncacheable %s metadata',
        async (contentKind) => {
            const item = createCacheAttachment();

            await cache.putResult({
                item,
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 3,
                contentType: 'text/plain',
                result: structuredResult,
                metadata: {
                    contentKind,
                    pageCount: 1,
                    pageLabels: { '0': '1' },
                    pages: onePageGeometry,
                },
            });

            expect(mockIOUtils.write).not.toHaveBeenCalled();
            expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
            expect(await db.getDocumentCachePayloadCount()).toBe(0);
        },
    );

    it('serializes maintenance and allows a retry after a failed operation', async () => {
        const calls: string[] = [];
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => { release = resolve; });
        const first = cache.runMaintenance(async () => {
            calls.push('first');
            await barrier;
            throw new Error('failed');
        });
        const rejected = expect(first).rejects.toThrow('failed');
        const second = cache.runMaintenance(async () => { calls.push('second'); });
        await vi.waitFor(() => expect(calls).toEqual(['first']));
        release();
        await rejected;
        await second;
        expect(calls).toEqual(['first', 'second']);
    });

    it.each(['object', 'serialized'].flatMap(mode =>
        ['same-library-other-item', 'other-library', 'same-item', 'same-library', 'clear-all']
            .map(scope => [mode, scope]),
    ))('scopes %s extraction invalidation to %s', async (mode, scope) => {
        const item = createCacheAttachment();
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        const jsonBytes = new TextEncoder().encode(JSON.stringify(structuredResult));
        const metadata = { pageCount: 1, pageLabels: null, pages: onePageGeometry };
        const serialized = {
            schemaVersion: structuredResult.schemaVersion, mode: 'structured' as const,
            pageCount: 1, byteLength: jsonBytes.byteLength, jsonBytes, cacheMetadata: metadata,
        };
        const create = vi.fn(async () => { await barrier; return structuredResult; });
        const createSerialized = vi.fn(async () => { await barrier; return serialized; });
        const input = { item, filePath: sourcePath, mode: 'structured' as const,
            sourceSizeBytes: 3, contentType: 'application/pdf' };
        const pending = mode === 'object'
            ? cache.getOrCreateResult({ ...input, create, metadata: () => metadata })
            : cache.getOrCreateSerializedResult({ ...input, create: createSerialized });
        await vi.waitFor(() => expect(create.mock.calls.length + createSerialized.mock.calls.length).toBe(1));
        if (scope === 'same-library-other-item') await cache.invalidate(item.libraryID, 'OTHER123');
        else if (scope === 'other-library') await cache.invalidateByLibrary(item.libraryID + 1);
        else if (scope === 'same-item') await cache.invalidate(item.libraryID, item.key);
        else if (scope === 'same-library') await cache.invalidateByLibrary(item.libraryID);
        else await cache.clearAll();
        release();
        const result = await pending;
        if (scope === 'same-library-other-item' || scope === 'other-library') {
            expect(result).not.toBeNull();
            expect(await cache.getResult({ libraryId: item.libraryID, zoteroKey: item.key }, 'structured', sourcePath)).toEqual(structuredResult);
        } else {
            expect(result).toBeNull();
            expect(await db.getDocumentCachePayloadCount()).toBe(0);
        }
    });

    it.each(['attachment', 'library'])('does not wait for an unrelated payload write during %s invalidation', async scope => {
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        mockIOUtils.write.mockImplementationOnce(async (path: string, bytes: Uint8Array) => {
            await barrier;
            files.set(path, bytes);
        });
        const pending = cache.putResult({
            item: createCacheAttachment(), filePath: sourcePath, mode: 'structured', sourceSizeBytes: 3,
            contentType: 'application/pdf', result: structuredResult,
            metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry },
        });
        await vi.waitFor(() => expect(mockIOUtils.write).toHaveBeenCalled());
        let invalidated = false;
        const invalidation = (scope === 'attachment' ? cache.invalidate(1, 'OTHER123') : cache.invalidateByLibrary(2))
            .then(() => { invalidated = true; });
        try { await vi.waitFor(() => expect(invalidated).toBe(true)); }
        finally { release(); await Promise.all([pending, invalidation]); }
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('starts fresh extraction instead of joining an invalidated attachment operation', async () => {
        const item = createCacheAttachment();
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        const create = vi.fn(async () => { await barrier; return structuredResult; });
        const input = { item, filePath: sourcePath, mode: 'structured' as const,
            sourceSizeBytes: 3, contentType: 'application/pdf',
            metadata: () => ({ pageCount: 1, pageLabels: null, pages: onePageGeometry }) };
        const old = cache.getOrCreateResult({ ...input, create });
        await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
        await cache.invalidate(item.libraryID, item.key);
        const freshCreate = vi.fn(async () => structuredResult);
        expect(await cache.getOrCreateResult({ ...input, create: freshCreate })).toEqual(structuredResult);
        expect(freshCreate).toHaveBeenCalledOnce();
        release();
        expect(await old).toBeNull();
    });

    it('does not let an extraction that ignores cancellation repopulate a cleared cache', async () => {
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => { release = resolve; });
        const create = vi.fn(async () => { await barrier; return structuredResult; });
        const extraction = cache.getOrCreateResult({
            item: createCacheAttachment(), filePath: sourcePath, mode: 'structured',
            sourceSizeBytes: 3, contentType: 'application/pdf', create,
            metadata: () => ({ pageCount: 1, pageLabels: null, pages: onePageGeometry }),
        });
        while (!create.mock.calls.length) await Promise.resolve();
        (globalThis as any).IOUtils.getChildren.mockResolvedValue([]);
        await cache.clearAll();
        release();
        expect(await extraction).toBeNull();
        expect(await db.getDocumentCacheMetadataCount()).toBe(0);
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
    });

    it('waits for an active payload write before deleting cache rows and files', async () => {
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => { release = resolve; });
        const write = mockIOUtils.write.mockImplementationOnce(async (path: string, bytes: Uint8Array) => {
            await barrier;
            files.set(path, bytes);
        });
        const pending = cache.putResult({
            item: createCacheAttachment(), filePath: sourcePath, mode: 'structured',
            sourceSizeBytes: 3, contentType: 'application/pdf', result: structuredResult,
            metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry },
        });
        await vi.waitFor(() => expect(write).toHaveBeenCalled());
        (globalThis as any).IOUtils.getChildren.mockImplementation(async () => [...files.keys()].filter((path) => path !== sourcePath));
        const clear = cache.clearAll();
        release();
        await pending;
        await clear;
        expect(await db.getDocumentCacheMetadataCount()).toBe(0);
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect([...files.keys()]).toEqual([sourcePath]);
    });

    it('reports disk deletion failures so cache deletion can be retried', async () => {
        (globalThis as any).IOUtils.getChildren.mockResolvedValue(['/cache/payload.json.gz']);
        mockIOUtils.remove.mockRejectedValueOnce(new Error('permission denied'));
        await expect(cache.clearAll()).rejects.toThrow('permission denied');
        await expect(cache.clearAll()).resolves.toMatchObject({ metadataRows: 0, payloadRows: 0 });
    });

    it('retains an OCR write arriving during clear and rejects a later native error verdict', async () => {
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        mockIOUtils.write.mockImplementationOnce(async (path: string, bytes: Uint8Array) => {
            await barrier;
            files.set(path, bytes);
        });
        const input = {
            item: createCacheAttachment(), filePath: sourcePath, mode: 'structured' as const,
            sourceSizeBytes: 3, contentType: 'application/pdf', result: structuredResult,
            metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry },
        };
        const native = cache.putResult(input);
        await vi.waitFor(() => expect(mockIOUtils.write).toHaveBeenCalled());
        const clear = cache.clearAll();
        const protectedWrite = cache.putResult({ ...input, metadata: { ...input.metadata, extractionSource: 'ocr' } });
        release();
        await Promise.all([native, clear, protectedWrite]);
        await cache.putErrorMetadata({ ...input, pageCount: 1, pageLabels: null, pages: null, errorCode: 'no_text_layer' });
        await cache.putResult(input);
        const payload = await db.getDocumentCachePayload(input.item.libraryID, input.item.key, 'structured');
        expect(payload?.extractionSource).toBe('ocr');
        expect((await cache.getMetadata({ libraryId: input.item.libraryID, zoteroKey: input.item.key }, sourcePath))?.errorCode).toBeNull();
        expect(await cache.getResult({ libraryId: input.item.libraryID, zoteroKey: input.item.key }, 'structured', sourcePath)).not.toBeNull();
    });

    it.each(['replacement', 'deletion', 'library invalidation'])('invalidates protected text for explicit %s', async reason => {
        const item = createCacheAttachment();
        await cache.putResult({ item, filePath: sourcePath, mode: 'structured', sourceSizeBytes: 3,
            contentType: 'application/pdf', result: structuredResult,
            metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry, extractionSource: 'ocr' } });
        if (reason === 'replacement') {
            mockIOUtils.stat.mockResolvedValue({ lastModified: 20, size: 4 } as any);
            expect(await cache.getMetadata({ libraryId: item.libraryID, zoteroKey: item.key }, sourcePath)).toBeNull();
        } else if (reason === 'deletion') {
            trashedItemKeys.add(item.key);
            await cache.runStartupGC();
        } else await cache.invalidateByLibrary(item.libraryID);
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(await db.getDocumentCacheMetadataCount()).toBe(0);
    });

    it('keeps OCR text and drops native text when an excluded library is invalidated', async () => {
        const scanned = createCacheAttachment();
        const native = createMockAttachment({ id: 101, key: 'EFGH5678', libraryID: 1 }) as unknown as CacheAttachmentItem;
        const other = createMockAttachment({ id: 102, key: 'IJKL9012', libraryID: 2 }) as unknown as CacheAttachmentItem;
        for (const [item, extractionSource] of [[scanned, 'ocr'], [native, undefined], [other, undefined]] as const) {
            await cache.putResult({ item, filePath: sourcePath, mode: 'structured', sourceSizeBytes: 3,
                contentType: 'application/pdf', result: structuredResult,
                metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry,
                    ...(extractionSource ? { extractionSource } : {}) } });
        }
        const nativePayload = await db.getDocumentCachePayload(1, native.key, 'structured');

        await cache.invalidateByLibrary(1, { retainProtectedOcr: true });

        expect(await db.getDocumentCachePayload(1, native.key, 'structured')).toBeNull();
        expect(await db.getDocumentCacheMetadataByKey(1, native.key)).toBeNull();
        expect(files.has(nativePayload!.payloadPath)).toBe(false);
        expect(await db.getDocumentCachePayload(2, other.key, 'structured')).not.toBeNull();
        const retained = await db.getDocumentCachePayload(1, scanned.key, 'structured');
        expect(retained).toMatchObject({ extractionSource: 'ocr' });
        expect(files.has(retained!.payloadPath)).toBe(true);
        expect(await cache.getResult({ libraryId: 1, zoteroKey: scanned.key }, 'structured', sourcePath)).not.toBeNull();
    });

    it('retains incompatible OCR bytes without serving them', async () => {
        const item = createCacheAttachment();
        await cache.putResult({ item, filePath: sourcePath, mode: 'structured', sourceSizeBytes: 3,
            contentType: 'application/pdf', result: structuredResult,
            metadata: { pageCount: 1, pageLabels: null, pages: onePageGeometry, extractionSource: 'ocr' } });
        const payload = await db.getDocumentCachePayload(item.libraryID, item.key, 'structured');
        await conn.queryAsync("UPDATE document_cache_payloads SET extraction_schema_version = 'incompatible'");
        expect(await cache.getResult({ libraryId: item.libraryID, zoteroKey: item.key }, 'structured', sourcePath)).toBeNull();
        await cache.clearAll();
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
        expect(files.has(payload!.payloadPath)).toBe(true);
    });

    describe('cache write after resolving (writeAfterResolve)', () => {
        const jsonBytes = new TextEncoder().encode(JSON.stringify(structuredResult));
        const created = () => ({
            schemaVersion: structuredResult.schemaVersion,
            mode: 'structured' as const,
            pageCount: 1,
            byteLength: jsonBytes.byteLength,
            jsonBytes,
            cacheMetadata: { pageCount: 1, pageLabels: { '0': '1' }, pages: onePageGeometry },
        });
        const ref = { libraryId: 1, zoteroKey: 'ABCD1234' };

        /** Hold every file write until the returned release is called. */
        function holdWrites(): () => void {
            let release!: () => void;
            const barrier = new Promise<void>((resolve) => { release = resolve; });
            mockIOUtils.write.mockImplementation(async (path: string, bytes: Uint8Array) => {
                await barrier;
                files.set(path, new Uint8Array(bytes));
            });
            return release;
        }

        async function request(
            create: () => Promise<ReturnType<typeof created>>,
            options: { writeAfterResolve?: boolean; onCacheWrite?: (ms: number) => void } = {},
        ) {
            return cache.getOrCreateSerializedResult({
                item: createCacheAttachment(),
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 0,
                contentType: 'application/pdf',
                lockScope: 'hot',
                expectedSourceIdentity: await cache.getSourceIdentitySnapshot(sourcePath),
                create,
                ...options,
            });
        }

        it('resolves before the write, shares the result while it runs, and serves the cache after', async () => {
            const release = holdWrites();
            const create = vi.fn(async () => created());
            const onCacheWrite = vi.fn();

            const result = await request(create, { writeAfterResolve: true, onCacheWrite });
            expect(result?.jsonBytes).toEqual(jsonBytes);
            await vi.waitFor(() => expect(mockIOUtils.write).toHaveBeenCalled());
            expect(onCacheWrite).not.toHaveBeenCalled();
            expect(await db.getDocumentCachePayloadCount()).toBe(0);

            // While the write runs, a request finds the result without extracting.
            const source = await cache.getSourceIdentitySnapshot(sourcePath);
            expect(cache.getUnwrittenResult({
                item: createCacheAttachment(), mode: 'structured', source, serialized: true, lockScope: 'hot',
            })).toBe(result);
            expect(cache.getUnwrittenResult({
                item: createCacheAttachment(), mode: 'structured', source, serialized: false, lockScope: 'hot',
            })).toBeNull();
            await expect(request(create)).resolves.toBe(result);
            expect(create).toHaveBeenCalledOnce();

            release();
            await vi.waitFor(() => expect(onCacheWrite).toHaveBeenCalledOnce());
            expect(onCacheWrite.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
            await vi.waitFor(() => expect(cache.getUnwrittenResult({
                item: createCacheAttachment(), mode: 'structured', source, serialized: true, lockScope: 'hot',
            })).toBeNull());
            expect(await db.getDocumentCachePayloadCount()).toBe(1);
            const cached = await request(create);
            expect(new TextDecoder().decode(cached?.jsonBytes)).toBe(JSON.stringify(structuredResult));
            expect(create).toHaveBeenCalledOnce();
            expect((await cache.getSerializedResult(ref, 'structured', sourcePath))?.byteLength).toBe(jsonBytes.byteLength);
        });

        it('keeps the result when the write fails, and the next request extracts again', async () => {
            mockIOUtils.write.mockRejectedValue(new Error('disk full'));
            const create = vi.fn(async () => created());
            const onCacheWrite = vi.fn();

            const result = await request(create, { writeAfterResolve: true, onCacheWrite });
            expect(result?.jsonBytes).toEqual(jsonBytes);
            await vi.waitFor(() => expect(onCacheWrite).toHaveBeenCalledOnce());
            expect(await db.getDocumentCachePayloadCount()).toBe(0);

            mockIOUtils.write.mockImplementation(async (path: string, bytes: Uint8Array) => {
                files.set(path, new Uint8Array(bytes));
            });
            await vi.waitFor(async () => {
                await request(create);
                expect(create).toHaveBeenCalledTimes(2);
            });
        });

        it('resolves only after the write by default', async () => {
            const release = holdWrites();
            const onCacheWrite = vi.fn();
            let resolved = false;
            const pending = request(async () => created(), { onCacheWrite }).then((value) => {
                resolved = true;
                return value;
            });
            await vi.waitFor(() => expect(mockIOUtils.write).toHaveBeenCalled());
            expect(resolved).toBe(false);
            release();
            await expect(pending).resolves.toMatchObject({ byteLength: jsonBytes.byteLength });
            expect(onCacheWrite).toHaveBeenCalledOnce();
            expect(await db.getDocumentCachePayloadCount()).toBe(1);
        });
    });

    it('coalesces concurrent cold result creation for the same source identity', async () => {
        const item = createCacheAttachment();
        let createCalls = 0;
        let releaseCreate!: () => void;
        const createBarrier = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        const create = vi.fn(async (_signal: AbortSignal) => {
            createCalls++;
            await createBarrier;
            return structuredResult;
        });

        const first = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            create,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        });

        while (createCalls === 0) {
            await Promise.resolve();
        }

        const second = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            create,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        });

        releaseCreate();
        await expect(Promise.all([first, second])).resolves.toEqual([
            structuredResult,
            structuredResult,
        ]);
        expect(create).toHaveBeenCalledTimes(1);
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('keeps shared extraction alive while another waiter remains active', async () => {
        const item = createCacheAttachment();
        const firstController = new AbortController();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        let createCalls = 0;
        let createSignal: AbortSignal | null = null;
        let releaseCreate!: () => void;
        const createBarrier = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        const create = vi.fn(async (signal: AbortSignal) => {
            createCalls++;
            createSignal = signal;
            await createBarrier;
            expect(signal.aborted).toBe(false);
            return structuredResult;
        });

        const first = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            abortSignal: firstController.signal,
            expectedSourceIdentity,
            create,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        });

        while (createCalls === 0) {
            await Promise.resolve();
        }

        const second = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            expectedSourceIdentity,
            create,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        });

        await Promise.resolve();
        await Promise.resolve();

        firstController.abort();
        await expect(first).rejects.toThrow('Operation aborted');
        expect(createSignal).not.toBeNull();
        expect(createSignal!.aborted).toBe(false);

        releaseCreate();
        await expect(second).resolves.toEqual(structuredResult);
        expect(create).toHaveBeenCalledTimes(1);
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('extends the shared abort deadline when a longer-budget caller joins', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        let createSignal: AbortSignal | null = null;
        let releaseCreate!: () => void;
        const createBarrier = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        const create = vi.fn(async (signal: AbortSignal) => {
            createSignal = signal;
            await createBarrier;
            return structuredResult;
        });
        const metadata = (result: BeaverExtractResult) => ({
            pageCount: result.document.pageCount,
            pageLabels: result.document.pageLabels ?? null,
            pages: onePageGeometry,
        });

        const first = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 25,
            expectedSourceIdentity,
            create,
            metadata,
        });

        // Prefer mock.calls over `while (createSignal === null)` — that loop
        // narrows the closure-assigned let to `never` under TypeScript CFA.
        while (create.mock.calls.length === 0) {
            await Promise.resolve();
        }

        // A caller with a longer budget joins the in-flight extraction: the
        // shared deadline must extend to its budget, not stay pinned at the
        // creator's.
        const second = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 5000,
            expectedSourceIdentity,
            create,
            metadata,
        });

        // Well past the creator's 25 ms budget the extraction must still be
        // alive, because the joiner's budget has not expired.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(createSignal).not.toBeNull();
        expect(createSignal!.aborted).toBe(false);

        releaseCreate();
        await expect(Promise.all([first, second])).resolves.toEqual([
            structuredResult,
            structuredResult,
        ]);
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('does not shorten the shared abort deadline when a shorter-budget caller joins', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        let createSignal: AbortSignal | null = null;
        let releaseCreate!: () => void;
        const createBarrier = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        const create = vi.fn(async (signal: AbortSignal) => {
            createSignal = signal;
            await createBarrier;
            return structuredResult;
        });
        const metadata = (result: BeaverExtractResult) => ({
            pageCount: result.document.pageCount,
            pageLabels: result.document.pageLabels ?? null,
            pages: onePageGeometry,
        });

        const first = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 5000,
            expectedSourceIdentity,
            create,
            metadata,
        });

        while (create.mock.calls.length === 0) {
            await Promise.resolve();
        }

        const second = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 25,
            expectedSourceIdentity,
            create,
            metadata,
        });

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(createSignal).not.toBeNull();
        expect(createSignal!.aborted).toBe(false);

        releaseCreate();
        await expect(Promise.all([first, second])).resolves.toEqual([
            structuredResult,
            structuredResult,
        ]);
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('keeps hot and background extractions in separate single-flight scopes', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        let hotSignal: AbortSignal | null = null;
        let releaseBackground!: () => void;
        const backgroundBarrier = new Promise<void>((resolve) => {
            releaseBackground = resolve;
        });
        const hotCreate = vi.fn(
            (signal: AbortSignal) => new Promise<BeaverExtractResult>((_, reject) => {
                hotSignal = signal;
                signal.addEventListener('abort', () => reject(new Error('hot worker terminated')), { once: true });
            }),
        );
        const backgroundCreate = vi.fn(async () => {
            await backgroundBarrier;
            return structuredResult;
        });
        const common = {
            item,
            filePath: sourcePath,
            mode: 'structured' as const,
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            expectedSourceIdentity,
            metadata: (result: BeaverExtractResult) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        };

        const hot = cache.getOrCreateResult({
            ...common,
            lockScope: 'hot',
            sharedTimeoutMs: 25,
            create: hotCreate,
        });
        while (hotCreate.mock.calls.length === 0) await Promise.resolve();

        const background = cache.getOrCreateResult({
            ...common,
            lockScope: 'background',
            sharedTimeoutMs: 5000,
            create: backgroundCreate,
        });

        await expect(hot).rejects.toThrow('hot worker terminated');
        expect(hotSignal).not.toBeNull();
        expect(hotSignal!.aborted).toBe(true);
        expect(hotCreate).toHaveBeenCalledTimes(1);
        expect(backgroundCreate).toHaveBeenCalledTimes(1);

        releaseBackground();
        await expect(background).resolves.toEqual(structuredResult);
    });

    it('recomputes the shared deadline when a longer-budget waiter cancels', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        const longWaiterController = new AbortController();
        let createSignal: AbortSignal | null = null;
        const hungCreate = vi.fn(
            (signal: AbortSignal) => new Promise<BeaverExtractResult>((_, reject) => {
                createSignal = signal;
                signal.addEventListener('abort', () => reject(new Error('worker terminated')), { once: true });
            }),
        );
        const common = {
            item,
            filePath: sourcePath,
            mode: 'structured' as const,
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            expectedSourceIdentity,
            create: hungCreate,
            metadata: (result: BeaverExtractResult) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        };

        const short = cache.getOrCreateResult({ ...common, sharedTimeoutMs: 50 });
        while (hungCreate.mock.calls.length === 0) await Promise.resolve();
        const long = cache.getOrCreateResult({
            ...common,
            sharedTimeoutMs: 5000,
            abortSignal: longWaiterController.signal,
        });
        const longOutcome = long.catch((error) => error);

        longWaiterController.abort();
        await expect(longOutcome).resolves.toMatchObject({ message: 'Operation aborted' });
        await expect(short).rejects.toThrow('worker terminated');
        expect(createSignal).not.toBeNull();
        expect(createSignal!.aborted).toBe(true);
    });

    it('clears a timer armed by a joiner while the result is being stored', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        let createSignal: AbortSignal | null = null;
        let releasePut!: () => void;
        const putBarrier = new Promise<void>((resolve) => {
            releasePut = resolve;
        });
        const putSpy = vi.spyOn(cache, 'putResult').mockImplementation(async () => putBarrier);
        const create = vi.fn(async (signal: AbortSignal) => {
            createSignal = signal;
            return structuredResult;
        });
        const common = {
            item,
            filePath: sourcePath,
            mode: 'structured' as const,
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 30,
            expectedSourceIdentity,
            create,
            metadata: (result: BeaverExtractResult) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        };

        try {
            const first = cache.getOrCreateResult(common);
            while (putSpy.mock.calls.length === 0) await Promise.resolve();
            const second = cache.getOrCreateResult(common);
            releasePut();

            await expect(Promise.all([first, second])).resolves.toEqual([
                structuredResult,
                structuredResult,
            ]);
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(createSignal!.aborted).toBe(false);
        } finally {
            putSpy.mockRestore();
        }
    });

    it('aborts a detached shared extraction at sharedTimeoutMs and clears the in-flight lock', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        // Fake worker call that never resolves on its own; like the real
        // worker client, it settles only when the shared-extraction budget
        // aborts its signal (terminate-on-abort).
        const hungCreate = vi.fn(
            (signal: AbortSignal) => new Promise<BeaverExtractResult>((_, reject) => {
                signal.addEventListener('abort', () => reject(new Error('worker terminated')), { once: true });
            }),
        );

        const pending = cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 20,
            expectedSourceIdentity,
            create: hungCreate,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        });

        await expect(pending).rejects.toThrow('worker terminated');
        expect(hungCreate).toHaveBeenCalledTimes(1);
        expect(await db.getDocumentCachePayloadCount()).toBe(0);

        // The in-flight lock is released, so the next caller starts a fresh
        // extraction instead of joining the dead one.
        const freshCreate = vi.fn(async (_signal: AbortSignal) => structuredResult);
        await expect(cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            sharedTimeoutMs: 20,
            expectedSourceIdentity,
            create: freshCreate,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        })).resolves.toEqual(structuredResult);
        expect(freshCreate).toHaveBeenCalledTimes(1);
    });

    it('passes the caller abort signal to cold result creation', async () => {
        const item = createCacheAttachment();
        const controller = new AbortController();
        const create = vi.fn(async (signal: AbortSignal): Promise<BeaverExtractResult> => {
            expect(signal.aborted).toBe(true);
            throw new Error('aborted');
        });
        controller.abort();

        await expect(cache.getOrCreateResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            abortSignal: controller.signal,
            create,
            metadata: (result) => ({
                pageCount: result.document.pageCount,
                pageLabels: result.document.pageLabels ?? null,
                pages: onePageGeometry,
            }),
        })).rejects.toThrow('aborted');

        expect(create).toHaveBeenCalledTimes(1);
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
    });

    it('skips storing a result when the local source changes after the initial snapshot', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        mockIOUtils.stat.mockResolvedValue({ lastModified: 20, size: 3 } as any);

        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
            expectedSourceIdentity,
        });

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
    });

    it('maxSourceSizeBytes rejects a valid hit without deleting it', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
            { maxSourceSizeBytes: 2 },
        )).resolves.toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('corrupt gzip returns null, deletes payload, and keeps metadata', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        files.set(payload!.payloadPath, gzipString('{not json'));

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toBeNull();

        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).not.toBeNull();
    });

    it('corrupt metadata JSON is stale and deletes payload before parsing it', async () => {
        const raw = conn.getRawDB();
        const payloadPath = '/cache/corrupt-metadata.gz';
        files.set(payloadPath, gzipString(JSON.stringify(structuredResult)));
        raw.prepare(`
            INSERT INTO document_cache_metadata (
                item_id, library_id, zotero_key, content_kind, file_path,
                file_mtime_ms, file_size_bytes, source_size_bytes, content_type,
                document_metadata_json, extraction_schema_version, metadata_format_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            100,
            1,
            'ABCD1234',
            'pdf',
            sourcePath,
            10,
            3,
            3,
            'application/pdf',
            '{not json',
            SCHEMA_VERSION,
            1,
        );
        const metadataId = (raw.prepare(`
            SELECT id FROM document_cache_metadata
            WHERE library_id = 1 AND zotero_key = 'ABCD1234'
        `).get() as { id: number }).id;
        raw.prepare(`
            INSERT INTO document_cache_payloads (
                metadata_id, item_id, library_id, zotero_key, payload_kind, content_kind,
                source_file_path, source_file_mtime_ms, source_file_size_bytes,
                source_size_bytes, payload_path, payload_size_bytes, payload_sha256,
                extraction_schema_version, cache_format_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            metadataId,
            100,
            1,
            'ABCD1234',
            'structured',
            'pdf',
            sourcePath,
            10,
            3,
            3,
            payloadPath,
            files.get(payloadPath)!.byteLength,
            null,
            SCHEMA_VERSION,
            1,
        );

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toBeNull();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payloadPath)).toBe(false);
    });

    it('metadata discriminator mismatch is stale and deletes payload', async () => {
        const raw = conn.getRawDB();
        const payloadPath = '/cache/mismatch-metadata.gz';
        files.set(payloadPath, gzipString(JSON.stringify(structuredResult)));
        raw.prepare(`
            INSERT INTO document_cache_metadata (
                item_id, library_id, zotero_key, content_kind, file_path,
                file_mtime_ms, file_size_bytes, source_size_bytes, content_type,
                document_metadata_json, extraction_schema_version, metadata_format_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            100,
            1,
            'ABCD1234',
            'pdf',
            sourcePath,
            10,
            3,
            3,
            'application/pdf',
            JSON.stringify({ content_kind: 'epub', sectionCount: 1, sections: [] }),
            SCHEMA_VERSION,
            1,
        );
        const metadataId = (raw.prepare(`
            SELECT id FROM document_cache_metadata
            WHERE library_id = 1 AND zotero_key = 'ABCD1234'
        `).get() as { id: number }).id;
        raw.prepare(`
            INSERT INTO document_cache_payloads (
                metadata_id, item_id, library_id, zotero_key, payload_kind, content_kind,
                source_file_path, source_file_mtime_ms, source_file_size_bytes,
                source_size_bytes, payload_path, payload_size_bytes, payload_sha256,
                extraction_schema_version, cache_format_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            metadataId,
            100,
            1,
            'ABCD1234',
            'structured',
            'pdf',
            sourcePath,
            10,
            3,
            3,
            payloadPath,
            files.get(payloadPath)!.byteLength,
            null,
            SCHEMA_VERSION,
            1,
        );

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toBeNull();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payloadPath)).toBe(false);
    });

    it('overwrites a corrupt orphan at the content-addressed payload path', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const firstPayload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        await db.deleteDocumentCacheMetadata(1, 'ABCD1234');
        files.set(firstPayload!.payloadPath, new Uint8Array([9, 9, 9]));

        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });

        const secondPayload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(secondPayload?.payloadPath).toBe(firstPayload?.payloadPath);
        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toEqual(structuredResult);
    });

    it('putErrorMetadata deletes existing payload rows and files', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');

        await cache.putErrorMetadata({
            item,
            filePath: sourcePath,
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            errorCode: 'no_text_layer',
            pageCount: 1,
            pageLabels: { '0': '1' },
            pages: onePageGeometry,
        });

        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payload!.payloadPath)).toBe(false);
        const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
        expect(metadata?.errorCode).toBe('no_text_layer');
    });

    it('putErrorMetadata stores the error code and preserves page metadata', async () => {
        const item = createCacheAttachment();

        await cache.putErrorMetadata({
            item,
            filePath: sourcePath,
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            errorCode: 'encrypted',
            pageCount: 7,
            pageLabels: { '0': 'i' },
            pages: onePageGeometry,
        });

        const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
        expect(metadata?.errorCode).toBe('encrypted');
        expect(metadata?.pageCount).toBe(7);
        expect(metadata?.pageLabels).toEqual({ '0': 'i' });
    });

    it('does not delete the active payload when source changes but output bytes match', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const firstPayload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        mockIOUtils.stat.mockResolvedValue({ lastModified: 20, size: 3 } as any);

        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });

        const secondPayload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(secondPayload?.payloadPath).toBe(firstPayload?.payloadPath);
        expect(files.has(secondPayload!.payloadPath)).toBe(true);
    });

    it('payload freshness treats metadata and payload content-kind mismatch as stale', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        const raw = conn.getRawDB();
        raw.prepare(`
            UPDATE document_cache_payloads
            SET content_kind = 'epub', extraction_schema_version = '1'
            WHERE id = ?
        `).run(payload!.id);

        await expect(cache.getResult(
            { libraryId: 1, zoteroKey: 'ABCD1234' },
            'structured',
            sourcePath,
        )).resolves.toBeNull();

        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payload!.payloadPath)).toBe(false);
    });

    it('startup GC removes cache entries for attachments missing from Zotero', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(payload).not.toBeNull();

        existingItemKeys.delete('ABCD1234');
        await cache.runStartupGC();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payload!.payloadPath)).toBe(false);
    });

    it('startup GC removes cache entries for attachments moved to the trash', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        expect(payload).not.toBeNull();

        trashedItemKeys.add('ABCD1234');
        await cache.runStartupGC();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payload!.payloadPath)).toBe(false);
    });

    it('startup GC keeps cache entries for attachments still present in Zotero', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });

        await cache.runStartupGC();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).not.toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('startup GC keeps valid EPUB cache entries', async () => {
        const item = createCacheAttachment();
        await cache.putResult<EpubDocument>({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/epub+zip',
            result: epubDocument,
            metadata: {
                contentKind: 'epub',
                pageCount: null,
                pageLabels: null,
                pages: null,
                epubSections: [{ index: 0, rawHref: 'EPUB/chapter.xhtml', itemCount: 1 }],
            },
        });

        await cache.runStartupGC();

        const metadata = await db.getDocumentCacheMetadataByKey(1, 'ABCD1234');
        expect(metadata?.contentKind).toBe('epub');
        expect(metadata?.extractionSchemaVersion).toBe('2');
        expect(await db.getDocumentCachePayloadCount()).toBe(1);
    });

    it('anchors a late joiner shared deadline to lock creation, not join time', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        const metadata = (result: BeaverExtractResult) => ({
            pageCount: result.document.pageCount,
            pageLabels: result.document.pageLabels ?? null,
            pages: onePageGeometry,
        });
        // Worker op that never resolves on its own; only the shared-extraction
        // budget's abort can end it.
        const create = vi.fn((_signal: AbortSignal) => new Promise<BeaverExtractResult>(() => {}));

        vi.useFakeTimers();
        try {
            const leader = cache.getOrCreateResult({
                item,
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 3,
                contentType: 'application/pdf',
                sharedTimeoutMs: 62_000,
                expectedSourceIdentity,
                readCached: async () => null,
                create,
                metadata,
            });
            leader.catch(() => undefined);

            // Let the leader register the in-flight lock and arm the shared timer.
            while ((cache as any).extractionLocks.size === 0) await Promise.resolve();
            const entry = [...(cache as any).extractionLocks.values()][0] as {
                controller: AbortController;
            };

            // A late joiner arrives 45s into the shared extraction with a fresh
            // 62s budget.
            await vi.advanceTimersByTimeAsync(45_000);
            const joiner = cache.getOrCreateResult({
                item,
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 3,
                contentType: 'application/pdf',
                sharedTimeoutMs: 62_000,
                expectedSourceIdentity,
                readCached: async () => null,
                create,
                metadata,
            });
            joiner.catch(() => undefined);

            // The joiner must not push the deadline to join+62s (107s). It stays
            // anchored at creation+62s, so the extraction is still alive just
            // before 62s and aborted just after.
            await vi.advanceTimersByTimeAsync(16_999);
            expect(entry.controller.signal.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(2);
            expect(entry.controller.signal.aborted).toBe(true);

            // create ran once (leader); the joiner shared the in-flight slot.
            expect(create).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('leaves the shared extraction uncapped when an uncapped waiter joins', async () => {
        const item = createCacheAttachment();
        const expectedSourceIdentity = await cache.getSourceIdentitySnapshot(sourcePath);
        const metadata = (result: BeaverExtractResult) => ({
            pageCount: result.document.pageCount,
            pageLabels: result.document.pageLabels ?? null,
            pages: onePageGeometry,
        });
        const create = vi.fn((_signal: AbortSignal) => new Promise<BeaverExtractResult>(() => {}));

        vi.useFakeTimers();
        try {
            const leader = cache.getOrCreateResult({
                item,
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 3,
                contentType: 'application/pdf',
                sharedTimeoutMs: 62_000,
                expectedSourceIdentity,
                readCached: async () => null,
                create,
                metadata,
            });
            leader.catch(() => undefined);

            while ((cache as any).extractionLocks.size === 0) await Promise.resolve();
            const entry = [...(cache as any).extractionLocks.values()][0] as {
                controller: AbortController;
                sharedTimer: ReturnType<typeof setTimeout> | null;
            };
            expect(entry.sharedTimer).not.toBeNull();

            // A waiter with no budget joins: the shared timer is cleared and the
            // extraction runs uncapped.
            const joiner = cache.getOrCreateResult({
                item,
                filePath: sourcePath,
                mode: 'structured',
                sourceSizeBytes: 3,
                contentType: 'application/pdf',
                sharedTimeoutMs: undefined,
                expectedSourceIdentity,
                readCached: async () => null,
                create,
                metadata,
            });
            joiner.catch(() => undefined);

            expect(entry.sharedTimer).toBeNull();

            // Well past the leader's 62s budget the extraction is still alive.
            await vi.advanceTimersByTimeAsync(120_000);
            expect(entry.controller.signal.aborted).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('startup GC removes cache rows whose schema version mismatches the content kind', async () => {
        const item = createCacheAttachment();
        await cache.putResult({
            item,
            filePath: sourcePath,
            mode: 'structured',
            sourceSizeBytes: 3,
            contentType: 'application/pdf',
            result: structuredResult,
            metadata: {
                pageCount: 1,
                pageLabels: { '0': '1' },
                pages: onePageGeometry,
            },
        });
        const payload = await db.getDocumentCachePayload(1, 'ABCD1234', 'structured');
        const raw = conn.getRawDB();
        raw.exec(`UPDATE document_cache_metadata SET extraction_schema_version = '3'`);

        await cache.runStartupGC();

        expect(await db.getDocumentCacheMetadataByKey(1, 'ABCD1234')).toBeNull();
        expect(await db.getDocumentCachePayloadCount()).toBe(0);
        expect(files.has(payload!.payloadPath)).toBe(false);
    });
});
