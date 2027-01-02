import { tableAttachmentSql } from '../services/artifacts/tableItemIdentity';

/**
 * Safely check if an attachment file exists.
 *
 * Unlike item.fileExists(), this handles linked URL attachments which have no
 * associated file. Calling fileExists() on a linked URL throws an error.
 *
 * @param item - Zotero item to check
 * @returns true if the file exists, false for linked URLs and non-attachments
 */
export async function safeFileExists(item: Zotero.Item): Promise<boolean> {
    if (!item.isAttachment()) return false;

    if (item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) {
        return false;
    }

    // eslint-disable-next-line no-restricted-syntax -- the guarded call every other caller goes through
    return item.fileExists();
}

/**
 * Safely read an attachment's filename.
 *
 * Zotero's `attachmentFilename` getter calls `PathUtils.filename()` for any
 * attachment path not prefixed `storage:` or `attachments:` — i.e. a linked
 * file stored with an absolute path. Gecko throws
 * `NS_ERROR_FILE_UNRECOGNIZED_PATH` when that path is not valid for the current
 * platform: a library carried across Windows and macOS, a `file://` URL stored
 * as a path, or a `~`-prefixed or relative path. The stored path itself is a
 * plain field read, so fall back to its trailing segment.
 *
 * Always use this instead of reading `item.attachmentFilename` directly — one
 * malformed row must never take out a whole response.
 *
 * @param item - Zotero item to read
 * @returns the filename, a best-effort basename, or null
 */
export function safeAttachmentFilename(item: Zotero.Item): string | null {
    try {
        return item.attachmentFilename || null;
    } catch {
        try {
            return item.attachmentPath?.split(/[\\/]/).pop() || null;
        } catch {
            return null;
        }
    }
}

/**
 * SQL expression for an attachment's file name, or '' when it has no path. It
 * follows `safeAttachmentFilename()`: folders are left out, and a backslash
 * separates folders only in a path that has no Zotero prefix and does not
 * start with '/'.
 *
 * Built only from constants, so it is safe to inline.
 *
 * @param alias - alias of the `itemAttachments` table in the query, e.g. `IA`
 */
export function attachmentFilenameSql(alias: string): string {
    const stored = `COALESCE(${alias}.path, '')`;
    const path = `(CASE WHEN SUBSTR(${stored}, 1, 8) = 'storage:' THEN SUBSTR(${stored}, 9) `
        + `WHEN SUBSTR(${stored}, 1, 12) = 'attachments:' THEN SUBSTR(${stored}, 13) `
        + `WHEN SUBSTR(${stored}, 1, 1) = '/' THEN ${stored} `
        + `ELSE REPLACE(${stored}, '\\', '/') END)`;
    // SQLite cannot search from the end. Trimming every character other than
    // '/' off the end leaves the folder part.
    return `SUBSTR(${path}, LENGTH(RTRIM(${path}, REPLACE(${path}, '/', ''))) + 1)`;
}

export type AttachmentDocumentType = 'pdf' | 'epub';

/** The content type Zotero's reader, PDF worker and annotations require. */
export const CANONICAL_DOCUMENT_CONTENT_TYPES: Record<AttachmentDocumentType, string> = {
    pdf: 'application/pdf',
    epub: 'application/epub+zip',
};

/** Nonstandard content types that name a PDF or EPUB. */
const DOCUMENT_CONTENT_TYPE_ALIASES: Record<string, AttachmentDocumentType> = {
    'application/pdf': 'pdf',
    'application/x-pdf': 'pdf',
    'application/acrobat': 'pdf',
    'applications/vnd.pdf': 'pdf',
    'text/pdf': 'pdf',
    'text/x-pdf': 'pdf',
    'application/epub+zip': 'epub',
    // Zotero accepts this incorrect type for EPUBs for compatibility.
    'application/epub': 'epub',
};

/** Content types that say nothing about the file, so the extension decides. */
const GENERIC_CONTENT_TYPES = new Set([
    '',
    'application/octet-stream',
    'binary/octet-stream',
    'application/binary',
    'application/unknown',
    'application/download',
    'application/force-download',
    'application/x-download',
]);

const DOCUMENT_EXTENSIONS: Record<string, AttachmentDocumentType> = {
    pdf: 'pdf',
    epub: 'epub',
};

/** Content types of browser snapshots (HTML/XHTML), matched exactly. */
const SNAPSHOT_CONTENT_TYPES = ['text/html', 'application/xhtml+xml'];

/**
 * Classify a stored or linked file attachment as a PDF or EPUB.
 *
 * Zotero's `isPDFAttachment()` / `isEPUBAttachment()` match the stored content
 * type exactly, but attachments synced from other clients can carry a blank,
 * generic (`application/octet-stream`) or nonstandard (`application/x-pdf`)
 * type. This accepts known aliases, and falls back to the filename extension
 * only when the stored type is generic, so a specific non-document type is
 * never overridden by a misleading extension.
 *
 * @param item - Zotero item to classify
 * @returns 'pdf', 'epub', or null for everything else
 */
export function attachmentDocumentType(item: Zotero.Item): AttachmentDocumentType | null {
    if (!item.isAttachment() || isLinkedUrlAttachment(item)) return null;
    return documentTypeFromStoredFields(item.attachmentContentType, safeAttachmentFilename(item));
}

/**
 * Classify stored attachment fields as a PDF or EPUB, with the rules of
 * `attachmentDocumentType()`. `filename` may also be the raw stored path
 * (`storage:paper.pdf` or an absolute path), since only its extension is read.
 */
export function documentTypeFromStoredFields(
    contentType: string | null | undefined,
    filename: string | null | undefined,
): AttachmentDocumentType | null {
    const normalized = (contentType || '').split(';', 1)[0].trim().toLowerCase();
    const aliased = DOCUMENT_CONTENT_TYPE_ALIASES[normalized];
    if (aliased) return aliased;
    if (!GENERIC_CONTENT_TYPES.has(normalized)) return null;
    const extension = filename?.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
    return extension ? DOCUMENT_EXTENSIONS[extension] ?? null : null;
}

/**
 * Find which of the given regular items have a file and which of those have a
 * PDF or EPUB. Reads the database, so no item data has to be loaded. A web link,
 * a trashed attachment or one without a path is not a file.
 */
export async function findItemsWithFiles(
    itemIds: number[],
): Promise<{ withFile: Set<number>; withDocument: Set<number> }> {
    const withFile = new Set<number>();
    const withDocument = new Set<number>();
    const CHUNK_SIZE = 500;
    for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
        const chunk = itemIds.slice(i, i + CHUNK_SIZE);
        await Zotero.DB.queryAsync(
            'SELECT parentItemID, contentType, path FROM itemAttachments '
                + `WHERE parentItemID IN (${chunk.map(() => '?').join(', ')}) `
                + `AND linkMode != ${Zotero.Attachments.LINK_MODE_LINKED_URL} AND path != '' `
                + 'AND itemID NOT IN (SELECT itemID FROM deletedItems)',
            chunk,
            {
                onRow: (row: any) => {
                    const itemId = row.getResultByIndex(0);
                    withFile.add(itemId);
                    if (documentTypeFromStoredFields(row.getResultByIndex(1), row.getResultByIndex(2))) {
                        withDocument.add(itemId);
                    }
                },
            },
        );
    }
    return { withFile, withDocument };
}

/** Attachment kinds the background pipeline extracts and indexes. */
export type ProcessableContentKind = AttachmentDocumentType | 'snapshot';

/**
 * Classify stored attachment fields as a PDF, EPUB or snapshot, matching what
 * `getReadableContentKind()` returns for those kinds on a loaded item.
 */
export function processableKindFromStoredFields(
    contentType: string | null | undefined,
    filename: string | null | undefined,
): ProcessableContentKind | null {
    return documentTypeFromStoredFields(contentType, filename)
        ?? (SNAPSHOT_CONTENT_TYPES.includes((contentType || '').toLowerCase()) ? 'snapshot' : null);
}

const sqlStringList = (values: Iterable<string>): string => [...values].map((value) => `'${value}'`).join(', ');

/**
 * SQL condition selecting the attachments `processableKindFromStoredFields()`
 * accepts, minus Beaver's own tables (`isTableAttachment`), for queries over
 * Zotero's `itemAttachments` table. Library scans must enumerate exactly the
 * attachments that item-level classification admits; otherwise a scan
 * retires what a notifier event just queued.
 *
 * Built only from constants, so it is safe to inline.
 *
 * @param alias - alias of the `itemAttachments` table in the query, e.g. `IA`
 */
export function processableAttachmentSql(alias: string): string {
    const contentTypeColumn = `${alias}.contentType`;
    const pathColumn = `${alias}.path`;
    const raw = `COALESCE(${contentTypeColumn}, '')`;
    // Mirrors the JS normalization: drop MIME parameters, trim, lowercase.
    const normalized = `LOWER(TRIM(CASE WHEN INSTR(${raw}, ';') > 0 `
        + `THEN SUBSTR(${raw}, 1, INSTR(${raw}, ';') - 1) ELSE ${raw} END))`;
    // A suffix comparison rather than `LIKE '%.pdf'`: Firefox's SQLite layer
    // rejects any LIKE whose pattern is not a bound parameter.
    const documentExtension = Object.keys(DOCUMENT_EXTENSIONS)
        .map((extension) => `SUBSTR(LOWER(COALESCE(${pathColumn}, '')), -${extension.length + 1}) = '.${extension}'`)
        .join(' OR ');
    return `((LOWER(${raw}) IN (${sqlStringList(SNAPSHOT_CONTENT_TYPES)})`
        + ` OR ${normalized} IN (${sqlStringList(Object.keys(DOCUMENT_CONTENT_TYPE_ALIASES))})`
        + ` OR (${normalized} IN (${sqlStringList(GENERIC_CONTENT_TYPES)}) AND (${documentExtension})))`
        + ` AND NOT ${tableAttachmentSql(alias)})`;
}

/** Check whether an attachment is a PDF, including mislabelled ones. */
export function isPdfDocument(item: Zotero.Item): boolean {
    return attachmentDocumentType(item) === 'pdf';
}

/** Return active PDF and EPUB attachments, preferring PDFs and keeping Zotero's order within each format. */
export async function filterDocumentAttachments(attachmentIds: number[]): Promise<Zotero.Item[]> {
    const attachments = await Promise.all(attachmentIds.map(id => Zotero.Items.getAsync(id)));
    const pdfs: Zotero.Item[] = [];
    const epubs: Zotero.Item[] = [];
    for (const item of attachments) {
        if (!item || item.deleted) continue;
        const type = attachmentDocumentType(item);
        if (type === 'pdf') pdfs.push(item);
        if (type === 'epub') epubs.push(item);
    }
    return pdfs.concat(epubs);
}

/** Check whether an attachment is an EPUB, including mislabelled ones. */
export function isEpubDocument(item: Zotero.Item): boolean {
    return attachmentDocumentType(item) === 'epub';
}

/**
 * Return the canonical content type a mislabelled PDF/EPUB needs before
 * Zotero's reader or annotation APIs accept it, or null when the attachment is
 * not a document or already carries that type.
 */
export function canonicalContentTypeCorrection(item: Zotero.Item): string | null {
    const documentType = attachmentDocumentType(item);
    if (!documentType) return null;
    const canonical = CANONICAL_DOCUMENT_CONTENT_TYPES[documentType];
    return item.attachmentContentType === canonical ? null : canonical;
}

/**
 * Check if an attachment is a linked URL, which has no associated file.
 *
 * @param item - Zotero item to check
 * @returns true if the item is a linked URL attachment
 */
export function isLinkedUrlAttachment(item: Zotero.Item): boolean {
    return item.isAttachment() && item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL;
}

/**
 * Check whether an attachment has a browser snapshot content type.
 *
 * Zotero's native snapshot predicate is stricter than Beaver's existing
 * content-type classification, so this preserves the broader detector
 * semantics used by document extraction.
 *
 * @param item - Zotero item to check
 * @returns true for HTML/XHTML attachment content types
 */
export function hasSnapshotContentType(item: Zotero.Item): boolean {
    return item.isAttachment()
        && SNAPSHOT_CONTENT_TYPES.includes((item.attachmentContentType || '').toLowerCase());
}
