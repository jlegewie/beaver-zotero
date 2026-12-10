import { ApiService } from '../apiService';
import { assertCredentialGeneration, getCredentialGeneration } from '../credentials';
import { isApiError, isServerError } from '../../types/apiErrors';
import { logger } from '../../platform/logger';
import { getRuntimeAdapter } from '../../platform/runtime';

type EmbeddingWireEncoding = 'json' | 'int8_base64';

/**
 * Request to generate embeddings for multiple texts
 */
interface GenerateEmbeddingsRequest {
    texts: string[];
    item_ids: number[];
    encoding?: EmbeddingWireEncoding;
}

/**
 * Individual embedding result
 */
interface EmbeddingResult {
    item_id: number;
    embedding: number[] | Int8Array;
    dimensions: number;
}

/**
 * Response from generate embeddings endpoint
 */
interface GenerateEmbeddingsResponse {
    embeddings: EmbeddingResult[];
    model: string;
}

/** Compact wire shape when `encoding: 'int8_base64'` is honored by the backend. */
interface CompactGenerateEmbeddingsResponse {
    encoding: 'int8_base64';
    model: string;
    dimensions: number;
    item_ids: number[];
    embeddings_b64: string;
}

/**
 * Request to generate a query embedding
 */
interface GenerateQueryRequest {
    query: string;
    encoding?: EmbeddingWireEncoding;
}

/**
 * Response from generate query embedding endpoint
 */
interface QueryEmbeddingResponse {
    item_id: number;
    embedding: number[] | Int8Array;
    dimensions: number;
}

/** Compact wire shape for query embedding responses. */
interface CompactQueryEmbeddingResponse {
    encoding: 'int8_base64';
    item_id: number;
    dimensions: number;
    embedding_b64: string;
}

const GZIP_REQUEST_MIN_CHARS = 1024;

const BASE64_LOOKUP = (() => {
    const table = new Int16Array(128).fill(-1);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < alphabet.length; i++) {
        table[alphabet.charCodeAt(i)] = i;
    }
    return table;
})();

/** Decode a standard base64 string into signed int8 bytes without host globals. */
export function decodeBase64ToInt8(b64: string): Int8Array {
    let validChars = 0;
    let padding = 0;
    for (let i = 0; i < b64.length; i++) {
        const code = b64.charCodeAt(i);
        if (code === 0x3d /* '=' */) {
            padding++;
            validChars++;
        } else if (code < 128 && BASE64_LOOKUP[code] >= 0) {
            validChars++;
        }
    }
    const byteLength = ((validChars * 3) >> 2) - padding;
    const out = new Uint8Array(Math.max(0, byteLength));
    let outOffset = 0;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < b64.length; i++) {
        const code = b64.charCodeAt(i);
        if (code === 0x3d) break;
        if (code >= 128) continue;
        const val = BASE64_LOOKUP[code];
        if (val < 0) continue;
        acc = (acc << 6) | val;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (outOffset < out.length) {
                out[outOffset++] = (acc >> bits) & 0xff;
            }
        }
    }
    return new Int8Array(out.buffer, out.byteOffset, outOffset);
}

function normalizeEmbeddingsResponse(
    raw: GenerateEmbeddingsResponse | CompactGenerateEmbeddingsResponse,
): GenerateEmbeddingsResponse {
    if ('encoding' in raw && raw.encoding === 'int8_base64' && typeof raw.embeddings_b64 === 'string') {
        const packed = decodeBase64ToInt8(raw.embeddings_b64);
        const dim = raw.dimensions;
        const embeddings: EmbeddingResult[] = raw.item_ids.map((itemId, idx) => {
            const start = idx * dim;
            const vec = packed.subarray(start, start + dim);
            return {
                item_id: itemId,
                embedding: vec,
                dimensions: dim,
            };
        });
        return { embeddings, model: raw.model };
    }
    return raw as GenerateEmbeddingsResponse;
}

function normalizeQueryEmbeddingResponse(
    raw: QueryEmbeddingResponse | CompactQueryEmbeddingResponse,
): QueryEmbeddingResponse {
    if ('encoding' in raw && raw.encoding === 'int8_base64' && typeof raw.embedding_b64 === 'string') {
        const vec = decodeBase64ToInt8(raw.embedding_b64);
        return {
            item_id: raw.item_id,
            embedding: vec,
            dimensions: raw.dimensions,
        };
    }
    return raw as QueryEmbeddingResponse;
}

/**
 * Sanitized error summary for indexing failures.
 * Aggregated by (type, message) so a poison item shows up once with a count
 * rather than as N separate entries.
 */
export interface IndexingErrorReport {
    type: string;       // Error class name (e.g. 'TypeError', 'SessionExpiredError')
    message: string;    // Sanitized message (no file paths, no PII, capped length)
    count: number;      // How many items hit this exact error
}

/**
 * Stats for indexing completion report
 */
export interface IndexingCompleteStats {
    items_indexed: number;
    items_failed: number;
    items_skipped: number;
    items_deleted: number;
    libraries_count: number;
    duration_ms: number;
    is_force_reindex: boolean;
    errors?: IndexingErrorReport[];
}

/**
 * Default retry configuration
 */
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 1000;

/**
 * Embeddings API service for generating int8 quantized embeddings
 */
export class EmbeddingsService extends ApiService {
    /** Latched false if an older backend rejects `Content-Encoding: gzip` on `/embeddings/generate`. */
    private serverSupportsGzipRequests = true;

    /**
     * Creates a new EmbeddingsService instance
     * @param backendUrl The base URL of the backend API
     */
    constructor(backendUrl?: string) {
        super(backendUrl);
    }

    /**
     * Gets the base URL of this service
     * @returns The base URL
     */
    getBaseUrl(): string {
        return this.baseUrl;
    }

    /**
     * Check if an error is transient (retryable).
     * Transient errors include network issues, server errors (5xx), and rate limits (429).
     * Client errors (4xx except 429) are not retryable.
     */
    private isTransientError(error: unknown): boolean {
        if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'ACCOUNT_CHANGED') {
            return false;
        }
        // Network errors (fetch failures)
        if (error instanceof TypeError && error.message.includes('fetch')) {
            return true;
        }
        
        // Server errors (5xx)
        if (isServerError(error)) {
            return true;
        }
        
        // API errors - check status code
        if (isApiError(error)) {
            // Rate limit (429) and server errors (5xx) are retryable
            return error.status === 429 || error.status >= 500;
        }
        
        // Unknown errors - assume transient (network issues, etc.)
        return true;
    }

    /**
     * Sleep for a specified duration
     */
    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Generate int8 quantized embeddings for multiple paper texts
     * @param texts Array of paper texts to embed (max 500 items)
     * @param itemIds Corresponding Zotero item IDs
     * @returns Promise with embeddings and metadata
     */
    async generateEmbeddings(
        texts: string[],
        itemIds: number[],
        expectedGeneration?: number,
    ): Promise<GenerateEmbeddingsResponse> {
        if (texts.length !== itemIds.length) {
            throw new Error('texts and item_ids must have the same length');
        }
        
        if (texts.length === 0) {
            throw new Error('texts must not be empty');
        }
        
        if (texts.length > 500) {
            throw new Error('Batch size cannot exceed 500 items');
        }

        const generation = expectedGeneration ?? getCredentialGeneration();
        assertCredentialGeneration(generation);
        const assertDispatch = () => assertCredentialGeneration(generation);
        const requestBody: GenerateEmbeddingsRequest = {
            texts,
            item_ids: itemIds,
            encoding: 'int8_base64',
        };
        const gzipEncode = this.serverSupportsGzipRequests ? getRuntimeAdapter().gzipEncode : undefined;
        if (gzipEncode) {
            const serialized = JSON.stringify(requestBody);
            if (serialized.length >= GZIP_REQUEST_MIN_CHARS) {
                try {
                    const compressed = await gzipEncode(serialized);
                    const raw = await this.postRaw<GenerateEmbeddingsResponse | CompactGenerateEmbeddingsResponse>(
                        '/api/v1/embeddings/generate',
                        compressed,
                        { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
                        { assertDispatch },
                    );
                    return normalizeEmbeddingsResponse(raw);
                } catch (error) {
                    if (isApiError(error) && (error.status === 400 || error.status === 415 || error.status === 422)) {
                        this.serverSupportsGzipRequests = false;
                        logger('EmbeddingsService: Backend rejected gzip request; falling back to plain JSON', 2);
                    } else {
                        throw error;
                    }
                }
            }
        }

        const raw = await this.post<GenerateEmbeddingsResponse | CompactGenerateEmbeddingsResponse>(
            '/api/v1/embeddings/generate',
            requestBody,
            { assertDispatch },
        );
        return normalizeEmbeddingsResponse(raw);
    }

    /**
     * Generate embeddings with automatic retry for transient failures.
     * Uses exponential backoff: 1s, 2s, 4s delays between retries.
     * @param texts Array of paper texts to embed (max 500 items)
     * @param itemIds Corresponding Zotero item IDs
     * @param maxRetries Maximum number of retry attempts (default: 3)
     * @returns Promise with embeddings and metadata
     * @throws The last error if all retries are exhausted
     */
    async generateEmbeddingsWithRetry(
        texts: string[],
        itemIds: number[],
        maxRetries: number = DEFAULT_MAX_RETRIES
    ): Promise<GenerateEmbeddingsResponse> {
        const generation = getCredentialGeneration();
        let lastError: Error | null = null;
        
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this.generateEmbeddings(texts, itemIds, generation);
            } catch (error) {
                lastError = error as Error;
                
                // Don't retry non-transient errors
                if (!this.isTransientError(error)) {
                    logger(`EmbeddingsService: Non-transient error, not retrying: ${lastError.message}`, 2);
                    throw error;
                }
                
                // Don't retry if we've exhausted all attempts
                if (attempt >= maxRetries) {
                    logger(`EmbeddingsService: All ${maxRetries + 1} attempts failed: ${lastError.message}`, 1);
                    break;
                }
                
                // Exponential backoff: 1s, 2s, 4s
                const delay = DEFAULT_BASE_DELAY_MS * Math.pow(2, attempt);
                logger(`EmbeddingsService: Attempt ${attempt + 1} failed, retrying in ${delay}ms: ${lastError.message}`, 2);
                await this.sleep(delay);
            }
        }
        
        throw lastError;
    }

    /**
     * Generate int8 quantized embedding for a single search query
     * @param query Search query text
     * @returns Promise with query embedding (always 512 dimensions)
     */
    async generateQueryEmbedding(
        query: string
    ): Promise<QueryEmbeddingResponse> {
        if (!query || query.trim().length === 0) {
            throw new Error('Query cannot be empty');
        }

        const raw = await this.post<QueryEmbeddingResponse | CompactQueryEmbeddingResponse>(
            '/api/v1/embeddings/generate-query',
            { query, encoding: 'int8_base64' } as GenerateQueryRequest,
        );
        return normalizeQueryEmbeddingResponse(raw);
    }

    /**
     * Generate query embedding with automatic retry for transient failures.
     * @param query Search query text
     * @param maxRetries Maximum number of retry attempts (default: 3)
     * @returns Promise with query embedding
     */
    async generateQueryEmbeddingWithRetry(
        query: string,
        maxRetries: number = DEFAULT_MAX_RETRIES
    ): Promise<QueryEmbeddingResponse> {
        let lastError: Error | null = null;
        
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this.generateQueryEmbedding(query);
            } catch (error) {
                lastError = error as Error;
                
                if (!this.isTransientError(error)) {
                    throw error;
                }
                
                if (attempt >= maxRetries) {
                    break;
                }
                
                const delay = DEFAULT_BASE_DELAY_MS * Math.pow(2, attempt);
                logger(`EmbeddingsService: Query attempt ${attempt + 1} failed, retrying in ${delay}ms`, 2);
                await this.sleep(delay);
            }
        }
        
        throw lastError;
    }

    /**
     * Report indexing completion stats to backend for analytics.
     * Fire-and-forget - errors are logged but don't affect the user.
     * @param stats Indexing completion statistics
     */
    async reportIndexingComplete(stats: IndexingCompleteStats): Promise<void> {
        try {
            await this.post<{ success: boolean }>('/api/v1/embeddings/indexing-complete', stats);
            logger(`EmbeddingsService: Reported indexing completion - ${stats.items_indexed} indexed, ${stats.items_failed} failed`, 3);
        } catch (error) {
            // Log but don't throw - this is non-critical analytics
            logger(`EmbeddingsService: Failed to report indexing completion: ${(error as Error).message}`, 2);
        }
    }

    /**
     * Batch process texts in chunks to respect API limits.
     * Uses retry logic for each batch.
     * @param texts Array of paper texts to embed
     * @param itemIds Corresponding Zotero item IDs
     * @param batchSize Maximum texts per batch (default: 500)
     * @returns Promise with all embeddings and combined metadata
     */
    async generateEmbeddingsBatch(
        texts: string[],
        itemIds: number[],
        batchSize: number = 500
    ): Promise<GenerateEmbeddingsResponse> {
        if (texts.length !== itemIds.length) {
            throw new Error('texts and item_ids must have the same length');
        }

        const allEmbeddings: EmbeddingResult[] = [];
        let model = '';

        // Process in batches with retry
        for (let i = 0; i < texts.length; i += batchSize) {
            const batchTexts = texts.slice(i, i + batchSize);
            const batchItemIds = itemIds.slice(i, i + batchSize);

            const response = await this.generateEmbeddingsWithRetry(
                batchTexts,
                batchItemIds
            );

            allEmbeddings.push(...response.embeddings);
            model = response.model;
        }

        return {
            embeddings: allEmbeddings,
            model
        };
    }
}

// Export embeddingsService singleton
export const embeddingsService = new EmbeddingsService();

