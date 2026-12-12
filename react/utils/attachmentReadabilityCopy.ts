import type { ContentKind, OcrReason } from '@beaver/agent-core/extract/document/shared/contentKinds';
import type { ItemValidationState } from '../atoms/itemValidation';

/**
 * Shared, UI-facing copy for attachment readability across every surface that
 * shows it (the item-added toast, item chip popups, and source-button
 * tooltips). Keeping the wording in one place stops the surfaces from drifting.
 *
 * Three kinds of failure are distinguished, because they need different language:
 *  - File problem: this particular file is missing, not downloaded, damaged,
 *    too large or too long. The copy names that problem and never suggests that
 *    Beaver can't read the kind of file.
 *  - Content category: a supported kind Beaver can't read in this form or setup
 *    (scanned or password-protected PDF, image without a vision model). The copy
 *    names the category ("Beaver can't read scanned PDF attachments").
 *  - Unsupported type: a kind Beaver doesn't handle (snapshot, Word, video, …).
 *    The copy says the attachment kind isn't supported, grouped by kind.
 *
 * This module is pure and React-free so it can be reused by any client.
 */

/** Minimal facts needed to describe why an attachment isn't readable. */
export interface AttachmentReadabilityInfo {
    state: ItemValidationState['state'];
    statusCode?: string | null;
    contentKind?: ContentKind;
    pageCount?: number | null;
    /** Blocked for exceeding the page limit, whatever `statusCode` says. */
    pageLimitExceeded?: boolean;
    /** Why a scan (`pdf_needs_ocr`) has no text. */
    ocrReason?: OcrReason | null;
    /** The account's OCR page limit, for a scan's label. */
    ocrMaxPages?: number | null;
    /** True for the item's "best" attachment (usually the main PDF). */
    isPrimary: boolean;
}

/** Plural nouns for unsupported content kinds, used in "Beaver doesn't support …". */
const UNSUPPORTED_KIND_NOUNS: Partial<Record<ContentKind, string>> = {
    snapshot: 'web snapshots',
    linked_url: 'web links',
    word: 'Word documents',
    spreadsheet: 'spreadsheets',
    presentation: 'presentations',
    audio: 'audio files',
    video: 'videos',
    archive: 'archives',
};

/** Kind labels composed into "{Kind} attachments are not supported". */
const UNSUPPORTED_ATTACHMENT_KIND_LABELS: Partial<Record<ContentKind, string>> = {
    snapshot: 'Snapshot',
    linked_url: 'Web link',
    word: 'Word',
    spreadsheet: 'Spreadsheet',
    presentation: 'Presentation',
    audio: 'Audio',
    video: 'Video',
    archive: 'Archive',
};

/**
 * Status codes for a category of file Beaver can't read, rather than a problem
 * with one file, and the kind adjective naming that category.
 */
const CATEGORY_DESCRIPTORS: Readonly<Record<string, string>> = {
    pdf_needs_ocr: 'scanned PDF',
    pdf_encrypted: 'password-protected PDF',
};

/**
 * Second line for a scan OCR can't read but the model can view page by page.
 * Only an OCR-read scan supports sentence-level citations and highlights.
 */
export const SCAN_PAGES_ONLY_DETAIL = "Beaver can view its pages, but can't cite or highlight its text.";

/**
 * A scan's label when OCR gives no text for it. Blocked means the model can't
 * view its pages either; otherwise the label says why OCR doesn't read it.
 */
function scanIssueLabel(info: AttachmentReadabilityInfo): string {
    if (info.state === 'blocked') return 'Scan needs a model with vision';
    switch (info.ocrReason) {
        case 'off':
            return 'Turn on OCR to read this scan';
        case 'too_many_pages':
            return info.ocrMaxPages != null
                ? `Scan is too long for OCR (over ${info.ocrMaxPages} pages)`
                : 'Scan is too long for OCR';
        case 'not_available':
            return "OCR isn't included in your plan";
        case 'failed':
            return "OCR couldn't read this scan";
        default:
            return 'Scanned PDF without a text layer';
    }
}

/** True for a scan OCR can't read whose pages the model can still view. */
export function isPagesOnlyScan(info: AttachmentReadabilityInfo): boolean {
    return info.statusCode === 'pdf_needs_ocr' && info.state === 'unreadable' && !info.pageLimitExceeded;
}

/** The status line's second line for an attachment, if any. */
export function attachmentIssueDetail(info: AttachmentReadabilityInfo): string | undefined {
    return isPagesOnlyScan(info) ? SCAN_PAGES_ONLY_DETAIL : undefined;
}

/** Nouns for a supported kind's file, composed into "{File} isn't available". */
const FILE_NOUNS: Partial<Record<ContentKind, string>> = {
    pdf: 'PDF file',
    epub: 'EPUB file',
    text: 'Text file',
    image: 'Image file',
};

/** Content kinds whose failure is intrinsic to the file type, not the instance. */
const TYPE_PROBLEM_KINDS: ReadonlySet<string> = new Set([
    'snapshot', 'linked_url', 'word', 'spreadsheet', 'presentation', 'audio', 'video', 'archive', 'other',
]);

/** Convert a Jotai validation state into the minimal readability facts. */
export function toReadabilityInfo(validation: ItemValidationState | undefined): AttachmentReadabilityInfo {
    if (!validation || validation.state === 'checking') {
        return { state: 'checking', isPrimary: false };
    }
    return {
        state: validation.state,
        statusCode: validation.statusCode,
        contentKind: validation.contentKind ?? validation.attachmentInfo?.content_kind,
        pageCount: validation.pageCount ?? validation.attachmentInfo?.page_count,
        pageLimitExceeded: validation.pageLimitExceeded,
        ocrReason: validation.attachmentInfo?.ocr_reason,
        ocrMaxPages: validation.ocrMaxPages,
        isPrimary: validation.attachmentInfo?.is_primary ?? false,
    };
}

function isTypeProblem(info: AttachmentReadabilityInfo): boolean {
    return !!info.contentKind && TYPE_PROBLEM_KINDS.has(info.contentKind);
}

/**
 * True when the issue belongs to this file (missing, damaged, too large or too
 * long), not to a kind of file Beaver can't read.
 */
function isFileProblem(info: AttachmentReadabilityInfo): boolean {
    if (info.pageLimitExceeded) return true;
    if (isTypeProblem(info)) return false;
    if (info.statusCode && CATEGORY_DESCRIPTORS[info.statusCode]) return false;
    // An image without a status code is blocked by the model, not the file.
    return !(info.contentKind === 'image' && !info.statusCode);
}

function fileNoun(info: AttachmentReadabilityInfo): string {
    return (info.contentKind && FILE_NOUNS[info.contentKind]) || 'File';
}

function joinOr(parts: string[]): string {
    if (parts.length <= 1) return parts[0] ?? '';
    if (parts.length === 2) return `${parts[0]} or ${parts[1]}`;
    return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

function joinAnd(parts: string[]): string {
    if (parts.length <= 1) return parts[0] ?? '';
    if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function unsupportedKindsLabel(kinds: ContentKind[]): string {
    const nouns = Array.from(new Set(kinds.map((k) => UNSUPPORTED_KIND_NOUNS[k] ?? 'these files')));
    return `Beaver doesn't support ${joinOr(nouns)}`;
}

function unsupportedAttachmentsLabel(issues: AttachmentReadabilityInfo[]): string {
    const labels: string[] = [];
    for (const issue of issues) {
        const kind = issue.contentKind;
        if (!kind) return 'Some attachments are not supported';
        const label = UNSUPPORTED_ATTACHMENT_KIND_LABELS[kind];
        if (!label) return 'Some attachments are not supported';
        if (!labels.includes(label)) labels.push(label);
    }
    return `${joinAnd(labels)} attachments are not supported`;
}

/**
 * Summarize unsupported attachment kinds across a set of attachment results.
 */
export function summarizeUnsupportedAttachments(infos: AttachmentReadabilityInfo[]): string {
    const unsupportedIssues = infos.filter(
        (info) => (info.state === 'unreadable' || info.state === 'blocked') && isTypeProblem(info),
    );
    return unsupportedIssues.length > 0 ? unsupportedAttachmentsLabel(unsupportedIssues) : '';
}

/** Short, human reason a single attachment isn't readable. */
export function attachmentIssueLabel(info: AttachmentReadabilityInfo): string {
    // Checked first: a long scanned PDF keeps `pdf_needs_ocr` but is blocked for length.
    if (info.pageLimitExceeded) {
        const kind = info.contentKind === 'epub' ? 'EPUB' : 'PDF';
        return info.pageCount != null ? `${kind} is too long (${info.pageCount} pages)` : `${kind} is too long`;
    }
    switch (info.statusCode) {
        case 'pdf_needs_ocr':
            return scanIssueLabel(info);
        case 'pdf_encrypted':
            return 'PDF is password-protected';
        case 'pdf_invalid':
        case 'pdf_parser_crash':
        case 'pdf_unreadable':
        case 'pdf_analysis_error':
            return "PDF couldn't be read";
        case 'file_too_large':
            return `${fileNoun(info)} is too large to read`;
        case 'file_not_local':
        case 'file_not_on_server':
            return `${fileNoun(info)} isn't available`;
        case 'file_not_local_remote':
        case 'file_sync_disabled':
        case 'group_file_sync_disabled':
            return `${fileNoun(info)} isn't downloaded`;
        case 'linked_file_missing':
            return 'Linked file is missing';
        case 'download_failed':
            return `${fileNoun(info)} couldn't be downloaded`;
        case 'epub_no_text':
        case 'epub_invalid':
            return "EPUB couldn't be read";
    }

    const kind = info.contentKind;
    if (kind === 'image') {
        return 'Image needs a vision model';
    }
    if (isTypeProblem(info)) {
        return unsupportedKindsLabel([kind!]);
    }
    const noun = kind && FILE_NOUNS[kind];
    return noun ? `${noun} couldn't be read` : "Couldn't be read";
}

/** Kind adjective composed into "Beaver can't read {X} attachments". */
const KIND_DESCRIPTOR: Partial<Record<ContentKind, string>> = {
    pdf: 'PDF',
    epub: 'EPUB',
    text: 'text',
    image: 'image',
    snapshot: 'snapshot',
    linked_url: 'web link',
    word: 'Word',
    spreadsheet: 'spreadsheet',
    presentation: 'presentation',
    audio: 'audio',
    video: 'video',
    archive: 'archive',
};

/**
 * Kind adjective for the readability message ("scanned PDF", "snapshot", …).
 * The kind is qualified ("scanned PDF") only where that both narrows the problem
 * and reads naturally; otherwise it is the plain kind. Empty when unknown.
 */
function attachmentDescriptor(info: AttachmentReadabilityInfo): string {
    return (!info.pageLimitExceeded && info.statusCode && CATEGORY_DESCRIPTORS[info.statusCode])
        || (info.contentKind && KIND_DESCRIPTOR[info.contentKind])
        || '';
}

export interface RegularItemReadabilitySummary {
    /** True when at least one attachment is readable (the item is usable). */
    usable: boolean;
    readableCount: number;
    totalCount: number;
    /**
     * Attachment-scoped headline shown when at least one attachment can't be
     * read, e.g. "Snapshot attachments are not supported", "PDF file isn't
     * available" or "Some scanned PDF attachments can't be read". Empty when
     * every completed attachment is readable, there are no attachments, or
     * validation is still in progress.
     */
    label: string;
    /** Optional second line, e.g. that a scan's pages can still be viewed. */
    detail?: string;
}

/**
 * Summarize a regular item's attachment readability into a single headline.
 *
 * The headline is scoped to attachments, not the item: a regular item stays
 * usable (organize, tag, cite) even when some attachment content can't be read,
 * so this must not read as an item-level failure. It is produced whenever a
 * completed attachment has an issue, grouping unsupported attachment kinds
 * before falling back to readability language for supported kinds. When nothing
 * is readable because of a problem with the file itself, the headline is that
 * file's issue label, so it never claims Beaver can't read the kind of file.
 */
export function summarizeRegularItemReadability(
    infos: AttachmentReadabilityInfo[],
): RegularItemReadabilitySummary {
    const considered = infos.filter((i) => i.state !== 'checking');
    const readableCount = considered.filter((i) => i.state === 'readable').length;
    const issues = considered.filter((i) => i.state === 'unreadable' || i.state === 'blocked');
    const usable = readableCount > 0;
    const totalCount = considered.length;

    let label = '';
    let detail: string | undefined;
    if (issues.length > 0) {
        const unsupportedLabel = summarizeUnsupportedAttachments(issues);
        if (unsupportedLabel && issues.every(isTypeProblem)) {
            return {
                usable,
                readableCount,
                totalCount,
                label: unsupportedLabel,
            };
        }

        const lead = issues.find((i) => i.isPrimary && !isTypeProblem(i))
            ?? issues.find((i) => !isTypeProblem(i))
            ?? issues.find((i) => i.isPrimary)
            ?? issues[0];
        const descriptor = attachmentDescriptor(lead);
        if (usable) {
            label = descriptor
                ? `Some ${descriptor} attachments can't be read`
                : "Some attachments can't be read";
        } else if (isFileProblem(lead) || (lead.statusCode === 'pdf_needs_ocr' && issues.length === 1)) {
            // A lone scan's own label says why OCR doesn't read it and what still works.
            label = attachmentIssueLabel(lead);
            detail = attachmentIssueDetail(lead);
        } else {
            label = descriptor
                ? `Beaver can't read ${descriptor} attachments`
                : "Beaver can't read the attachments";
        }
    }

    return { usable, readableCount, totalCount, label, ...(detail ? { detail } : {}) };
}
