import { ApiService } from '@beaver/agent-core/transport/apiService';
import { gzipJsonValueChunked } from '../../utils/gzip';
import type { DocumentExtractResult } from '@beaver/agent-core/extract/document/shared/documentExtractResult';
import { toBackendDocumentPayload } from '../documentExtraction/backendDocumentPayload';

export const SEARCH_INDEX_API_PREFIX = '/api/v1/index';

/**
 * Client-side ceiling for an upsert, held slightly above the backend's own
 * whole-document deadline so the server always gets to answer first — a coded
 * 503 carries retry guidance a bare client timeout cannot. This is the
 * backstop for the server never answering at all.
 *
 * Without it an upsert waits indefinitely and pins one of the lane's
 * in-flight slots. Abandoning the request is safe: the backend's per-document
 * claim is the serialization point and an unfinished write keeps its lease,
 * so the retry either resumes cleanly or gets `claim_busy` until the lease
 * expires.
 */
const UPSERT_TIMEOUT_MS = 360_000;

/**
 * Compression for upload bodies. Uses standard zlib level 6 in short
 * main-thread slices so wire bodies stay small without blocking Zotero's UI.
 */
const UPSERT_GZIP_OPTIONS = { level: 6, yieldAfterChars: 256 * 1024 };

export interface IndexRequirements {
    index_version: number;
    extract_schema_versions: Record<'pdf' | 'epub' | 'snapshot', string[]>;
    /** Per-user upsert in-flight limit; older backends omit it. */
    upsert_max_in_flight?: number;
    /** Backend accepts compact structured document payloads. */
    supports_compact_payload?: boolean;
}

export interface IndexVerifyResponse {
    refs: Array<IndexDocumentRef & {
        state: 'current' | 'empty' | 'obsolete' | 'missing' | 'pending';
        index_version: number | null;
        extract_schema_version: string | null;
        chunk_count: number | null;
    }>;
    checked_at: string;
}

export interface IndexUpsertRequest {
    source: 'zotero_attachment';
    scope_ref: string;
    zotero_key: string;
    zotero_local_id: string;
    content_kind: 'pdf' | 'epub' | 'snapshot';
    doc_hash: string;
    extract_schema_version: string;
    file_hash?: string;
    payload?: DocumentExtractResult;
}

export interface IndexUpsertResponse {
    status: 'completed' | 'tagged' | 'accepted';
    namespace_ready: boolean;
    chunks_total: number;
    chunks_upserted: number;
    chunks_patched: number;
    chunks_skipped: number;
    chunks_deleted: number;
    index_version: number;
    extract_schema_version: string;
    embed_tokens: number;
}

export interface IndexDocumentRef {
    scope_ref: string;
    zotero_key: string;
    doc_hash: string;
}

export interface IndexUntagResult extends IndexDocumentRef {
    outcome: 'untagged' | 'busy' | 'failed';
    retry_after_seconds?: number | null;
}

export interface IndexDeleteResponse {
    results: IndexUntagResult[];
}

export interface IndexStatusResponse {
    namespace_exists: boolean;
    approx_row_count: number | null;
    documents: Array<{
        source: 'zotero_attachment';
        scope_ref: string;
        indexed: number;
        pending: number;
        indexed_chunks: number;
    }>;
}

/** Authentication and compression can outlive a job's permission to send. */
function dispatchGuard(cancelled: () => boolean): () => void {
    return () => {
        if (cancelled()) throw Object.assign(new Error('Index access changed'), { name: 'AbortError' });
    };
}

export class SearchIndexApiClient extends ApiService {
    private requirementsCache?: { generation: number | undefined; expires: number; request: Promise<IndexRequirements> };

    requirements(): Promise<IndexRequirements> {
        const generation = Zotero.Beaver?.account?.getGeneration();
        if (this.requirementsCache && this.requirementsCache.generation === generation && this.requirementsCache.expires > Date.now()) {
            return this.requirementsCache.request;
        }
        const request = this.get<IndexRequirements>(`${SEARCH_INDEX_API_PREFIX}/requirements`);
        const cache = { generation, expires: Date.now() + 5 * 60_000, request };
        this.requirementsCache = cache;
        void request.catch(() => { if (this.requirementsCache === cache) this.requirementsCache = undefined; });
        return request;
    }

    verify(zoteroLocalId: string, refs: IndexDocumentRef[], cancelled: () => boolean): Promise<IndexVerifyResponse> {
        return this.post<IndexVerifyResponse>(`${SEARCH_INDEX_API_PREFIX}/verify`, {
            source: 'zotero_attachment', zotero_local_id: zoteroLocalId, refs,
        }, { assertDispatch: dispatchGuard(cancelled) });
    }

    upsertHash(request: IndexUpsertRequest, cancelled: () => boolean): Promise<IndexUpsertResponse> {
        return this.post<IndexUpsertResponse>(
            `${SEARCH_INDEX_API_PREFIX}/upsert`, request,
            { timeoutMs: UPSERT_TIMEOUT_MS, assertDispatch: dispatchGuard(cancelled) },
        );
    }

    /**
     * Payload upserts are large, so the body goes over the wire gzipped. The
     * payload is sent in its backend projection; `doc_hash` still identifies
     * the cached document.
     */
    async upsertPayload(
        request: IndexUpsertRequest,
        cancelled: () => boolean,
        compact = false,
    ): Promise<IndexUpsertResponse> {
        const wireRequest = request.payload
            ? {
                ...request,
                payload: toBackendDocumentPayload(request.payload, { compact }),
            }
            : request;
        return await this.postRaw<IndexUpsertResponse>(
            `${SEARCH_INDEX_API_PREFIX}/upsert`,
            await gzipJsonValueChunked(wireRequest, UPSERT_GZIP_OPTIONS),
            { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
            { timeoutMs: UPSERT_TIMEOUT_MS, assertDispatch: dispatchGuard(cancelled) },
        );
    }

    untag(
        zoteroLocalId: string,
        refs: IndexDocumentRef[],
        cancelled: () => boolean,
    ): Promise<IndexDeleteResponse> {
        return this.post<IndexDeleteResponse>(`${SEARCH_INDEX_API_PREFIX}/delete`, {
            source: 'zotero_attachment',
            zotero_local_id: zoteroLocalId,
            refs,
        }, { assertDispatch: dispatchGuard(cancelled) });
    }

    status(zoteroLocalId: string): Promise<IndexStatusResponse> {
        return this.get<IndexStatusResponse>(
            `${SEARCH_INDEX_API_PREFIX}/status?zotero_local_id=${encodeURIComponent(zoteroLocalId)}`,
        );
    }
}

export const searchIndexApiClient = new SearchIndexApiClient();
