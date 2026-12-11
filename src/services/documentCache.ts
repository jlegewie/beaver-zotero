import { BeaverDB } from './database';
import type {
    DocumentCacheErrorCode,
    DocumentCacheExtractionMode,
    DocumentCacheMetadataInput,
    DocumentCacheMetadataRecord,
    DocumentCachePageLabels,
    DocumentCachePayloadKind,
    DocumentCachePayloadRecord,
} from './database';
import {
    getFileSignature,
    isRemoteFilePath,
    parseLocalSourceIdentity,
    type FileSignature,
} from './documentFileIdentity';
import { logger } from '@beaver/agent-core/platform/logger';
import {
    gzipJsonValueChunked,
    gzipUtf8BytesChunked,
    gunzipToBytes,
    gunzipToString,
} from '../utils/gzip';
import { createAbortController } from '../utils/abortController';
import { sha256Hex } from '../utils/hash';
import { getPref } from '../utils/prefs';
import type {
    BeaverExtractResult,
    SerializedBeaverExtractResult,
} from '@beaver/agent-core/extract/schema';
import {
    validateMarkdownExtractResult,
    validateStructuredExtractResult,
} from '../beaver-extract/schema/validators';
import type { PageGeometry } from '@beaver/agent-core/extract/types';
import { derivedPageLabelsForCache } from '../beaver-extract/pipeline/output';
import { pdfExtractionPreset } from '../beaver-extract/schema/presets';
import {
    buildEpubCachedMetadata,
    buildPdfCachedMetadata,
    buildSnapshotCachedMetadata,
    type EpubSectionSummary,
    type SnapshotSectionSummary,
} from '@beaver/agent-core/extract/document/shared/contentKinds';
import {
    expectedExtractionSchemaVersion,
    type ExtractContentKind,
} from './documentExtraction/shared/extractionSchemaVersions';
import { validateEpubDocument, type EpubDocument } from './documentExtraction/epub';
import { validateSnapshotDocument, type SnapshotDocument } from './documentExtraction/snapshot';
import { computeStructuredDocumentHash } from './documentExtraction/structuredDocumentHash';
import type { DocumentExtractResult } from '@beaver/agent-core/extract/document/shared/documentExtractResult';

export const DOCUMENT_METADATA_FORMAT_VERSION = 1;
export const DOCUMENT_PAYLOAD_FORMAT_VERSION = 1;

/** Fraction of the budget an eviction pass frees down to (hysteresis). */
const BUDGET_EVICTION_TARGET_RATIO = 0.9;
/** Payload rows fetched per eviction batch. */
const BUDGET_EVICTION_BATCH = 500;
/** Minimum wall-clock gap between write-triggered eviction passes. */
const BUDGET_PASS_MIN_INTERVAL_MS = 60_000;
/** Bytes written that force an eviction pass before the interval elapses. */
const BUDGET_PASS_BYTES_THRESHOLD = 50 * 1024 * 1024;

export type ExtractionMode = DocumentCacheExtractionMode;
export type PayloadKind = DocumentCachePayloadKind;
export type PageLabels = DocumentCachePageLabels;
export type { PageGeometry } from '@beaver/agent-core/extract/types';
export type DocumentCacheMetadata = DocumentCacheMetadataRecord;
export type DocumentPayloadRecord = DocumentCachePayloadRecord;

export interface DocumentPreflightMetadata {
    pageCount: number | null;
    pageLabels: PageLabels | null;
    errorCode: DocumentCacheErrorCode | null;
    contentType: string;
}

export interface DocumentCacheStats {
    /** Processed files are missing cached content and space is available. */
    can_prepare_uncached_files?: boolean;
    /** Distinct registered documents with compatible payloads, excluding error metadata. */
    cached_document_count: number;
    metadata_count: number;
    payload_count: number;
    payload_cache_dir: string;
    /** Total compressed size of all cached payloads. */
    payload_total_bytes: number;
    protected_ocr_bytes?: number;
    ocr_repreparation_required_count?: number;
    /** Configured size budget; 0 when the budget is disabled. */
    payload_budget_bytes: number;
}

type DocumentRef = { libraryId: number; zoteroKey: string };

/** A retained OCR preparation that must be prepared again before it is served. */
export interface ProtectedRepreparation {
    /** Page count recorded when the scan was prepared. */
    pageCount: number | null;
    sourceSizeBytes: number;
}

/**
 * Minimal item identity the cache stores with each entry. Zotero.Item
 * satisfies it structurally; external files pass a synthetic ref
 * ({ id: 0, libraryID: EXTERNAL_LIBRARY_ID, key: extKey }).
 */
export interface DocumentCacheItemRef {
    id: number;
    libraryID: number;
    key: string;
}

export interface SourceLookupOptions {
    /**
     * Miss without discarding an entry cached from another path, such as the
     * local file a remote-identity lookup does not match.
     */
    keepOtherSource?: boolean;
}

export interface DomResultLookupOptions extends SourceLookupOptions {
    maxSourceSizeBytes?: number;
}

export interface DocumentCacheSourceIdentity {
    filePath: string;
    fileSignature: FileSignature;
    sourceSizeBytes: number;
}

interface CacheMetadataInput {
    extractionSource?: "native" | "ocr";
    /** md5 of the local source bytes an OCR payload was prepared from. */
    sourceMd5?: string | null;
    contentKind?: ExtractContentKind;
    pageCount: number | null;
    pageLabels: PageLabels | Record<number, string> | null;
    /**
     * Printed page numbers from full structured extraction; `null` when
     * that extraction has none, absent when the write does not know (a
     * metadata-only preflight keeps the value already stored for the source).
     */
    derivedPageLabels?: PageLabels | Record<number, string> | null;
    pages: (PageGeometry | null)[] | null;
    epubSections?: EpubSectionSummary[];
    /** EPUB total page count (max stamped `pageNumber`); PDF uses `pageCount`. */
    epubPageCount?: number | null;
    /** Extraction-diagnostics text total; flags image-only EPUBs on read. */
    epubExtractedTextChars?: number | null;
    snapshotSections?: SnapshotSectionSummary[];
    /** Snapshot document title (first section label). */
    snapshotTitle?: string;
    /** Snapshot total synthetic page count; PDF uses `pageCount`. */
    snapshotPageCount?: number | null;
    /** Extraction-diagnostics text total; flags text-empty snapshots on read. */
    snapshotExtractedTextChars?: number | null;
    /** Authoritative error reason; omitted or `null` marks a successful extraction. */
    errorCode?: DocumentCacheErrorCode | null;
}

/** Bytes of a serialized result searched for the document's derived page labels. */
const DERIVED_LABELS_SCAN_BYTES = 1024 * 1024;

/**
 * Read `document.derivedPageLabels` from a serialized structured result
 * without parsing the whole payload. The document object writes its label maps
 * before its pages, so only a prefix is decoded. Returns `null` when the
 * document has no derived labels and `undefined` when the prefix does not tell.
 */
export function derivedPageLabelsFromSerializedResult(
    jsonBytes: Uint8Array,
): Record<string, string> | null | undefined {
    const text = new TextDecoder().decode(
        jsonBytes.subarray(0, Math.min(jsonBytes.byteLength, DERIVED_LABELS_SCAN_BYTES)),
    );
    const documentStart = text.indexOf('"document":{');
    if (documentStart < 0) return undefined;
    const key = '"derivedPageLabels":';
    const keyIndex = text.indexOf(key, documentStart);
    const pagesIndex = text.indexOf('"pages":', documentStart);
    if (keyIndex < 0 || (pagesIndex >= 0 && pagesIndex < keyIndex)) {
        return pagesIndex >= 0 ? null : undefined;
    }
    const start = keyIndex + key.length;
    if (text[start] !== '{') return undefined;
    let inString = false;
    for (let i = start + 1; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (char === '\\') i++;
            else if (char === '"') inString = false;
        } else if (char === '"') {
            inString = true;
        } else if (char === '}') {
            try {
                const parsed: unknown = JSON.parse(text.slice(start, i + 1));
                if (!parsed || typeof parsed !== 'object') return undefined;
                const labels = Object.fromEntries(
                    Object.entries(parsed as Record<string, unknown>)
                        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
                );
                return Object.keys(labels).length > 0 ? labels : null;
            } catch {
                return undefined;
            }
        }
    }
    return undefined;
}

interface CacheablePayload {
    schemaVersion: string;
}

export interface SerializedDocumentCacheResult extends CacheablePayload {
    mode: ExtractionMode;
    document: { pageCount: number };
    byteLength: number;
    jsonBytes: Uint8Array;
    metadata: CacheMetadataInput;
}

interface ExtractionLockEntry<T extends CacheablePayload = BeaverExtractResult> {
    promise: Promise<T | null>;
    controller: AbortController;
    /** Active callers and their absolute deadlines; `null` means uncapped. */
    waiters: Map<symbol, number | null>;
    settled: boolean;
    sharedTimer: ReturnType<typeof setTimeout> | null;
    /** Wall-clock time the in-flight lock was created; anchors waiter deadlines. */
    createdAt: number;
    /** The extracted result while its deferred cache write runs (`writeAfterResolve`). */
    unwritten?: T;
    /** The deferred cache write; the lock stays registered until it settles. */
    pendingWrite?: Promise<void>;
}

/** How `getOrCreateResult` / `getOrCreateSerializedResult` store a fresh result. */
interface SharedResultWriteOptions {
    /**
     * Resolve the waiters as soon as the result exists and write the cache
     * entry afterwards. Until the write settles, callers that join the
     * extraction (or ask `getUnwrittenResult`) get the in-memory result. A
     * failed write is logged, not surfaced.
     */
    writeAfterResolve?: boolean;
    /** Called with the cache write's duration, ms, once it settles. */
    onCacheWrite?: (ms: number) => void;
}

/** Full-document PDF extraction cache backed by SQLite metadata and gzip payload files. */
export class DocumentCache {
    private db: BeaverDB;
    private payloadCacheDir = '';
    private clearing: Promise<{ metadataRows: number; payloadRows: number }> | null = null;
    private cacheGeneration = 0;
    private libraryGenerations = new Map<number, number>();
    private attachmentGenerations = new Map<string, number>();
    private maintenance: Promise<void> | null = null;
    private activeWrites = new Set<Promise<void>>();
    private itemWriteLocks = new Map<string, Promise<void>>();
    private writeLocks = new Map<string, Promise<void>>();
    private extractionLocks = new Map<string, ExtractionLockEntry<CacheablePayload>>();
    /** In-flight uncached extractions; clearing the cache leaves them running. */
    private uncachedExtractions = new Map<string, ExtractionLockEntry<CacheablePayload>>();
    /** Wall-clock time of the last size-budget pass; 0 = never run. */
    private lastBudgetPassAt = 0;
    /** Payload bytes written since the last size-budget pass. */
    private bytesWrittenSinceBudgetPass = 0;
    /** In-flight size-budget pass, so passes never overlap. */
    private budgetPass: Promise<{ evicted: number; bytesFreed: number }> | null = null;
    /** Set while a follow-up pass is already armed behind the in-flight one. */
    private budgetPassFollowUp = false;

    constructor(db: BeaverDB, payloadCacheDir = '') {
        this.db = db;
        this.payloadCacheDir = payloadCacheDir;
    }

    /** Initialize the cache directory under the Zotero profile. */
    async init(): Promise<void> {
        const profileDir = Zotero.File.pathToFile(Zotero.Profile.dir);
        const beaverDir = profileDir.clone();
        beaverDir.append('beaver');
        if (!beaverDir.exists()) {
            beaverDir.create(Ci.nsIFile.DIRECTORY_TYPE ?? 1, 0o700);
        }

        const cacheDir = beaverDir.clone();
        cacheDir.append('document-cache');
        if (!cacheDir.exists()) {
            cacheDir.create(Ci.nsIFile.DIRECTORY_TYPE ?? 1, 0o700);
        }

        this.payloadCacheDir = cacheDir.path;
    }

    /**
     * Get fresh metadata for the current effective file path. An entry cached
     * from another path is discarded, unless `keepOtherSource` is set.
     */
    async getMetadata(
        ref: DocumentRef,
        filePath: string,
        options?: SourceLookupOptions,
    ): Promise<DocumentCacheMetadata | null> {
        try {
            let record = await this.db.getDocumentCacheMetadataByKey(ref.libraryId, ref.zoteroKey);
            if (!record) return null;
            if (options?.keepOtherSource && record.filePath !== filePath) return null;

            if (await this.isMetadataStale(record, filePath)) {
                const retained = await this.retainProtectedSource(ref, record, filePath);
                if (retained === 'unservable') {
                    logger('Prepared OCR cache requires re-preparation for this extraction version; retained on disk.', 1);
                    return null;
                }
                if (!retained) {
                    const deletedPayloads = await this.db.deleteDocumentCacheMetadataIfUnchanged(record);
                    if (deletedPayloads) {
                        await this.removePayloadFiles(deletedPayloads);
                    }
                    return null;
                }
                record = retained;
            }

            await this.db.touchDocumentCacheMetadata(record.id).catch(() => undefined);
            return record;
        } catch (error) {
            logger(`DocumentCache.getMetadata error: ${error}`, 1);
            return null;
        }
    }

    /**
     * Whether a document's cached text was prepared by OCR: its PDF is a scan
     * with no text layer of its own, so nothing in it can be highlighted.
     * False for a document that is not cached.
     */
    async hasOcrText(ref: DocumentRef): Promise<boolean> {
        try {
            const record = await this.db.getDocumentCacheMetadataByKey(ref.libraryId, ref.zoteroKey);
            if (!record || record.contentKind !== 'pdf') return false;
            return (await this.db.getDocumentCachePayloadsForMetadata(record.id)).some(p => p.extractionSource === 'ocr');
        } catch (error) {
            logger(`DocumentCache.hasOcrText error: ${error}`, 1);
            return false;
        }
    }

    /**
     * Describe a retained OCR preparation of the current source that can no
     * longer be served because a metadata, payload or extraction version moved
     * on. Its bytes stay on disk until a compatible OCR preparation replaces
     * them, and the retained record is evidence that this exact source is a
     * scan. Returns `null` for compatible, native, or replaced sources.
     */
    async getProtectedRepreparation(
        ref: DocumentRef,
        filePath: string,
    ): Promise<ProtectedRepreparation | null> {
        try {
            const record = await this.db.getDocumentCacheMetadataByKey(ref.libraryId, ref.zoteroKey);
            if (!record || record.contentKind !== 'pdf' || record.filePath !== filePath) return null;
            const payloads = (await this.db.getDocumentCachePayloadsForMetadata(record.id))
                .filter(p => p.extractionSource === 'ocr');
            if (payloads.length === 0) return null;
            // Mirrors the incompatible count reported by getStats().
            const schemaVersion = expectedExtractionSchemaVersion('pdf');
            const compatible = record.metadataFormatVersion === DOCUMENT_METADATA_FORMAT_VERSION
                && record.extractionSchemaVersion === schemaVersion
                && payloads.every(p => p.cacheFormatVersion === DOCUMENT_PAYLOAD_FORMAT_VERSION
                    && p.extractionSchemaVersion === schemaVersion);
            if (compatible) return null;
            const source = await this.getSourceIdentity(filePath, record.sourceSizeBytes);
            if (!this.sourceIdentityMatches(source, {
                filePath: record.filePath, fileSignature: record.fileSignature, sourceSizeBytes: record.sourceSizeBytes,
            })) return null;
            return { pageCount: record.pageCount, sourceSizeBytes: record.sourceSizeBytes };
        } catch (error) {
            logger(`DocumentCache.getProtectedRepreparation error: ${error}`, 1);
            return null;
        }
    }

    /** Get a cached extraction result for the current source identity. */
    async getResult(
        ref: { libraryId: number; zoteroKey: string },
        mode: ExtractionMode,
        filePath: string,
        options?: { maxSourceSizeBytes?: number },
    ): Promise<BeaverExtractResult | null> {
        try {
            const payloadKind = DocumentCache.payloadKindForMode(mode);
            const metadata = await this.getMetadata(ref, filePath);
            if (!metadata) return null;
            if (options?.maxSourceSizeBytes != null && metadata.sourceSizeBytes > options.maxSourceSizeBytes) {
                return null;
            }
            if (metadata.contentKind !== 'pdf') {
                if (metadata.contentKind === 'text' || metadata.contentKind === 'snapshot') {
                    const deletedPayloads = await this.db.deleteDocumentCacheMetadataIfUnchanged(metadata);
                    if (deletedPayloads) {
                        await this.removePayloadFiles(deletedPayloads);
                    }
                }
                return null;
            }

            const payload = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, payloadKind);
            if (!payload) return null;

            if (!this.isPayloadRowFresh(payload, metadata, payloadKind)) {
                await this.deletePayload(payload);
                return null;
            }

            const exists = await IOUtils.exists(payload.payloadPath);
            if (!exists) {
                await this.deletePayload(payload, false);
                return null;
            }

            const bytes = await IOUtils.read(payload.payloadPath);
            if (payload.payloadSha256) {
                const sha256 = await sha256Hex(bytes);
                if (sha256 !== payload.payloadSha256) {
                    await this.deletePayload(payload);
                    return null;
                }
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(gunzipToString(bytes));
            } catch {
                await this.deletePayload(payload);
                return null;
            }

            let result: BeaverExtractResult;
            try {
                result = metadata.contentKind === 'pdf' && mode === 'structured'
                    ? validateStructuredExtractResult(parsed)
                    : validateMarkdownExtractResult(parsed);
            } catch {
                await this.deletePayload(payload);
                return null;
            }

            if (result.mode !== mode) {
                await this.deletePayload(payload);
                return null;
            }
            if (
                metadata.contentKind === 'pdf'
                && metadata.pageCount != null
                && result.document.pageCount !== metadata.pageCount
            ) {
                await this.deletePayload(payload);
                return null;
            }

            await this.db.touchDocumentCachePayload(payload.id).catch(() => undefined);
            if (metadata.derivedPageLabels === undefined) {
                this.backfillDerivedPageLabels(metadata, derivedPageLabelsForCache(result));
            }
            return result;
        } catch (error) {
            logger(`DocumentCache.getResult error: ${error}`, 1);
            return null;
        }
    }

    /** Get a cached extraction result as UTF-8 JSON bytes without parsing it. */
    async getSerializedResult(
        ref: { libraryId: number; zoteroKey: string },
        mode: ExtractionMode,
        filePath: string,
        options?: { maxSourceSizeBytes?: number },
    ): Promise<SerializedDocumentCacheResult | null> {
        try {
            const payloadKind = DocumentCache.payloadKindForMode(mode);
            const metadata = await this.getMetadata(ref, filePath);
            if (!metadata) return null;
            if (options?.maxSourceSizeBytes != null && metadata.sourceSizeBytes > options.maxSourceSizeBytes) {
                return null;
            }
            if (metadata.contentKind !== 'pdf' || !metadata.documentMetadata || metadata.documentMetadata.content_kind !== 'pdf') {
                return null;
            }

            const payload = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, payloadKind);
            if (!payload) return null;

            if (!this.isPayloadRowFresh(payload, metadata, payloadKind)) {
                await this.deletePayload(payload);
                return null;
            }

            const exists = await IOUtils.exists(payload.payloadPath);
            if (!exists) {
                await this.deletePayload(payload, false);
                return null;
            }

            const compressedBytes = await IOUtils.read(payload.payloadPath);
            if (payload.payloadSha256) {
                const sha256 = await sha256Hex(compressedBytes);
                if (sha256 !== payload.payloadSha256) {
                    await this.deletePayload(payload);
                    return null;
                }
            }

            const jsonBytes = gunzipToBytes(compressedBytes);
            if (!this.isLikelySerializedPdfResult(jsonBytes, mode, metadata.documentMetadata.pageCount)) {
                await this.deletePayload(payload);
                return null;
            }

            await this.db.touchDocumentCachePayload(payload.id).catch(() => undefined);
            let derivedPageLabels = metadata.documentMetadata.derivedPageLabels;
            if (
                derivedPageLabels === undefined
                && mode === 'structured'
                && pdfExtractionPreset(metadata.extractionSchemaVersion)?.derivedPageLabels
            ) {
                // A prefix that does not tell leaves the record unknown, so a
                // later read scans again; documents whose label maps exceed
                // the prefix are rare enough to accept that.
                derivedPageLabels = derivedPageLabelsFromSerializedResult(jsonBytes);
                this.backfillDerivedPageLabels(metadata, derivedPageLabels);
            }
            return {
                schemaVersion: metadata.extractionSchemaVersion,
                mode,
                document: { pageCount: metadata.documentMetadata.pageCount ?? 0 },
                byteLength: jsonBytes.byteLength,
                jsonBytes,
                metadata: {
                    pageCount: metadata.documentMetadata.pageCount,
                    pageLabels: metadata.documentMetadata.pageLabels,
                    derivedPageLabels,
                    pages: metadata.documentMetadata.pages,
                },
            };
        } catch (error) {
            logger(`DocumentCache.getSerializedResult error: ${error}`, 1);
            return null;
        }
    }

    /**
     * Read a cached DOM-document (EPUB / snapshot) structured payload for the
     * current source identity.
     */
    private async getDomDocumentResult<T extends { sectionCount: number }>(
        ref: DocumentRef,
        filePath: string,
        kind: 'epub' | 'snapshot',
        validate: (parsed: unknown) => T,
        options?: DomResultLookupOptions,
    ): Promise<T | null> {
        try {
            const payloadKind: PayloadKind = 'structured';
            const metadata = await this.getMetadata(ref, filePath, options);
            if (!metadata) return null;
            if (options?.maxSourceSizeBytes != null && metadata.sourceSizeBytes > options.maxSourceSizeBytes) {
                return null;
            }
            if (metadata.contentKind !== kind) {
                // Drop a stale row left by a different DOM/text extraction for the
                // same item (e.g. its content kind changed). PDF rows are left
                // alone. They live in a separate payload kind.
                if (
                    metadata.contentKind === 'text'
                    || metadata.contentKind === 'epub'
                    || metadata.contentKind === 'snapshot'
                ) {
                    const deletedPayloads = await this.db.deleteDocumentCacheMetadataIfUnchanged(metadata);
                    if (deletedPayloads) {
                        await this.removePayloadFiles(deletedPayloads);
                    }
                }
                return null;
            }

            const payload = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, payloadKind);
            if (!payload) return null;
            // A concurrent read may have replaced the entry since its metadata was read.
            if (options?.keepOtherSource && payload.sourceFilePath !== filePath) return null;

            if (!this.isPayloadRowFresh(payload, metadata, payloadKind)) {
                await this.deletePayload(payload);
                return null;
            }

            const exists = await IOUtils.exists(payload.payloadPath);
            if (!exists) {
                await this.deletePayload(payload, false);
                return null;
            }

            const bytes = await IOUtils.read(payload.payloadPath);
            if (payload.payloadSha256) {
                const sha256 = await sha256Hex(bytes);
                if (sha256 !== payload.payloadSha256) {
                    await this.deletePayload(payload);
                    return null;
                }
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(gunzipToString(bytes));
            } catch {
                await this.deletePayload(payload);
                return null;
            }

            let result: T;
            try {
                result = validate(parsed);
            } catch {
                await this.deletePayload(payload);
                return null;
            }

            // Reject a payload whose section count drifted from the durable
            // metadata row. EPUB rows always carry a section count; snapshot
            // rows written before sections existed leave it unknown (skip).
            const docMeta = metadata.documentMetadata;
            const expectedSectionCount = docMeta?.content_kind === 'epub'
                ? docMeta.sectionCount
                : docMeta?.content_kind === 'snapshot' && docMeta.sections != null
                    ? docMeta.sections.length
                    : undefined;
            if (expectedSectionCount != null && expectedSectionCount !== result.sectionCount) {
                await this.deletePayload(payload);
                return null;
            }

            await this.db.touchDocumentCachePayload(payload.id).catch(() => undefined);
            return result;
        } catch (error) {
            logger(`DocumentCache.getDomDocumentResult(${kind}) error: ${error}`, 1);
            return null;
        }
    }

    /** Get a cached EPUB extraction result for the current source identity. */
    getEpubResult(
        ref: DocumentRef,
        filePath: string,
        options?: DomResultLookupOptions,
    ): Promise<EpubDocument | null> {
        return this.getDomDocumentResult(ref, filePath, 'epub', validateEpubDocument, options);
    }

    /** Get a cached snapshot extraction result for the current source identity. */
    getSnapshotResult(
        ref: DocumentRef,
        filePath: string,
        options?: DomResultLookupOptions,
    ): Promise<SnapshotDocument | null> {
        return this.getDomDocumentResult(ref, filePath, 'snapshot', validateSnapshotDocument, options);
    }

    /** Snapshot the current source identity used for cache freshness checks. */
    async getSourceIdentitySnapshot(
        filePath: string,
        sourceSizeBytes = 0,
    ): Promise<DocumentCacheSourceIdentity> {
        return this.getSourceIdentity(filePath, sourceSizeBytes);
    }

    /**
     * Return a cached full-document result or run one shared cold extraction.
     *
     * Concurrent callers for the same attachment, mode, and source identity
     * await the same creation promise, avoiding duplicate full-document
     * extraction while still validating the cache again after acquiring the
     * in-flight slot.
     */
    async getOrCreateResult<T extends CacheablePayload = BeaverExtractResult>(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        contentKind?: ExtractContentKind;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        maxSourceSizeBytes?: number;
        /** Separates callers that use independent extraction resources. */
        lockScope?: string;
        sharedTimeoutMs?: number;
        abortSignal?: AbortSignal;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
        readCached?: (ref: DocumentRef) => Promise<T | null>;
        create: (signal: AbortSignal) => Promise<T>;
        metadata: (result: T) => CacheMetadataInput;
        /** Called when this caller joins another caller's in-flight extraction. */
        onJoin?: () => void;
    } & SharedResultWriteOptions): Promise<T | null> {
        if (this.clearing) return null;
        const generation = this.extractionGeneration(input.item);
        const ref = {
            libraryId: input.item.libraryID,
            zoteroKey: input.item.key,
        };
        const readCached = input.readCached
            ?? ((cacheRef: DocumentRef) => this.getResult(cacheRef, input.mode, input.filePath, {
                maxSourceSizeBytes: input.maxSourceSizeBytes,
            }) as Promise<T | null>);
        const source = input.expectedSourceIdentity
            ?? await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
        if (input.maxSourceSizeBytes != null && source.sourceSizeBytes > input.maxSourceSizeBytes) {
            return null;
        }
        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        const payloadKind = DocumentCache.payloadKindForMode(input.mode);
        const contentKind = input.contentKind ?? 'pdf';
        const suffix = contentKind === 'pdf' ? '' : `/${contentKind}`;
        const lockKey = this.extractionLockKey(ref, payloadKind, source, suffix, input.lockScope, generation);
        const existing = this.extractionLocks.get(lockKey) as ExtractionLockEntry<T> | undefined;
        if (existing) {
            input.onJoin?.();
            return this.waitForSharedExtraction(existing, input.abortSignal, input.sharedTimeoutMs);
        }

        const cached = await readCached(ref);
        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        if (cached) return cached;

        const refreshedExisting = this.extractionLocks.get(lockKey) as ExtractionLockEntry<T> | undefined;
        if (refreshedExisting) {
            input.onJoin?.();
            return this.waitForSharedExtraction(refreshedExisting, input.abortSignal, input.sharedTimeoutMs);
        }

        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        const controller = createAbortController();
        const entry: ExtractionLockEntry<T> = {
            controller,
            waiters: new Map(),
            settled: false,
            promise: Promise.resolve(null),
            sharedTimer: null,
            createdAt: Date.now(),
        };
        entry.promise = (async () => {
            const refreshed = await readCached(ref);
            if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
            if (refreshed) return refreshed;

            let result: T;
            try {
                result = await input.create(controller.signal);
            } finally {
                this.clearSharedExtractionTimer(entry);
            }
            if (controller.signal.aborted || generation !== this.extractionGeneration(input.item)) return null;
            return this.storeSharedResult(entry, result, () => this.putResult({
                item: input.item,
                filePath: input.filePath,
                mode: input.mode,
                sourceSizeBytes: input.sourceSizeBytes,
                contentType: input.contentType,
                result,
                metadata: input.metadata(result),
                expectedSourceIdentity: source,
            }), input);
        })()
            .catch((error) => {
                logger(`DocumentCache.getOrCreateResult error: ${error}`, 1);
                throw error;
            })
            .finally(() => {
                entry.settled = true;
                this.clearSharedExtractionTimer(entry);
                this.releaseExtractionLock(lockKey, entry);
            });

        this.extractionLocks.set(lockKey, entry);
        return this.waitForSharedExtraction(entry, input.abortSignal, input.sharedTimeoutMs);
    }

    /** Return a cached serialized result or run one shared serialized extraction. */
    async getOrCreateSerializedResult(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        maxSourceSizeBytes?: number;
        /** Separates callers that use independent extraction resources. */
        lockScope?: string;
        sharedTimeoutMs?: number;
        abortSignal?: AbortSignal;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
        create: (signal: AbortSignal) => Promise<SerializedBeaverExtractResult>;
        /** Called when this caller joins another caller's in-flight extraction. */
        onJoin?: () => void;
    } & SharedResultWriteOptions): Promise<SerializedDocumentCacheResult | null> {
        if (this.clearing) return null;
        const generation = this.extractionGeneration(input.item);
        const ref = {
            libraryId: input.item.libraryID,
            zoteroKey: input.item.key,
        };
        const readCached = (cacheRef: DocumentRef) => this.getSerializedResult(
            cacheRef,
            input.mode,
            input.filePath,
            { maxSourceSizeBytes: input.maxSourceSizeBytes },
        );
        const source = input.expectedSourceIdentity
            ?? await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
        if (input.maxSourceSizeBytes != null && source.sourceSizeBytes > input.maxSourceSizeBytes) {
            return null;
        }
        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        const payloadKind = DocumentCache.payloadKindForMode(input.mode);
        const lockKey = this.extractionLockKey(ref, payloadKind, source, '/serialized', input.lockScope, generation);
        const existing = this.extractionLocks.get(lockKey) as ExtractionLockEntry<SerializedDocumentCacheResult> | undefined;
        if (existing) {
            input.onJoin?.();
            return this.waitForSharedExtraction(existing, input.abortSignal, input.sharedTimeoutMs);
        }

        const cached = await readCached(ref);
        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        if (cached) return cached;

        const refreshedExisting = this.extractionLocks.get(lockKey) as ExtractionLockEntry<SerializedDocumentCacheResult> | undefined;
        if (refreshedExisting) {
            input.onJoin?.();
            return this.waitForSharedExtraction(refreshedExisting, input.abortSignal, input.sharedTimeoutMs);
        }

        if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
        const controller = createAbortController();
        const entry: ExtractionLockEntry<SerializedDocumentCacheResult> = {
            controller,
            waiters: new Map(),
            settled: false,
            promise: Promise.resolve(null),
            sharedTimer: null,
            createdAt: Date.now(),
        };
        entry.promise = (async () => {
            const refreshed = await readCached(ref);
            if (generation !== this.extractionGeneration(input.item) || this.clearing) return null;
            if (refreshed) return refreshed;

            let created: SerializedBeaverExtractResult;
            try {
                created = await input.create(controller.signal);
            } finally {
                this.clearSharedExtractionTimer(entry);
            }
            if (controller.signal.aborted || generation !== this.extractionGeneration(input.item)) return null;
            const stored: SerializedDocumentCacheResult = {
                schemaVersion: created.schemaVersion,
                mode: created.mode,
                document: { pageCount: created.pageCount },
                byteLength: created.byteLength,
                jsonBytes: created.jsonBytes,
                metadata: {
                    pageCount: created.cacheMetadata.pageCount,
                    pageLabels: created.cacheMetadata.pageLabels,
                    derivedPageLabels: created.cacheMetadata.derivedPageLabels,
                    pages: created.cacheMetadata.pages,
                },
            };
            return this.storeSharedResult(entry, stored, () => this.putSerializedResult({
                item: input.item,
                filePath: input.filePath,
                mode: input.mode,
                sourceSizeBytes: input.sourceSizeBytes,
                contentType: input.contentType,
                result: stored,
                metadata: stored.metadata,
                expectedSourceIdentity: source,
            }), input);
        })()
            .catch((error) => {
                logger(`DocumentCache.getOrCreateSerializedResult error: ${error}`, 1);
                throw error;
            })
            .finally(() => {
                entry.settled = true;
                this.clearSharedExtractionTimer(entry);
                this.releaseExtractionLock(lockKey, entry);
            });

        this.extractionLocks.set(lockKey, entry);
        return this.waitForSharedExtraction(entry, input.abortSignal, input.sharedTimeoutMs);
    }

    /**
     * The result of a finished shared extraction whose deferred cache write
     * (`writeAfterResolve`) is still running, or null. Lets a caller that
     * missed the cache take the result before doing the work that precedes
     * `getOrCreateResult` / `getOrCreateSerializedResult`. `source` is the
     * identity the extraction was keyed by (`getSourceIdentitySnapshot`).
     */
    getUnwrittenResult<T extends CacheablePayload>(input: {
        item: DocumentCacheItemRef;
        mode: ExtractionMode;
        source: DocumentCacheSourceIdentity;
        serialized: boolean;
        lockScope?: string;
    }): T | null {
        if (this.clearing) return null;
        const lockKey = this.extractionLockKey(
            { libraryId: input.item.libraryID, zoteroKey: input.item.key },
            DocumentCache.payloadKindForMode(input.mode),
            input.source,
            input.serialized ? '/serialized' : '',
            input.lockScope,
            this.extractionGeneration(input.item),
        );
        return (this.extractionLocks.get(lockKey)?.unwritten as T | undefined) ?? null;
    }

    /** Key of a shared extraction: attachment, payload, source identity, result form, scope, generation. */
    private extractionLockKey(
        ref: DocumentRef,
        payloadKind: PayloadKind,
        source: DocumentCacheSourceIdentity,
        variant: string,
        lockScope: string | undefined,
        generation: string,
    ): string {
        return `${ref.libraryId}/${ref.zoteroKey}/${payloadKind}/${this.sourceIdentityKey(source)}${variant}`
            + `/scope:${lockScope ?? 'default'}/generation:${generation}`;
    }

    /**
     * Write a shared extraction's result to the cache and return it: after the
     * write, or at once with `writeAfterResolve` (the lock entry then holds the
     * result until the write settles; see `releaseExtractionLock`).
     */
    private async storeSharedResult<T extends CacheablePayload>(
        entry: ExtractionLockEntry<T>,
        result: T,
        write: () => Promise<void>,
        options: SharedResultWriteOptions,
    ): Promise<T> {
        const startedAt = Date.now();
        const written = write().finally(() => options.onCacheWrite?.(Date.now() - startedAt));
        if (!options.writeAfterResolve) {
            await written;
            return result;
        }
        entry.unwritten = result;
        entry.pendingWrite = written.catch((error) => {
            logger(`DocumentCache: cache write after responding failed: ${error}`, 1);
        });
        return result;
    }

    /** Unregister a settled shared extraction, after its deferred cache write if one runs. */
    private releaseExtractionLock<T extends CacheablePayload>(lockKey: string, entry: ExtractionLockEntry<T>): void {
        const release = () => {
            entry.unwritten = undefined;
            if (this.extractionLocks.get(lockKey) === entry) {
                this.extractionLocks.delete(lockKey);
            }
        };
        if (entry.pendingWrite) void entry.pendingWrite.then(release);
        else release();
    }

    /**
     * Run one shared extraction that is never read from or written to the
     * cache, for results in a non-current schema version.
     *
     * Concurrent callers with the same `key` join the same extraction and get
     * the same waiter deadlines and last-waiter abort as cached extractions.
     * Callers must put everything that distinguishes results (attachment,
     * source file, mode, schema version, result form, worker slot) in `key`.
     */
    async getOrCreateUncachedResult<T extends CacheablePayload>(input: {
        key: string;
        sharedTimeoutMs?: number;
        abortSignal?: AbortSignal;
        create: (signal: AbortSignal) => Promise<T>;
        /** Called when this caller joins another caller's in-flight extraction. */
        onJoin?: () => void;
    }): Promise<T | null> {
        const existing = this.uncachedExtractions.get(input.key) as ExtractionLockEntry<T> | undefined;
        if (existing) {
            input.onJoin?.();
            return this.waitForSharedExtraction(existing, input.abortSignal, input.sharedTimeoutMs);
        }
        const controller = createAbortController();
        const entry: ExtractionLockEntry<T> = {
            controller,
            waiters: new Map(),
            settled: false,
            promise: Promise.resolve(null),
            sharedTimer: null,
            createdAt: Date.now(),
        };
        entry.promise = (async () => {
            try {
                const result = await input.create(controller.signal);
                return controller.signal.aborted ? null : result;
            } finally {
                this.clearSharedExtractionTimer(entry);
            }
        })()
            .catch((error) => {
                logger(`DocumentCache.getOrCreateUncachedResult error: ${error}`, 1);
                throw error;
            })
            .finally(() => {
                entry.settled = true;
                this.clearSharedExtractionTimer(entry);
                if (this.uncachedExtractions.get(input.key) === entry) {
                    this.uncachedExtractions.delete(input.key);
                }
            });

        this.uncachedExtractions.set(input.key, entry);
        return this.waitForSharedExtraction(entry, input.abortSignal, input.sharedTimeoutMs);
    }

    private clearSharedExtractionTimer<T extends CacheablePayload>(entry: ExtractionLockEntry<T>): void {
        if (entry.sharedTimer) {
            clearTimeout(entry.sharedTimer);
            entry.sharedTimer = null;
        }
    }

    /** Recompute the shared deadline from all callers that are still waiting. */
    private updateSharedExtractionTimer<T extends CacheablePayload>(entry: ExtractionLockEntry<T>): void {
        this.clearSharedExtractionTimer(entry);
        if (entry.settled || entry.controller.signal.aborted || entry.waiters.size === 0) return;

        let deadline = 0;
        for (const waiterDeadline of entry.waiters.values()) {
            // An uncapped active caller keeps the shared extraction uncapped.
            if (waiterDeadline === null) return;
            deadline = Math.max(deadline, waiterDeadline);
        }
        entry.sharedTimer = setTimeout(
            () => entry.controller.abort(),
            Math.max(0, deadline - Date.now()),
        );
    }

    private waitForSharedExtraction<T extends CacheablePayload>(
        entry: ExtractionLockEntry<T>,
        abortSignal?: AbortSignal,
        sharedTimeoutMs?: number,
    ): Promise<T | null> {
        const waiter = Symbol('document-cache-waiter');
        // The worker op's busy-lease age is measured from the leader's dispatch,
        // so a waiter's deadline is anchored to the lock's creation, not this
        // caller's join time. A late joiner anchored to its own join time would
        // extend the shared deadline past the worker's busy lease, letting the
        // lease watchdog reap work that is still within budget. Joining never
        // shortens the armed deadline either, since the timer takes the max over
        // all attached waiters.
        const deadline = sharedTimeoutMs != null && sharedTimeoutMs > 0
            ? entry.createdAt + sharedTimeoutMs
            : null;
        entry.waiters.set(waiter, deadline);
        this.updateSharedExtractionTimer(entry);

        let onAbort: (() => void) | null = null;
        const cleanupWaiter = () => {
            if (onAbort) {
                abortSignal?.removeEventListener('abort', onAbort);
            }
            entry.waiters.delete(waiter);
            if (!entry.settled && entry.waiters.size === 0) {
                this.clearSharedExtractionTimer(entry);
                entry.controller.abort();
            } else {
                this.updateSharedExtractionTimer(entry);
            }
        };

        if (!abortSignal) {
            return entry.promise.finally(() => {
                if (entry.waiters.has(waiter)) {
                    cleanupWaiter();
                }
            });
        }

        const abortPromise = new Promise<never>((_, reject) => {
            onAbort = () => {
                cleanupWaiter();
                reject(new Error('Operation aborted'));
            };
            if (abortSignal.aborted) {
                onAbort();
            } else {
                abortSignal.addEventListener('abort', onAbort, { once: true });
            }
        });

        return Promise.race([entry.promise, abortPromise]).finally(() => {
            if (entry.waiters.has(waiter)) {
                cleanupWaiter();
            }
        });
    }

    /** Store fresh source-level metadata without writing a payload. */
    async putMetadata(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        sourceSizeBytes: number;
        contentType: string;
        metadata: CacheMetadataInput;
    }): Promise<void> {
        return this.trackCacheWrite(async () => {
            if (Zotero.__beaverShuttingDown) return;
            try {
                const source = await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
                if (Zotero.__beaverShuttingDown) return;
                const existing = await this.db.getDocumentCacheMetadataByKey(input.item.libraryID, input.item.key);
                if (existing && this.sourceIdentityMatches(source, { filePath: existing.filePath, fileSignature: existing.fileSignature, sourceSizeBytes: existing.sourceSizeBytes })
                    && (await this.db.getDocumentCachePayloadsForMetadata(existing.id)).some(p => p.extractionSource === 'ocr')) return;
                const record = this.buildMetadataInput(
                    input.item,
                    source,
                    input.contentType,
                    this.withStoredDerivedPageLabels(input.metadata, existing, source),
                );
                const { deletedPayloads } = await this.db.upsertDocumentCacheMetadata(record);
                await this.removePayloadFiles(deletedPayloads);
            } catch (error) {
                logger(`DocumentCache.putMetadata error: ${error}`, 1);
            }
        }, false, input.item);
    }

    /** Store fresh source-level metadata and a compressed full-document payload. */
    async putResult<T extends CacheablePayload = BeaverExtractResult>(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        result: T;
        metadata: CacheMetadataInput;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
    }): Promise<void> {
        return this.trackCacheWrite(async () => {
            if (Zotero.__beaverShuttingDown) return;
            const payloadKind = DocumentCache.payloadKindForMode(input.mode);
            const lockKey = `${input.item.libraryID}/${input.item.key}/${payloadKind}`;
            const previous = this.writeLocks.get(lockKey) ?? Promise.resolve();
            const next = previous
                .catch(() => undefined)
                .then(() => this.putResultUnlocked(input))
                .catch((error) => {
                    logger(`DocumentCache.putResult error: ${error}`, 1);
                    if (input.metadata.extractionSource === 'ocr') throw error;
                })
                .finally(() => {
                    if (this.writeLocks.get(lockKey) === next) {
                        this.writeLocks.delete(lockKey);
                    }
                });
            this.writeLocks.set(lockKey, next);
            await next;
        }, input.metadata.extractionSource === "ocr", input.item);
    }

    /** Store fresh source-level metadata and a pre-serialized compressed payload. */
    async putSerializedResult(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        result: SerializedDocumentCacheResult | SerializedBeaverExtractResult;
        metadata: CacheMetadataInput;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
    }): Promise<void> {
        return this.trackCacheWrite(async () => {
            if (Zotero.__beaverShuttingDown) return;
            const payloadKind = DocumentCache.payloadKindForMode(input.mode);
            const lockKey = `${input.item.libraryID}/${input.item.key}/${payloadKind}`;
            const previous = this.writeLocks.get(lockKey) ?? Promise.resolve();
            const next = previous
                .catch(() => undefined)
                .then(() => this.putSerializedResultUnlocked(input))
                .catch((error) => {
                    logger(`DocumentCache.putSerializedResult error: ${error}`, 1);
                    if (input.metadata.extractionSource === 'ocr') throw error;
                })
                .finally(() => {
                    if (this.writeLocks.get(lockKey) === next) {
                        this.writeLocks.delete(lockKey);
                    }
                });
            this.writeLocks.set(lockKey, next);
            await next;
        }, input.metadata.extractionSource === "ocr", input.item);
    }

    /** Store authoritative error metadata and delete any payloads for the attachment. */
    async putErrorMetadata(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        sourceSizeBytes: number;
        contentType: string;
        errorCode: DocumentCacheErrorCode;
        pageCount: number | null;
        pageLabels: PageLabels | Record<number, string> | null;
        pages: (PageGeometry | null)[] | null;
    }): Promise<void> {
        return this.trackCacheWrite(async () => {
            if (Zotero.__beaverShuttingDown) return;
            try {
                const metadata: CacheMetadataInput = {
                    pageCount: input.pageCount,
                    pageLabels: input.pageLabels,
                    pages: input.pages,
                    errorCode: input.errorCode,
                };
                const source = await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
                if (Zotero.__beaverShuttingDown) return;
                const existing = await this.db.getDocumentCacheMetadataByKey(input.item.libraryID, input.item.key);
                if (existing && this.sourceIdentityMatches(source, { filePath: existing.filePath, fileSignature: existing.fileSignature, sourceSizeBytes: existing.sourceSizeBytes })
                    && (await this.db.getDocumentCachePayloadsForMetadata(existing.id)).some(p => p.extractionSource === 'ocr')) return;
                const record = this.buildMetadataInput(input.item, source, input.contentType, metadata);
                const { metadata: stored, deletedPayloads } = await this.db.upsertDocumentCacheMetadata(record);
                const payloads = await this.db.deleteDocumentCachePayloadsForMetadata(stored.id);
                await this.removePayloadFiles([...deletedPayloads, ...payloads]);
            } catch (error) {
                logger(`DocumentCache.putErrorMetadata error: ${error}`, 1);
            }
        }, false, input.item);
    }

    /** Whole-cache maintenance and targeted invalidation have independent lifetimes. */
    private extractionGeneration(item: DocumentCacheItemRef): string {
        return `${this.cacheGeneration}/${this.libraryGenerations.get(item.libraryID) ?? 0}`
            + `/${this.attachmentGenerations.get(DocumentCache.itemKey(item.libraryID, item.key)) ?? 0}`;
    }

    /** Invalidate all document-cache state for one attachment. */
    async invalidate(libraryId: number, zoteroKey: string): Promise<void> {
        const key = DocumentCache.itemKey(libraryId, zoteroKey);
        this.attachmentGenerations.set(key, (this.attachmentGenerations.get(key) ?? 0) + 1);
        await this.itemWriteLocks.get(key)?.catch(() => undefined);
        try {
            const payloads = await this.db.deleteDocumentCacheMetadata(libraryId, zoteroKey);
            await this.removePayloadFiles(payloads);
        } catch (error) {
            logger(`DocumentCache.invalidate error: ${error}`, 1);
        }
    }

    /**
     * Keep one attachment's cached content, including a protected OCR
     * preparation, after its file moved or its mtime changed. The caller must
     * have verified that the bytes at `to` equal those cached for `from`.
     *
     * `current`: a structured payload already records `to` (a read after the
     * move rebuilt it). `missing`: there is no structured payload for either
     * location, for example because a read after the move discarded it.
     */
    async relocateSource(
        ref: DocumentRef,
        from: { filePath: string; mtimeMs: number; sizeBytes: number },
        to: { filePath: string; mtimeMs: number },
    ): Promise<'relocated' | 'current' | 'missing'> {
        let outcome: 'relocated' | 'current' | 'missing' = 'missing';
        await this.trackCacheWrite(async () => {
            try {
                if (await this.db.relocateDocumentCacheSource(ref.libraryId, ref.zoteroKey, from, to)) {
                    const payload = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, 'structured');
                    outcome = payload ? 'relocated' : 'missing';
                    return;
                }
                const payload = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, 'structured');
                if (payload?.sourceFilePath === to.filePath && payload.sourceFileSignature.mtime_ms === to.mtimeMs
                    && payload.sourceFileSignature.size_bytes === from.sizeBytes) outcome = 'current';
            } catch (error) {
                logger(`DocumentCache.relocateSource error: ${error}`, 1);
            }
        }, true, { id: 0, libraryID: ref.libraryId, key: ref.zoteroKey });
        return outcome;
    }

    /** Discard a rejected native structured payload only if the inspected row is still current. */
    async discardRejectedStructuredPayload(
        ref: DocumentRef,
        kind: Extract<ExtractContentKind, 'pdf' | 'epub' | 'snapshot'>,
        filePath: string,
        rejectedHash: string,
    ): Promise<'discarded' | 'changed' | 'protected'> {
        const before = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, 'structured');
        if (!before) return 'changed';
        const result = kind === 'pdf'
            ? await this.getResult(ref, 'structured', filePath)
            : kind === 'epub'
                ? await this.getEpubResult(ref, filePath)
                : await this.getSnapshotResult(ref, filePath);
        if (!result || await computeStructuredDocumentHash(kind, result as DocumentExtractResult) !== rejectedHash) return 'changed';
        const after = await this.db.getDocumentCachePayload(ref.libraryId, ref.zoteroKey, 'structured');
        if (!after || after.id !== before.id || after.payloadSha256 !== before.payloadSha256
            || after.payloadPath !== before.payloadPath) return 'changed';
        if (before.extractionSource === 'ocr') return 'protected';
        return await this.deletePayload(before) ? 'discarded' : 'changed';
    }

    /**
     * Invalidate all document-cache state for a library. `retainProtectedOcr`
     * keeps OCR payloads and their metadata, as `clearAll` does: they cannot
     * be rebuilt locally, and a later read revalidates them against the file.
     */
    async invalidateByLibrary(libraryId: number, options: { retainProtectedOcr?: boolean } = {}): Promise<void> {
        this.libraryGenerations.set(libraryId, (this.libraryGenerations.get(libraryId) ?? 0) + 1);
        await Promise.allSettled([...this.itemWriteLocks]
            .filter(([key]) => key.startsWith(`${libraryId}/`))
            .map(([, write]) => write));
        try {
            if (options.retainProtectedOcr) {
                await this.removePayloadFiles(await this.db.deleteUnprotectedDocumentCacheByLibrary(libraryId));
                return;
            }
            const payloads = await this.db.deleteDocumentCacheMetadataByLibrary(libraryId);
            await this.removePayloadFiles(payloads);
            if (this.payloadCacheDir) {
                await IOUtils.remove(this.libraryDir(libraryId), { recursive: true } as any).catch(() => undefined);
            }
        } catch (error) {
            logger(`DocumentCache.invalidateByLibrary error: ${error}`, 1);
        }
    }

    /** Serialize storage maintenance across all windows sharing this cache. */
    runMaintenance(work: () => Promise<void>): Promise<void> {
        const pending = (this.maintenance ?? Promise.resolve())
            .catch(() => undefined)
            .then(work)
            .finally(() => {
                if (this.maintenance === pending) this.maintenance = null;
            });
        this.maintenance = pending;
        return pending;
    }

    /**
     * Clear extracted text while retaining OCR payloads and their metadata.
     */
    clearAll(): Promise<{ metadataRows: number; payloadRows: number }> {
        if (this.clearing) return this.clearing;
        this.cacheGeneration += 1;
        this.clearing = this.clearAllUnlocked().finally(() => { this.clearing = null; });
        return this.clearing;
    }

    private trackCacheWrite(write: () => Promise<void>, protectedWrite = false, item?: DocumentCacheItemRef): Promise<void> {
        if (this.clearing && !protectedWrite) return Promise.resolve();
        const key = item ? DocumentCache.itemKey(item.libraryID, item.key) : '';
        const before = this.itemWriteLocks.get(key) ?? Promise.resolve();
        const clearing = this.clearing;
        const pending = before.catch(() => undefined)
            .then(() => clearing)
            .then(write)
            .finally(() => {
                this.activeWrites.delete(pending);
                if (this.itemWriteLocks.get(key) === pending) this.itemWriteLocks.delete(key);
            });
        this.activeWrites.add(pending);
        this.itemWriteLocks.set(key, pending);
        return pending;
    }

    private async clearAllUnlocked(): Promise<{ metadataRows: number; payloadRows: number }> {
        for (const entry of this.extractionLocks.values()) {
            entry.controller.abort();
            this.clearSharedExtractionTimer(entry);
        }
        this.extractionLocks.clear();
        // Finish writes that already entered the cache before deleting their output.
        await Promise.allSettled([...this.activeWrites]);
        const allPayloads = await this.db.getAllDocumentCachePayloads();
        const protectedIds = new Set(allPayloads.filter(p => p.extractionSource === 'ocr').map(p => p.metadataId));
        let payloadRows = 0;
        for (const payload of allPayloads) {
            if (payload.extractionSource !== 'ocr' && await this.deletePayload(payload)) payloadRows++;
        }
        let metadataRows = 0;
        for (const metadata of await this.db.getAllDocumentCacheMetadata()) {
            if (protectedIds.has(metadata.id)) continue;
            await this.db.deleteDocumentCacheMetadataIfUnchanged(metadata);
            metadataRows++;
        }
        await this.removeOrphanPayloadFiles(new Set(
            (await this.db.getAllDocumentCachePayloads()).map(p => p.payloadPath),
        ), true);
        return { metadataRows, payloadRows };
    }

    /** Remove stale rows and orphan payload files. */
    async runStartupGC(): Promise<void> {
        try {
            let removedMetadata = 0;
            let removedPayloads = 0;
            let removedFiles = 0;
            const metadataRows = await this.db.getAllDocumentCacheMetadata();
            const missingOrTrashed = await this.getMissingOrTrashedKeys(metadataRows);
            for (const metadata of metadataRows) {
                const expectedSchemaVersion = metadata.documentMetadata === null
                    ? null
                    : expectedExtractionSchemaVersion(metadata.contentKind);
                let stale = metadata.metadataFormatVersion !== DOCUMENT_METADATA_FORMAT_VERSION
                    || expectedSchemaVersion === null
                    || metadata.extractionSchemaVersion !== expectedSchemaVersion
                    || missingOrTrashed.has(DocumentCache.itemKey(metadata.libraryId, metadata.zoteroKey));
                if (!stale && !isRemoteFilePath(metadata.filePath)) {
                    stale = !(await IOUtils.exists(metadata.filePath).catch(() => false));
                }
                const protectedPayload = (await this.db.getDocumentCachePayloadsForMetadata(metadata.id)).some(p => p.extractionSource === 'ocr');
                if (protectedPayload && !missingOrTrashed.has(DocumentCache.itemKey(metadata.libraryId, metadata.zoteroKey))) {
                    if (stale) logger('Prepared OCR cache is unavailable or requires re-preparation; retained on disk.', 1);
                    continue;
                }
                if (stale) {
                    const payloads = await this.db.deleteDocumentCacheMetadata(metadata.libraryId, metadata.zoteroKey);
                    await this.removePayloadFiles(payloads);
                    removedMetadata++;
                    removedPayloads += payloads.length;
                }
            }

            const payloads = await this.db.getAllDocumentCachePayloads();
            const referencedPaths = new Set<string>();
            for (const payload of payloads) {
                referencedPaths.add(payload.payloadPath);
                const expectedSchemaVersion = expectedExtractionSchemaVersion(payload.contentKind);
                const invalid = payload.cacheFormatVersion !== DOCUMENT_PAYLOAD_FORMAT_VERSION
                    || expectedSchemaVersion === null
                    || payload.extractionSchemaVersion !== expectedSchemaVersion
                    || !(await IOUtils.exists(payload.payloadPath).catch(() => false));
                if (invalid && payload.extractionSource !== "ocr") {
                    const deleted = await this.db.deleteDocumentCachePayload(payload.libraryId, payload.zoteroKey, payload.payloadKind);
                    if (deleted) {
                        await this.removePayloadFiles([deleted]);
                        removedPayloads++;
                    }
                }
            }

            removedFiles += await this.removeOrphanPayloadFiles(referencedPaths);

            if (removedMetadata || removedPayloads || removedFiles) {
                logger(`DocumentCache GC: removed ${removedMetadata} metadata rows, ${removedPayloads} payload rows, ${removedFiles} files`);
            }
        } catch (error) {
            logger(`DocumentCache.runStartupGC error: ${error}`, 1);
        }

        await this.enforceSizeBudget();
    }

    /** Return compact document-cache counts and directory information. */
    async getStats(): Promise<DocumentCacheStats> {
        const protectedStats = await this.db.getProtectedDocumentCacheStats(this.pdfCompatibilityVersions());
        // Polling uses registered cache state. Reads and startup GC reconcile external
        // file changes; cache writes, eviction, and clearing update these rows directly.
        return {
            cached_document_count: await this.db.getCachedDocumentCount({
                metadata: DOCUMENT_METADATA_FORMAT_VERSION,
                payload: DOCUMENT_PAYLOAD_FORMAT_VERSION,
                pdf: expectedExtractionSchemaVersion('pdf'),
                epub: expectedExtractionSchemaVersion('epub'),
                snapshot: expectedExtractionSchemaVersion('snapshot'),
            }),
            metadata_count: await this.db.getDocumentCacheMetadataCount(),
            payload_count: await this.db.getDocumentCachePayloadCount(),
            payload_cache_dir: this.payloadCacheDir,
            payload_total_bytes: await this.db.getDocumentCachePayloadTotalBytes(),
            protected_ocr_bytes: protectedStats.bytes,
            ocr_repreparation_required_count: protectedStats.incompatible,
            payload_budget_bytes: DocumentCache.budgetBytes(),
        };
    }

    /** Versions a PDF cache entry must carry to be served. */
    pdfCompatibilityVersions(): { metadata: number; payload: number; pdf: string | null } {
        return {
            metadata: DOCUMENT_METADATA_FORMAT_VERSION,
            payload: DOCUMENT_PAYLOAD_FORMAT_VERSION,
            pdf: expectedExtractionSchemaVersion('pdf'),
        };
    }

    /** Attachments in a library whose retained OCR preparation must be prepared again. */
    async getProtectedRepreparationKeys(libraryId: number): Promise<string[]> {
        return this.db.getIncompatibleProtectedDocumentKeys(libraryId, this.pdfCompatibilityVersions());
    }

    /**
     * Evict least-recently-used payloads until the cache fits its size budget.
     *
     * Only payload rows and files are removed; `document_cache_metadata` is
     * kept, so page counts, page labels and the OCR verdict survive and an
     * evicted document is just re-extracted on demand. Concurrent calls share
     * a single pass.
     *
     * Two kinds of payload are skipped: one an extraction or write lock is
     * held on, and one a queued `fulltext_upsert` job is about to read —
     * evicting the latter turns that job into a cache miss that re-extracts
     * the same document. Retention keys come from `background_jobs` rather
     * than from the ledger plus `hasSearchIndexAccess`, because the queue is
     * durable (so it is already populated during startup GC, before the
     * webpack bundle mirrors the entitlement) and is bounded by queue depth
     * rather than by the size of the extracted library.
     */
    async enforceSizeBudget(): Promise<{ evicted: number; bytesFreed: number }> {
        if (this.budgetPass) return this.budgetPass;
        const pass = this.runSizeBudgetPass()
            .catch((error) => {
                logger(`DocumentCache.enforceSizeBudget error: ${error}`, 1);
                return { evicted: 0, bytesFreed: 0 };
            })
            .finally(() => {
                this.budgetPass = null;
                this.lastBudgetPassAt = Date.now();
                this.bytesWrittenSinceBudgetPass = 0;
            });
        this.budgetPass = pass;
        return pass;
    }

    private async runSizeBudgetPass(): Promise<{ evicted: number; bytesFreed: number }> {
        const budget = DocumentCache.budgetBytes();
        if (budget <= 0) return { evicted: 0, bytesFreed: 0 };

        let total = await this.db.getDocumentCachePayloadTotalBytes();
        if (total <= budget) return { evicted: 0, bytesFreed: 0 };

        const target = budget * BUDGET_EVICTION_TARGET_RATIO;
        // Fail closed: a retention set we could not compute would let this pass
        // evict payloads a queued index job still needs. `enforceSizeBudget`
        // turns the throw into a logged no-op, and the next pass retries.
        const retained = await this.db.getPendingFulltextUpsertKeys();

        let evicted = 0;
        let bytesFreed = 0;
        let examined = 0;
        // Rows examined and kept stay at the head of the LRU order, so the
        // running skip count is the offset of the first unexamined row.
        //
        // The walk is deliberately uncapped: it ends only when the target is
        // met or the table is exhausted, so a cache far above its budget is
        // brought all the way down in one pass instead of needing a
        // continuation that nothing would schedule. Each full batch advances
        // `offset + deletions` by the batch size, so it terminates in at most
        // one iteration per batch of rows. Per-row work for a kept row is
        // in-memory only; the surrounding startup GC already reads every
        // payload row and stats every payload file.
        let offset = 0;
        while (total > target) {
            const candidates = await this.db.getDocumentCachePayloadsForEviction(
                BUDGET_EVICTION_BATCH,
                offset,
            );
            if (candidates.length === 0) break;

            let skipped = 0;
            for (const candidate of candidates) {
                if (Zotero.__beaverShuttingDown) break;
                examined++;
                const keep = candidate.extractionSource === "ocr"
                    || this.isLockedInFlight(candidate)
                    || retained.has(DocumentCache.itemKey(candidate.libraryId, candidate.zoteroKey))
                    || !(await this.deletePayload(candidate));
                if (keep) {
                    skipped++;
                    continue;
                }
                evicted++;
                bytesFreed += candidate.payloadSizeBytes;
                total -= candidate.payloadSizeBytes;
                if (total <= target) break;
            }
            if (Zotero.__beaverShuttingDown) break;
            offset += skipped;
            // A short batch means the table is exhausted.
            if (candidates.length < BUDGET_EVICTION_BATCH) break;
        }

        if (evicted) {
            logger(
                `DocumentCache budget: evicted ${evicted} payload(s), freed `
                + `${bytesFreed} bytes (budget ${budget}, remaining ~${total})`,
            );
        }
        if (total > budget) {
            logger(
                `DocumentCache budget: ${total} bytes still exceeds budget ${budget} `
                + `after examining ${examined} payload(s)`,
                2,
            );
        }
        return { evicted, bytesFreed };
    }

    /** Configured payload budget in bytes; 0 when unset or disabled. */
    private static budgetBytes(): number {
        const raw = Number(getPref('documentCacheMaxBytes'));
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }

    /**
     * True while an extraction or a payload write is in flight for the
     * candidate's attachment. Payload files are content-addressed, so a writer
     * that finds its file already present skips writing it — evicting from
     * under that writer would leave a fresh row pointing at a deleted file.
     */
    private isLockedInFlight(payload: DocumentCachePayloadRecord): boolean {
        const prefix = `${payload.libraryId}/${payload.zoteroKey}/`;
        for (const key of this.extractionLocks.keys()) {
            if (key.startsWith(prefix)) return true;
        }
        for (const key of this.writeLocks.keys()) {
            if (key.startsWith(prefix)) return true;
        }
        return false;
    }

    /**
     * Run a size-budget pass after a payload write, at most once a minute or
     * once per 50 MB written. Fire-and-forget: never blocks the write path.
     *
     * A write that lands while a pass is running arms one follow-up pass. The
     * running pass read its totals and candidates before this row existed, so
     * it can neither count nor evict it, and joining it would clear the write
     * counter — leaving the cache over budget with nothing queued to retry.
     */
    private scheduleSizeBudgetPass(bytesWritten: number): void {
        if (DocumentCache.budgetBytes() <= 0) return;
        this.bytesWrittenSinceBudgetPass += bytesWritten;

        const inFlight = this.budgetPass;
        if (inFlight) {
            if (this.budgetPassFollowUp) return;
            this.budgetPassFollowUp = true;
            void inFlight
                .then(() => {
                    this.budgetPassFollowUp = false;
                    return this.enforceSizeBudget();
                })
                .catch(() => { this.budgetPassFollowUp = false; });
            return;
        }

        const due = Date.now() - this.lastBudgetPassAt >= BUDGET_PASS_MIN_INTERVAL_MS
            || this.bytesWrittenSinceBudgetPass >= BUDGET_PASS_BYTES_THRESHOLD;
        if (!due) return;
        void this.enforceSizeBudget().catch(() => undefined);
    }

    private async putResultUnlocked<T extends CacheablePayload>(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        result: T;
        metadata: CacheMetadataInput;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
    }): Promise<void> {
        if (Zotero.__beaverShuttingDown) return;
        const source = await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
        if (input.expectedSourceIdentity && !this.sourceIdentityMatches(source, input.expectedSourceIdentity)) {
            return;
        }
        if (Zotero.__beaverShuttingDown) return;

        const existing = await this.db.getDocumentCacheMetadataByKey(input.item.libraryID, input.item.key);
        if (input.metadata.extractionSource !== 'ocr' && existing
            && this.sourceIdentityMatches(source, { filePath: existing.filePath, fileSignature: existing.fileSignature, sourceSizeBytes: existing.sourceSizeBytes })
            && (await this.db.getDocumentCachePayloadsForMetadata(existing.id)).some(p => p.extractionSource === 'ocr')) return;
        const payloadKind = DocumentCache.payloadKindForMode(input.mode);
        const metadataInput = this.buildMetadataInput(
            input.item,
            source,
            input.contentType,
            this.withStoredDerivedPageLabels(input.metadata, existing, source),
        );
        const result = input.result as { mode?: string; schemaVersion: string };
        if (
            (result.mode !== undefined && result.mode !== input.mode)
            || result.schemaVersion !== metadataInput.extractionSchemaVersion
        ) {
            return;
        }
        const payloadWrite = await this.writePayloadFile(
            input.item.libraryID,
            input.item.key,
            payloadKind,
            input.result,
        );
        const { metadata, deletedPayloads } = await this.db.upsertDocumentCacheMetadata(metadataInput);
        const oldPayload = await this.db.getDocumentCachePayload(input.item.libraryID, input.item.key, payloadKind);
        await this.db.upsertDocumentCachePayload({
            metadataId: metadata.id,
            itemId: input.item.id,
            libraryId: input.item.libraryID,
            zoteroKey: input.item.key,
            payloadKind,
            contentKind: metadataInput.contentKind,
            sourceFilePath: source.filePath,
            sourceFileSignature: source.fileSignature,
            sourceSizeBytes: source.sourceSizeBytes,
            payloadPath: payloadWrite.path,
            payloadSizeBytes: payloadWrite.size,
            payloadSha256: payloadWrite.sha256,
            extractionSchemaVersion: metadataInput.extractionSchemaVersion,
            cacheFormatVersion: DOCUMENT_PAYLOAD_FORMAT_VERSION,
            extractionSource: input.metadata.extractionSource ?? "native",
            sourceMd5: input.metadata.extractionSource === 'ocr' ? input.metadata.sourceMd5 ?? null : null,
        });
        const cleanup = oldPayload && oldPayload.payloadPath !== payloadWrite.path
            ? [...deletedPayloads, oldPayload]
            : deletedPayloads;
        await this.removePayloadFiles(
            cleanup.filter((payload) => payload.payloadPath !== payloadWrite.path),
        );
        this.scheduleSizeBudgetPass(payloadWrite.size);
    }

    private async putSerializedResultUnlocked(input: {
        item: DocumentCacheItemRef;
        filePath: string;
        mode: ExtractionMode;
        sourceSizeBytes: number;
        contentType: string;
        result: SerializedDocumentCacheResult | SerializedBeaverExtractResult;
        metadata: CacheMetadataInput;
        expectedSourceIdentity?: DocumentCacheSourceIdentity | null;
    }): Promise<void> {
        if (Zotero.__beaverShuttingDown) return;
        const source = await this.getSourceIdentity(input.filePath, input.sourceSizeBytes);
        if (input.expectedSourceIdentity && !this.sourceIdentityMatches(source, input.expectedSourceIdentity)) {
            return;
        }
        if (Zotero.__beaverShuttingDown) return;

        const existing = await this.db.getDocumentCacheMetadataByKey(input.item.libraryID, input.item.key);
        if (input.metadata.extractionSource !== 'ocr' && existing
            && this.sourceIdentityMatches(source, { filePath: existing.filePath, fileSignature: existing.fileSignature, sourceSizeBytes: existing.sourceSizeBytes })
            && (await this.db.getDocumentCachePayloadsForMetadata(existing.id)).some(p => p.extractionSource === 'ocr')) return;
        const payloadKind = DocumentCache.payloadKindForMode(input.mode);
        const metadataInput = this.buildMetadataInput(
            input.item,
            source,
            input.contentType,
            this.withStoredDerivedPageLabels(input.metadata, existing, source),
        );
        if (
            input.result.mode !== input.mode
            || input.result.schemaVersion !== metadataInput.extractionSchemaVersion
        ) {
            return;
        }
        const payloadWrite = await this.writePayloadBytesFile(
            input.item.libraryID,
            input.item.key,
            payloadKind,
            input.result.jsonBytes,
        );
        const { metadata, deletedPayloads } = await this.db.upsertDocumentCacheMetadata(metadataInput);
        const oldPayload = await this.db.getDocumentCachePayload(input.item.libraryID, input.item.key, payloadKind);
        await this.db.upsertDocumentCachePayload({
            metadataId: metadata.id,
            itemId: input.item.id,
            libraryId: input.item.libraryID,
            zoteroKey: input.item.key,
            payloadKind,
            contentKind: metadataInput.contentKind,
            sourceFilePath: source.filePath,
            sourceFileSignature: source.fileSignature,
            sourceSizeBytes: source.sourceSizeBytes,
            payloadPath: payloadWrite.path,
            payloadSizeBytes: payloadWrite.size,
            payloadSha256: payloadWrite.sha256,
            extractionSchemaVersion: metadataInput.extractionSchemaVersion,
            cacheFormatVersion: DOCUMENT_PAYLOAD_FORMAT_VERSION,
            extractionSource: input.metadata.extractionSource ?? "native",
            sourceMd5: input.metadata.extractionSource === 'ocr' ? input.metadata.sourceMd5 ?? null : null,
        });
        const cleanup = oldPayload && oldPayload.payloadPath !== payloadWrite.path
            ? [...deletedPayloads, oldPayload]
            : deletedPayloads;
        await this.removePayloadFiles(
            cleanup.filter((payload) => payload.payloadPath !== payloadWrite.path),
        );
        this.scheduleSizeBudgetPass(payloadWrite.size);
    }

    /**
     * Keep a stale entry holding a protected OCR preparation whose file bytes
     * are unchanged: OCR text cannot be rebuilt locally, so a rename, a move or
     * a rewritten mtime must not discard it.
     *
     * Returns the entry, relocated to `filePath` when only the path or mtime
     * changed; `unservable` when a metadata, payload or extraction version
     * moved on, so the entry is retained until it is prepared again; `null`
     * when the entry may be discarded.
     */
    private async retainProtectedSource(
        ref: DocumentRef,
        record: DocumentCacheMetadataRecord,
        filePath: string,
    ): Promise<DocumentCacheMetadataRecord | 'unservable' | null> {
        const payloads = await this.db.getDocumentCachePayloadsForMetadata(record.id);
        if (!payloads.some(p => p.extractionSource === 'ocr')) return null;
        const source = await this.getSourceIdentity(filePath, record.sourceSizeBytes);
        let current: DocumentCacheMetadataRecord | null = record;
        if (!this.sourceIdentityMatches(source, DocumentCache.recordedSource(record))) {
            current = await this.relocateUnchangedSource(ref, record, source);
            if (!current || !this.sourceIdentityMatches(source, DocumentCache.recordedSource(current))) return null;
        }
        return await this.isMetadataStale(current, filePath) ? 'unservable' : current;
    }

    /**
     * Move an entry to `source` when only the file's path or mtime changed and
     * the bytes are verified unchanged. A processing ledger row that has
     * prepared the attachment is authoritative: the bytes must hash to its
     * `fileHash` and its hashed location must be the cached location; the row
     * is then moved with the entry, so a later read or a further change is
     * verified against the new location. Without such a row, the md5 stored
     * with the OCR payloads is the reference. Returns the updated entry, or
     * `null` when the bytes cannot be verified.
     */
    private async relocateUnchangedSource(
        ref: DocumentRef,
        record: DocumentCacheMetadataRecord,
        source: DocumentCacheSourceIdentity,
    ): Promise<DocumentCacheMetadataRecord | null> {
        if (isRemoteFilePath(record.filePath) || isRemoteFilePath(source.filePath)) return null;
        if (source.fileSignature.size_bytes !== record.fileSignature.size_bytes
            || source.sourceSizeBytes !== record.sourceSizeBytes) return null;
        const from = { filePath: record.filePath, mtimeMs: record.fileSignature.mtime_ms, sizeBytes: record.fileSignature.size_bytes };
        const row = await this.db.getAttachmentProcessingState(ref.libraryId, ref.zoteroKey);
        const hashed = row?.extractStatus === 'done' && row.fileHash && row.extractionSource
            ? parseLocalSourceIdentity(row.extractionSource)
            : null;
        const ledger = hashed && row?.fileHash && row.extractionSource
            ? { ...hashed, identity: row.extractionSource, fileHash: row.fileHash }
            : null;
        let expectedHash: string | null;
        if (ledger) {
            if (ledger.location.filePath !== from.filePath
                || ledger.location.mtimeMs !== from.mtimeMs
                || ledger.location.sizeBytes !== from.sizeBytes) return null;
            expectedHash = ledger.fileHash;
        } else {
            expectedHash = await this.storedOcrSourceMd5(record);
        }
        if (!expectedHash) return null;
        const fileHash = await Zotero.Utilities.Internal.md5Async(source.filePath).catch(() => null);
        if (fileHash !== expectedHash) return null;
        // Bytes replaced while they were hashed must not inherit the cached text.
        const after = await getFileSignature(source.filePath);
        if (after.mtime_ms !== source.fileSignature.mtime_ms || after.size_bytes !== source.fileSignature.size_bytes) {
            return null;
        }
        const to = { filePath: source.filePath, mtimeMs: source.fileSignature.mtime_ms };
        const cached = await this.relocateSource(ref, from, to);
        if (ledger && cached !== 'missing') {
            // Same identity format as `observeAttachmentSource`, so the
            // reconciler sees the moved row as current rather than changed.
            await this.db.relocateAttachmentExtractionSource({
                libraryId: ref.libraryId,
                zoteroKey: ref.zoteroKey,
                expectedSource: ledger.identity,
                fileHash: ledger.fileHash,
                source: JSON.stringify([ledger.kind, ledger.schema, to.filePath, to.mtimeMs, from.sizeBytes]),
                fileMtimeMs: to.mtimeMs,
            }).catch((error) => logger(`DocumentCache: ledger relocation failed: ${error}`, 1));
        }
        return this.db.getDocumentCacheMetadataByKey(ref.libraryId, ref.zoteroKey);
    }

    /**
     * The source md5 recorded with an entry's OCR payloads, when every OCR
     * payload carries the same one for the entry's current location.
     */
    private async storedOcrSourceMd5(record: DocumentCacheMetadataRecord): Promise<string | null> {
        const ocr = (await this.db.getDocumentCachePayloadsForMetadata(record.id))
            .filter(p => p.extractionSource === 'ocr');
        const hashes = new Set(ocr.map(p => p.sourceFilePath === record.filePath
            && p.sourceFileSignature.mtime_ms === record.fileSignature.mtime_ms
            && p.sourceFileSignature.size_bytes === record.fileSignature.size_bytes
            ? p.sourceMd5 ?? null
            : null));
        const [hash] = hashes;
        return hashes.size === 1 && hash ? hash : null;
    }

    private static recordedSource(record: DocumentCacheMetadataRecord): DocumentCacheSourceIdentity {
        return { filePath: record.filePath, fileSignature: record.fileSignature, sourceSizeBytes: record.sourceSizeBytes };
    }

    private async isMetadataStale(record: DocumentCacheMetadataRecord, filePath: string): Promise<boolean> {
        if (record.documentMetadata === null) return true;
        if (record.metadataFormatVersion !== DOCUMENT_METADATA_FORMAT_VERSION) return true;
        const expectedSchemaVersion = expectedExtractionSchemaVersion(record.contentKind);
        if (expectedSchemaVersion === null || record.extractionSchemaVersion !== expectedSchemaVersion) return true;
        if (record.filePath !== filePath) return true;
        if (isRemoteFilePath(filePath)) return false;
        const exists = await IOUtils.exists(filePath).catch(() => false);
        if (!exists) return true;
        const signature = await getFileSignature(filePath);
        return signature.mtime_ms !== record.fileSignature.mtime_ms
            || signature.size_bytes !== record.fileSignature.size_bytes;
    }

    private static itemKey(libraryId: number, zoteroKey: string): string {
        return `${libraryId}/${zoteroKey}`;
    }

    private static payloadKindForMode(mode: ExtractionMode): PayloadKind {
        return mode;
    }

    /**
     * Identify cached items that no longer exist or have been moved to the trash.
     */
    private async getMissingOrTrashedKeys(
        rows: DocumentCacheMetadataRecord[],
    ): Promise<Set<string>> {
        const stale = new Set<string>();
        if (rows.length === 0) return stale;

        // Group keys by library so each query targets a single libraryID.
        const keysByLibrary = new Map<number, Set<string>>();
        for (const row of rows) {
            let keys = keysByLibrary.get(row.libraryId);
            if (!keys) {
                keys = new Set<string>();
                keysByLibrary.set(row.libraryId, keys);
            }
            keys.add(row.zoteroKey);
        }

        const CHUNK_SIZE = 500;
        for (const [libraryId, keySet] of keysByLibrary) {
            const keys = [...keySet];
            // Keys that exist and are not trashed (neither the item nor its parent).
            const live = new Set<string>();
            for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
                const chunk = keys.slice(i, i + CHUNK_SIZE);
                const placeholders = chunk.map(() => '?').join(', ');
                const sql = `
                    SELECT i.key,
                           CASE WHEN d.itemID IS NOT NULL THEN 1 ELSE 0 END AS trashed,
                           CASE WHEN dp.itemID IS NOT NULL THEN 1 ELSE 0 END AS parentTrashed
                    FROM items i
                    LEFT JOIN deletedItems d ON d.itemID = i.itemID
                    LEFT JOIN itemAttachments ia ON ia.itemID = i.itemID
                    LEFT JOIN deletedItems dp ON dp.itemID = ia.parentItemID
                    WHERE i.libraryID = ? AND i.key IN (${placeholders})
                `;
                // onRow callback avoids Proxy access issues on the returned rows.
                await Zotero.DB.queryAsync(sql, [libraryId, ...chunk], {
                    onRow: (row: any) => {
                        const key = row.getResultByIndex(0);
                        const trashed = row.getResultByIndex(1);
                        const parentTrashed = row.getResultByIndex(2);
                        if (!trashed && !parentTrashed) {
                            live.add(key);
                        }
                    },
                });
            }
            // Any cached key absent from the live set is missing or trashed.
            for (const key of keys) {
                if (!live.has(key)) {
                    stale.add(DocumentCache.itemKey(libraryId, key));
                }
            }
        }
        return stale;
    }

    private isPayloadRowFresh(
        payload: DocumentCachePayloadRecord,
        metadata: DocumentCacheMetadataRecord,
        payloadKind: PayloadKind,
    ): boolean {
        const expectedSchemaVersion = expectedExtractionSchemaVersion(metadata.contentKind);
        return payload.payloadKind === payloadKind
            && payload.cacheFormatVersion === DOCUMENT_PAYLOAD_FORMAT_VERSION
            && metadata.documentMetadata !== null
            && expectedSchemaVersion !== null
            && payload.extractionSchemaVersion === expectedSchemaVersion
            && payload.contentKind === metadata.contentKind
            && payload.metadataId === metadata.id
            && payload.sourceFilePath === metadata.filePath
            && payload.sourceFileSignature.mtime_ms === metadata.fileSignature.mtime_ms
            && payload.sourceFileSignature.size_bytes === metadata.fileSignature.size_bytes
            && payload.sourceSizeBytes === metadata.sourceSizeBytes;
    }

    private isLikelySerializedPdfResult(
        jsonBytes: Uint8Array,
        mode: ExtractionMode,
        pageCount: number | null,
    ): boolean {
        if (jsonBytes.byteLength < 2) return false;
        if (jsonBytes[0] !== 0x7b || jsonBytes[jsonBytes.byteLength - 1] !== 0x7d) {
            return false;
        }
        const head = new TextDecoder().decode(
            jsonBytes.subarray(0, Math.min(jsonBytes.byteLength, 16 * 1024)),
        );
        if (!head.includes(`"mode":"${mode}"`)) return false;
        const expectedSchema = expectedExtractionSchemaVersion('pdf');
        if (expectedSchema && !head.includes(`"schemaVersion":"${expectedSchema}"`)) {
            return false;
        }
        if (pageCount != null && !new RegExp(`"pageCount":${pageCount}(?=[,}])`).test(head)) {
            return false;
        }
        return true;
    }

    private async getSourceIdentity(filePath: string, sourceSizeBytes: number): Promise<DocumentCacheSourceIdentity> {
        const fileSignature = await getFileSignature(filePath);
        return {
            filePath,
            fileSignature,
            sourceSizeBytes: isRemoteFilePath(filePath) ? sourceSizeBytes : fileSignature.size_bytes,
        };
    }

    private sourceIdentityKey(source: DocumentCacheSourceIdentity): string {
        return [
            source.filePath,
            source.fileSignature.mtime_ms,
            source.fileSignature.size_bytes,
            source.sourceSizeBytes,
        ].join('|');
    }

    private sourceIdentityMatches(
        current: DocumentCacheSourceIdentity,
        expected: DocumentCacheSourceIdentity,
    ): boolean {
        return current.filePath === expected.filePath
            && current.fileSignature.mtime_ms === expected.fileSignature.mtime_ms
            && current.fileSignature.size_bytes === expected.fileSignature.size_bytes
            && current.sourceSizeBytes === expected.sourceSizeBytes;
    }

    private buildMetadataInput(
        item: DocumentCacheItemRef,
        source: DocumentCacheSourceIdentity,
        contentType: string,
        metadata: CacheMetadataInput,
    ): DocumentCacheMetadataInput {
        const contentKind = metadata.contentKind ?? 'pdf';
        const extractionSchemaVersion = expectedExtractionSchemaVersion(contentKind);
        if (extractionSchemaVersion === null) {
            throw new Error(`Document cache does not support ${contentKind} writes yet`);
        }
        const pageLabels = this.normalizePageLabels(metadata.pageLabels);
        const derivedPageLabels = metadata.derivedPageLabels === undefined
            ? undefined
            : this.normalizeDerivedPageLabels(metadata.derivedPageLabels);
        const pages = metadata.pages ?? null;
        return {
            itemId: item.id,
            libraryId: item.libraryID,
            zoteroKey: item.key,
            contentKind,
            filePath: source.filePath,
            fileSignature: source.fileSignature,
            sourceSizeBytes: source.sourceSizeBytes,
            contentType,
            documentMetadata: contentKind === 'epub'
                ? buildEpubCachedMetadata(
                    metadata.epubSections ?? [],
                    metadata.epubExtractedTextChars,
                    metadata.epubPageCount,
                )
                : contentKind === 'snapshot'
                    ? buildSnapshotCachedMetadata(
                        metadata.snapshotSections ?? [],
                        metadata.snapshotTitle,
                        metadata.snapshotPageCount,
                        metadata.snapshotExtractedTextChars,
                    )
                    : buildPdfCachedMetadata(metadata.pageCount, pageLabels, pages, derivedPageLabels),
            errorCode: metadata.errorCode ?? null,
            extractionSchemaVersion,
            metadataFormatVersion: DOCUMENT_METADATA_FORMAT_VERSION,
        };
    }

    /**
     * Metadata for a write that does not know the derived page labels (a
     * metadata-only preflight, a markdown payload) keeps the ones stored for
     * the same source. A changed source drops them with its payloads.
     */
    private withStoredDerivedPageLabels(
        metadata: CacheMetadataInput,
        existing: DocumentCacheMetadata | null,
        source: DocumentCacheSourceIdentity,
    ): CacheMetadataInput {
        if (metadata.derivedPageLabels !== undefined || !existing) return metadata;
        if (existing.derivedPageLabels === undefined) return metadata;
        const sameSource = this.sourceIdentityMatches(source, {
            filePath: existing.filePath,
            fileSignature: existing.fileSignature,
            sourceSizeBytes: existing.sourceSizeBytes,
        });
        return sameSource ? { ...metadata, derivedPageLabels: existing.derivedPageLabels } : metadata;
    }

    /** Derived labels with string keys; an empty map means the extraction has none. */
    private normalizeDerivedPageLabels(labels: PageLabels | Record<number, string> | null): PageLabels | null {
        const normalized = this.normalizePageLabels(labels);
        return normalized && Object.keys(normalized).length > 0 ? normalized : null;
    }

    /**
     * Record derived page labels on metadata written before they were cached.
     * Best effort and detached from the read that found them; skipped when the
     * row changed meanwhile or the value is still not known.
     */
    private backfillDerivedPageLabels(
        metadata: DocumentCacheMetadata,
        derivedPageLabels: PageLabels | null | undefined,
    ): void {
        const documentMetadata = metadata.documentMetadata;
        if (derivedPageLabels === undefined || documentMetadata?.content_kind !== 'pdf') return;
        const item = { id: metadata.itemId, libraryID: metadata.libraryId, key: metadata.zoteroKey };
        void this.trackCacheWrite(async () => {
            if (Zotero.__beaverShuttingDown) return;
            try {
                await this.db.updateDocumentCacheDocumentMetadataIfUnchanged(metadata, {
                    ...documentMetadata,
                    derivedPageLabels: this.normalizeDerivedPageLabels(derivedPageLabels),
                });
            } catch (error) {
                logger(`DocumentCache.backfillDerivedPageLabels error: ${error}`, 1);
            }
        }, false, item);
    }

    private normalizePageLabels(labels: PageLabels | Record<number, string> | null): PageLabels | null {
        if (!labels) return null;
        const normalized: PageLabels = {};
        for (const [key, value] of Object.entries(labels)) {
            normalized[String(key)] = value;
        }
        return normalized;
    }

    private async writePayloadFile<T extends CacheablePayload>(
        libraryId: number,
        zoteroKey: string,
        payloadKind: PayloadKind,
        result: T,
    ): Promise<{ path: string; size: number; sha256: string }> {
        return this.writePayloadFromGzip(
            libraryId,
            zoteroKey,
            payloadKind,
            () => gzipJsonValueChunked(result),
            'writePayloadFile',
        );
    }

    private async writePayloadBytesFile(
        libraryId: number,
        zoteroKey: string,
        payloadKind: PayloadKind,
        jsonBytes: Uint8Array,
    ): Promise<{ path: string; size: number; sha256: string }> {
        return this.writePayloadFromGzip(
            libraryId,
            zoteroKey,
            payloadKind,
            () => gzipUtf8BytesChunked(jsonBytes),
            'writePayloadBytesFile',
        );
    }

    private async writePayloadFromGzip(
        libraryId: number,
        zoteroKey: string,
        payloadKind: PayloadKind,
        gzipPayload: () => Promise<Uint8Array>,
        label: string,
    ): Promise<{ path: string; size: number; sha256: string }> {
        const gzipStart = Date.now();
        const bytes = await gzipPayload();
        const gzipMs = Date.now() - gzipStart;
        if (gzipMs > 2000) {
            logger(
                `DocumentCache.${label}: gzip ${bytes.byteLength} bytes for `
                + `${libraryId}-${zoteroKey} (${payloadKind}) took ${gzipMs}ms`,
                2,
            );
        }
        const sha256 = await sha256Hex(bytes);
        const dir = this.libraryDir(libraryId);
        await (IOUtils as any).makeDirectory(dir, { createAncestors: true }).catch(() => undefined);

        const finalPath = PathUtils.join(dir, `${zoteroKey}.${payloadKind}.${sha256}.json.gz`);
        const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const tempPath = PathUtils.join(dir, `${zoteroKey}.${payloadKind}.${sha256}.${nonce}.tmp`);

        const exists = await IOUtils.exists(finalPath).catch(() => false);
        if (exists && !(await this.payloadFileMatches(finalPath, bytes, sha256))) {
            await IOUtils.remove(finalPath).catch(() => undefined);
        }
        const validExists = await IOUtils.exists(finalPath).catch(() => false);
        if (!validExists) {
            await IOUtils.write(tempPath, bytes);
            await IOUtils.write(finalPath, bytes);
            await IOUtils.remove(tempPath).catch(() => undefined);
        }

        return { path: finalPath, size: bytes.byteLength, sha256 };
    }

    private async payloadFileMatches(path: string, expectedBytes: Uint8Array, expectedSha256: string): Promise<boolean> {
        try {
            const existing = await IOUtils.read(path);
            if (existing.byteLength !== expectedBytes.byteLength) return false;
            const existingSha256 = await sha256Hex(existing);
            return existingSha256 === expectedSha256;
        } catch {
            return false;
        }
    }

    /**
     * Compare-and-set delete of one payload row; returns whether the row was
     * removed. A `false` result means the row changed under us and the caller's
     * copy is stale.
     */
    private async deletePayload(payload: DocumentCachePayloadRecord, removeFile = true): Promise<boolean> {
        // Read-time validation never discards protected bytes, including older formats.
        if (payload.extractionSource === 'ocr') return false;
        const deleted = await this.db.deleteDocumentCachePayloadIfUnchanged(payload);
        if (!deleted) return false;
        if (removeFile) {
            const current = await this.db.getDocumentCachePayload(
                payload.libraryId,
                payload.zoteroKey,
                payload.payloadKind,
            );
            // A replacement row already claims this file; leave it on disk.
            if (current?.payloadPath === payload.payloadPath) return true;
            await this.removePayloadFiles([deleted]);
        }
        return true;
    }

    private async removePayloadFiles(payloads: DocumentCachePayloadRecord[]): Promise<void> {
        const paths = new Set(payloads.map((payload) => payload.payloadPath));
        for (const path of paths) {
            await IOUtils.remove(path).catch(() => undefined);
        }
    }

    private async removeOrphanPayloadFiles(referencedPaths: Set<string>, strict = false): Promise<number> {
        if (!this.payloadCacheDir) return 0;
        let removed = 0;
        const libraryDirs = await IOUtils.getChildren(this.payloadCacheDir).catch((error) => { if (strict) throw error; return []; });
        for (const libraryDir of libraryDirs) {
            const children = await IOUtils.getChildren(libraryDir).catch((error) => { if (strict) throw error; return []; });
            for (const child of children) {
                const isTemp = child.endsWith('.tmp');
                const isPayload = child.endsWith('.json.gz');
                if ((isTemp || isPayload) && !referencedPaths.has(child)) {
                    try { await IOUtils.remove(child); removed++; }
                    catch (error) { if (strict) throw error; }
                }
            }
        }
        return removed;
    }

    private libraryDir(libraryId: number): string {
        return PathUtils.join(this.payloadCacheDir, String(libraryId));
    }
}
