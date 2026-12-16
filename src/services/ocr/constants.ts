/** Shared OCR constants that are safe for both esbuild and webpack bundles. */

/**
 * Identity of the OCR engine generation that produces a result. Bump this when
 * the OCR engine changes enough to reprocess terminal no-text results: failures
 * recorded under an earlier identity no longer block a new attempt.
 */
export const OCR_ENGINE_VERSION = 'indra-1.2';

/** Loop-guard terminal codes recorded in `document_processing_failures`. */
export const OCR_TERMINAL_NO_TEXT = 'ocr_no_text';
export const OCR_TERMINAL_GEOMETRY = 'ocr_geometry_mismatch';
export const OCR_TERMINAL_FAILED = 'ocr_failed_permanent';

/** Recoverable ledger marker when the OCR API is not accepting work. */
export const OCR_SERVICE_UNAVAILABLE = 'ocr_service_unavailable';

/** Max length of the diagnostic detail sent with a terminal-outcome report. */
export const OCR_OUTCOME_DETAIL_MAX = 500;

/** Backend `/api/v1/ocr/*` route prefix. */
export const OCR_API_PREFIX = '/api/v1/ocr';

/** Polling cadence for `/ocr/status` while a job is queued/in-flight. */
export const OCR_POLL_INITIAL_MS = 2_000;
export const OCR_POLL_MAX_MS = 15_000;
export const OCR_POLL_BACKOFF = 1.5;
/** Polling cadence cap while a read waits for an OCR job. */
export const OCR_POLL_INTERACTIVE_MS = 1_500;
export const OCR_POLL_INTERACTIVE_WINDOW_MS = 12_000;

/**
 * How long a read waits for OCR of a scan before it answers "being prepared".
 *
 * The OCR service finishes a warm 1-6 page scan in about 4 s, 20-30 pages in
 * 11-16 s and 83 pages in about 18 s; a cold instance adds 12-15 s. 60 s covers
 * a cold start on a document of up to about 100 pages, plus upload, download
 * and local re-extraction, while a long book (449 pages took about 2 min) falls
 * back instead of holding a tool call for minutes. Each read also stops waiting
 * early enough to answer within its own request deadline.
 */
export const OCR_READ_WAIT_BUDGET_MS = 60_000;

/**
 * Time a read keeps back from its request deadline after the OCR wait, to read
 * the prepared text from the cache and send it.
 */
export const OCR_READ_RESPONSE_RESERVE_MS = 5_000;

/**
 * Wall-clock budget for slot-free OCR backend polling. It stays below the
 * dispatcher's visibility timeout so a parked row does not re-surface while its
 * background track is still polling.
 */
export const OCR_TRACK_BUDGET_MS = 4 * 60_000;

/**
 * Max job ids per `/ocr/status/batch` request (mirrors the backend cap). The
 * shared poller chunks at this size, so raising the in-flight lane cap later
 * needs no poller change.
 */
export const OCR_STATUS_BATCH_MAX = 50;

/**
 * Background-queue priorities for OCR tickets (lower number = claimed first;
 * the dispatcher gates `priority >= 100` behind user idleness).
 *  - Explicit preparation and single imports run ahead of waiting backfill.
 *  - Backfill stays above the idle/master-toggle ceiling; it is whole-library
 *    metered work and must never run while background processing is paused.
 */
export const OCR_PRIORITY_ON_DEMAND = 90;
export const OCR_PRIORITY_BACKFILL = 105;
