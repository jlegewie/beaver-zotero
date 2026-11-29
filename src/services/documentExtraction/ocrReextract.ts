/**
 * Re-extract OCR'd PDF bytes and cache the result against the original
 * attachment's on-disk identity.
 *
 * The OCR microservice returns a PDF with positioned text; page images may
 * be stripped. That PDF is consumed transiently: we run
 * Beaver Extract on its bytes, store the resulting `StructuredDocument` in the
 * document cache, and discard the bytes. Citations and annotations are
 * coordinate-driven, so this verifies that the OCR PDF preserves the original
 * page geometry before writing to the cache.
 *
 * The cache entry is keyed to the original file's on-disk signature (path +
 * mtime + size), so every later read is a cache hit that serves the OCR-derived
 * content without re-reading the image-only original. Both extraction modes are
 * populated so either read path can use the OCR-derived cache entry.
 *
 * This module is bundle-neutral (no Supabase / React imports) so it can run on
 * the esbuild background lane.
 */

import { isExtractionError } from '@beaver/agent-core/extract/types';

import {
    ExtractionErrorCode,
    getMuPDFWorkerClient,
    type PDFWorkerSlotName,
} from '../../beaver-extract';
import type { BeaverExtractResult } from '../../beaver-extract/schema';
import type { PageGeometry } from '@beaver/agent-core/extract/types';
import type { DocumentCacheExtractionMode } from '../database';
import { buildExtractedDocumentCacheMetadata } from '../documentExtractionCore';
import { getRemoteFileHash } from '../documentFileIdentity';
import { logger } from '@beaver/agent-core/platform/logger';

/** Extraction modes populated so neither read path re-extracts the original. */
const OCR_REEXTRACT_MODES: DocumentCacheExtractionMode[] = ['structured', 'markdown'];

/** Page box/size tolerance, in PDF points, for the geometry invariant. */
const GEOMETRY_TOLERANCE_PT = 1;

export type OcrReextractResult =
    /** OCR text extracted and cached against the original identity. */
    | { kind: 'ok'; pageCount: number }
    /** Extraction still found no usable text layer (loop-guard terminal). */
    | { kind: 'no_text' }
    /** OCR'd PDF geometry diverges from the original. */
    | { kind: 'geometry_mismatch'; detail: string }
    /** The document cache or original file could not be resolved. */
    | { kind: 'unavailable'; reason: string }
    /** Caller aborted (window closing / lease expiry). */
    | { kind: 'aborted' }
    /** The returned artifact belongs to an earlier source revision. */
    | { kind: 'source_changed' }
    /** Transient extraction failure; caller may retry. */
    | { kind: 'error'; message: string };

export interface ExtractOcrBytesArgs {
    /** Original attachment whose on-disk identity keys the cache entry. */
    item: Zotero.Item;
    /**
     * Original on-disk PDF path, resolved by the caller so it matches the path
     * the read path resolves (the document-cache key).
     */
    filePath: string;
    /** Searchable PDF bytes returned by the OCR microservice. */
    ocrBytes: Uint8Array;
    /** Page count from the original no-text-layer detection; enforced 1:1. */
    expectedPageCount: number | null;
    /** Content hash used to request this artifact, before cloud processing. */
    expectedFileHash: string;
    /**
     * Whether the original is a remote-only source. Remote entries are keyed by
     * size (not on-disk mtime), so the cache identity uses `sourceSizeBytes`.
     */
    isRemoteOnly?: boolean;
    /**
     * Original source byte length, used as the remote cache identity. Ignored for
     * local sources (which key on the on-disk path + mtime + size).
     */
    sourceSizeBytes?: number;
    /** MuPDF worker slot. The background lane passes `'background'`. */
    workerName?: PDFWorkerSlotName;
    abortSignal?: AbortSignal;
}

/**
 * Extract `ocrBytes` and cache the result under the original attachment's
 * identity, after verifying the geometry invariant.
 */
export async function extractPdfBytesAndCacheAsOriginalAttachment(
    args: ExtractOcrBytesArgs,
): Promise<OcrReextractResult> {
    const { item, filePath, ocrBytes, expectedPageCount, abortSignal } = args;
    const workerName = args.workerName ?? 'background';
    // Remote sources have no stable on-disk signature; key the cache by the
    // original byte length, mirroring the regular remote extraction path.
    const sourceSizeBytes = args.isRemoteOnly ? (args.sourceSizeBytes ?? 0) : 0;

    if (abortSignal?.aborted) return { kind: 'aborted' };

    const cache = Zotero.Beaver?.documentCache;
    if (!cache) {
        return { kind: 'unavailable', reason: 'document_cache_unavailable' };
    }

    const docRef = { libraryId: item.libraryID, zoteroKey: item.key };

    // Snapshot the original's on-disk identity once. Every payload is written
    // under this snapshot so a file that changes mid-OCR cannot get OCR content
    // stamped against the new bytes.
    let sourceIdentity;
    try {
        sourceIdentity = await cache.getSourceIdentitySnapshot(filePath, sourceSizeBytes);
        if (abortSignal?.aborted) return { kind: 'aborted' };
    } catch (error) {
        logger(`extractPdfBytesAndCacheAsOriginalAttachment: source identity snapshot failed: ${error}`, 1);
        return { kind: 'unavailable', reason: 'source_identity_unavailable' };
    }

    // The snapshot above protects changes during extraction, but may already
    // describe a replacement file. Bind it to the hash that requested the OCR
    // artifact before allowing any old text to be stamped with that identity.
    const sourceStillMatches = async (): Promise<boolean> => {
        try {
            const hash = args.isRemoteOnly ? await getRemoteFileHash(item) : await item.attachmentHash;
            return hash === args.expectedFileHash;
        } catch {
            return false;
        }
    };
    if (!await sourceStillMatches()) return { kind: 'source_changed' };
    if (abortSignal?.aborted) return { kind: 'aborted' };

    // Use original page geometry when available; otherwise enforce page count.
    const originalMeta = await cache.getMetadata(docRef, filePath).catch(() => null);
    if (abortSignal?.aborted) return { kind: 'aborted' };
    const originalPages = originalMeta?.pages ?? null;

    const client = getMuPDFWorkerClient(workerName);

    // Check page preservation before text detection can reject the artifact.
    try {
        const pageCount = await client.getPageCount(ocrBytes, abortSignal);
        if (abortSignal?.aborted) return { kind: 'aborted' };
        const expected = expectedPageCount ?? originalPages?.length;
        if (expected != null && pageCount !== expected) {
            return { kind: 'geometry_mismatch', detail: `page_count ${pageCount} != original ${expected}` };
        }
    } catch (error) {
        if (abortSignal?.aborted) return { kind: 'aborted' };
        return { kind: 'error', message: `geometry_preflight_failed: ${String(error)}` };
    }

    let primaryPageCount: number | null = null;
    const validated: Array<{ mode: DocumentCacheExtractionMode; extracted: BeaverExtractResult }> = [];

    for (const mode of OCR_REEXTRACT_MODES) {
        if (abortSignal?.aborted) return { kind: 'aborted' };

        let extracted: BeaverExtractResult;
        try {
            // The needs-OCR heuristic judges whether a PDF has a usable text
            // layer of its own. An OCR output is that layer, and a sparse,
            // image-heavy scan read correctly can still fail the heuristic, so
            // OCR outputs are judged only by whether they hold any text.
            extracted = await client.extract(
                ocrBytes,
                { mode, settings: { checkTextLayer: false } },
                abortSignal,
            );
        } catch (error) {
            if (isExtractionError(error) && (
                error.code === ExtractionErrorCode.NO_TEXT_LAYER
                || error.code === ExtractionErrorCode.EMPTY_DOCUMENT
            )) {
                return { kind: 'no_text' };
            }
            if (abortSignal?.aborted) return { kind: 'aborted' };
            const message = error instanceof Error ? error.message : String(error);
            return { kind: 'error', message: `${mode}_extract_failed: ${message}` };
        }
        if (abortSignal?.aborted) return { kind: 'aborted' };

        // The OCR layer produced no text. Structured is the primary mode, so
        // its emptiness is terminal for this engine; an empty later mode is
        // unexpected and treated the same, so a half-readable document is
        // never cached.
        if (!hasExtractedText(extracted)) return { kind: 'no_text' };

        // Page count and per-page box/rotation must match the original so
        // coordinate-based citations and highlights stay aligned.
        const geometryError = checkGeometryInvariant(
            extracted,
            expectedPageCount,
            originalPages,
        );
        if (geometryError) {
            return { kind: 'geometry_mismatch', detail: geometryError };
        }

        validated.push({ mode, extracted });
        if (primaryPageCount == null) primaryPageCount = extracted.document.pageCount;
    }

    // Validate both representations before publishing either. A secondary-mode
    // text or geometry failure must not leave a readable success in the cache.
    if (!await sourceStillMatches()) return { kind: 'source_changed' };
    for (const { mode, extracted } of validated) {
        try {
            if (abortSignal?.aborted) return { kind: 'aborted' };
            await cache.putResult({
                item, filePath, mode, sourceSizeBytes,
                contentType: item.attachmentContentType || 'application/pdf',
                result: extracted,
                metadata: {
                    ...buildExtractedDocumentCacheMetadata(extracted),
                    extractionSource: 'ocr',
                    // Lets a rename or touch be verified when no processing ledger row vouches for the bytes.
                    sourceMd5: args.isRemoteOnly ? null : args.expectedFileHash,
                },
                expectedSourceIdentity: sourceIdentity,
            });
            if (abortSignal?.aborted) return { kind: 'aborted' };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { kind: 'error', message: `${mode}_cache_write_failed: ${message}` };
        }
    }

    if (!await sourceStillMatches()) return { kind: 'source_changed' };
    return { kind: 'ok', pageCount: primaryPageCount ?? expectedPageCount ?? 0 };
}

/** Whether an extraction holds any non-whitespace text. */
export function hasExtractedText(extracted: BeaverExtractResult): boolean {
    if (extracted.mode === 'markdown') {
        return extracted.document.pages.some((page) => page.markdown.trim().length > 0);
    }
    return extracted.document.pages.some((page) => page.items.some((item) =>
        'text' in item && typeof item.text === 'string' && item.text.trim().length > 0));
}

/**
 * Compare the OCR'd document's geometry to the original. Returns a human
 * description on mismatch, or null when geometry is preserved.
 */
function checkGeometryInvariant(
    extracted: BeaverExtractResult,
    expectedPageCount: number | null,
    originalPages: (PageGeometry | null)[] | null,
): string | null {
    const ocrPageCount = extracted.document.pageCount;
    if (expectedPageCount != null && ocrPageCount !== expectedPageCount) {
        return `page_count ${ocrPageCount} != original ${expectedPageCount}`;
    }

    if (!originalPages) return null;
    if (originalPages.length !== ocrPageCount) {
        return `page_count ${ocrPageCount} != original_geometry ${originalPages.length}`;
    }

    const ocrPages = buildExtractedDocumentCacheMetadata(extracted).pages;
    for (let i = 0; i < originalPages.length; i += 1) {
        const original = originalPages[i];
        const ocr = ocrPages[i];
        if (!original || !ocr) continue;
        if (original.viewBox.some((value, index) =>
            Math.abs(value - ocr.viewBox[index]) > GEOMETRY_TOLERANCE_PT)) {
            return `page ${i} viewBox differs from original`;
        }
        if (original.rotation !== ocr.rotation) {
            return `page ${i} rotation ${ocr.rotation} != original ${original.rotation}`;
        }
        if (Math.abs(original.width - ocr.width) > GEOMETRY_TOLERANCE_PT) {
            return `page ${i} width ${ocr.width} != original ${original.width}`;
        }
        if (Math.abs(original.height - ocr.height) > GEOMETRY_TOLERANCE_PT) {
            return `page ${i} height ${ocr.height} != original ${original.height}`;
        }
    }
    return null;
}
