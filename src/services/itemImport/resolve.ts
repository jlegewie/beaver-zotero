/**
 * Resolution of import specs to Zotero item JSON, without writing anything.
 *
 * Runs while validating an `import_item` action, before the user is asked, so
 * the approval card shows real metadata, bad ids and dead URLs fail before
 * approval, and duplicates are checked on resolved metadata.
 *
 * Per spec (see `ImportItemSpec`): model metadata wins; else an identifier is
 * translated (falling back to `fallback_item`); else a URL is web-translated
 * — or, when it is a PDF link, downloaded and recognized like an attached file
 * (`pdfLinkImport`); else `fallback_item` is used as-is (a file then attaches
 * to it); else a file is recognized. A file may be a standalone attachment in
 * the target library (`libraryAttachment`), which the write moves under the
 * item. Every result
 * is normalized through `fromJSON`/`toJSON`.
 *
 * Work is bounded: per-kind concurrency, a per-item cap, and the caller's
 * overall deadline. A slow source fails as one `timeout` item; the rest of the
 * batch is returned.
 *
 * Time limits, outermost first:
 * - The backend waits 60 s for the validate response and asks for a 45 s
 *   batch deadline; `validateImportItemsAction` caps it at 55 s, so the plugin
 *   always answers before the backend gives up.
 * - Each item gets `PER_ITEM_MS` for its kind, or whatever is left of the batch
 *   deadline if that is less.
 * - Steps inside an item (the URL's DNS check, page reads, identifier lookups,
 *   file recognition) draw on that same per-item time; they never extend it.
 *
 * Separate limits after approval, outside this budget: resolving a citation
 * import when the user clicks it (20 s) and loading a page for its snapshot
 * (60 s), both in `write.ts`.
 */

import { FALLBACK_WARNINGS, itemJsonPmid } from '@beaver/agent-core/types/itemImport';
import type {
    ImportFileRef,
    ImportItemSpec,
    ResolvedItem,
    ResolutionMethod,
    ZoteroItemJson,
} from '@beaver/agent-core/types/itemImport';
import { logger } from '@beaver/agent-core/platform/logger';
import { findExistingItems, WEB_CONTENT_ITEM_TYPES } from './duplicates';
import { normalizeItemJson } from './itemJson';
import { attachmentImportFile, findStandaloneAttachment } from './libraryAttachment';
import { locateImportFile, recognizeFile, type LocatedFile } from './recognizeFile';
import { translateIdentifier } from './resolveIdentifier';
import { translateUrl, type UrlTranslation } from './resolveUrl';
import { urlNamesPdf } from '@beaver/agent-core/identity/webPages';
import { discardDownloadedFile } from '../pdfAttachmentFetch';
import { downloadPdfLink, keepResolvedPdf, pdfFilename, PDF_MIME } from './pdfLinkImport';

export interface ResolveOptions {
    libraryID: number;
    /** Overall budget for the whole batch. */
    deadlineMs: number;
    /** Path authorization scope. */
    threadId?: string | null;
    /** Skip the duplicate check (callers that run their own). */
    skipDuplicateCheck?: boolean;
}

const PER_ITEM_MS = { identifier: 20_000, url: 20_000, file: 30_000 } as const;
const CONCURRENCY = { identifier: 4, url: 2, file: 2, metadata: 8 } as const;

type Lane = keyof typeof CONCURRENCY;

class Semaphore {
    private active = 0;
    private readonly waiters: Array<() => void> = [];
    constructor(private readonly limit: number) {}
    async run<T>(work: () => Promise<T>): Promise<T> {
        if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiters.push(resolve));
        this.active++;
        try {
            return await work();
        } finally {
            this.active--;
            this.waiters.shift()?.();
        }
    }
}

function laneFor(spec: ImportItemSpec): Lane {
    if (spec.item) return 'metadata';
    if (spec.identifier) return 'identifier';
    // A PDF link is a file download, not a page load.
    if (spec.url) return urlNamesPdf(spec.url) ? 'file' : 'url';
    if (spec.file) return 'file';
    return 'metadata';
}

function failed(key: string, code: string, message: string, extra: Partial<ResolvedItem> = {}): ResolvedItem {
    return { key, status: 'failed', error: { code, message }, ...extra };
}

/** A fallback the model wrote counts as model metadata; a search result's is partial metadata. */
function fallbackMethod(spec: ImportItemSpec): ResolutionMethod {
    return spec.fallback_source === 'model' ? 'model_metadata' : 'fallback_metadata';
}

function fallbackNote(spec: ImportItemSpec): string {
    if (spec.fallback_source === 'model') return 'using the given metadata';
    // A link the user gave has no search result: its fallback is named after the file.
    return spec.source?.kind === 'url' ? 'named after the file' : "using the search result's metadata";
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A trial registration: a report the registry numbered (reportNumber NCT…, institution clinicaltrials.gov). */
function isTrialRecord(json: ZoteroItemJson | undefined): boolean {
    return !!json && json.itemType === 'report' && /^NCT\d{8}$/i.test(String(json.reportNumber ?? '').trim())
        && String(json.institution ?? '').trim().toLowerCase() === 'clinicaltrials.gov';
}

/**
 * Fill gaps in a resolved item from its fallback item (the record the import
 * came from). Fill-only: a value the translator or the model set is never
 * overwritten.
 *
 * - an empty abstract or language takes the fallback's (the language may also
 *   come from the file recognizer);
 * - a book section without author creators takes the fallback's authors;
 * - identity is preserved, so duplicate detection finds the item later: a
 *   missing `PMID:` line in Extra takes the record's PMID, and a trial keeps
 *   the registry URL and report number.
 *
 * The backend's create_items enrichment applies the same rules; both only
 * fill empty fields, so running them twice changes nothing.
 */
export function fillFromFallback(
    item: ZoteroItemJson,
    fallback: ZoteroItemJson | undefined,
    recognizerLanguage?: string,
): void {
    const abstract = text(fallback?.abstractNote);
    if (abstract && !text(item.abstractNote)) item.abstractNote = abstract;

    const language = text(fallback?.language) ?? text(recognizerLanguage);
    if (language && !text(item.language)) item.language = language;

    if (!fallback) return;

    if (item.itemType === 'bookSection') {
        const isAuthor = (creator: { creatorType?: string }) => (creator.creatorType || 'author') === 'author';
        const fallbackAuthors = (fallback.creators ?? []).filter(isAuthor).map((creator) => ({ ...creator }));
        if (!(item.creators ?? []).some(isAuthor) && fallbackAuthors.length) {
            item.creators = [...fallbackAuthors, ...(item.creators ?? [])];
        }
    }

    const pmid = itemJsonPmid(fallback);
    if (pmid && !itemJsonPmid(item)) {
        const extra = text(item.extra);
        item.extra = extra ? `${extra.trimEnd()}\nPMID: ${pmid}` : `PMID: ${pmid}`;
    }

    if (isTrialRecord(fallback)) {
        if (!text(item.url) && text(fallback.url)) item.url = fallback.url;
        if (item.itemType === 'report' && !text(item.reportNumber)) item.reportNumber = fallback.reportNumber;
    }
}

function snapshotUrlFor(item: ZoteroItemJson, pageUrl: string, attachmentUrls: ResolvedItem['attachment_urls']): string | undefined {
    const hasPdf = (attachmentUrls ?? []).some((attachment) =>
        (attachment.mime_type ?? '').toLowerCase() === 'application/pdf' && !attachment.snapshot);
    const hasDoi = typeof item.DOI === 'string' && item.DOI.trim().length > 0;
    return WEB_CONTENT_ITEM_TYPES.has(item.itemType) || (!hasPdf && !hasDoi) ? pageUrl : undefined;
}

interface Resolution {
    item?: ZoteroItemJson;
    method?: ResolutionMethod;
    translator?: string;
    attachment_urls?: ResolvedItem['attachment_urls'];
    snapshot_url?: string;
    recognizer_hints?: ResolvedItem['recognizer_hints'];
    warnings: string[];
}

function normalized(json: Record<string, any>, libraryID: number, method: ResolutionMethod, translator: string | undefined, warnings: string[]): Resolution | { error: { code: string; message: string } } {
    const result = normalizeItemJson(json, libraryID);
    if (!result.ok) return { error: { code: result.code, message: result.message } };
    return { item: result.item, method, translator, warnings: [...warnings, ...result.warnings] };
}

async function resolveOne(
    spec: ImportItemSpec,
    options: ResolveOptions,
    remainingMs: () => number,
): Promise<ResolvedItem> {
    const { libraryID } = options;
    const started = Date.now();
    const budget = (cap: number) => Math.max(0, Math.min(cap, remainingMs()));
    // What is left of this item's own cap, for a second attempt after a first one.
    const itemBudget = (cap: number) => budget(cap - (Date.now() - started));
    if (remainingMs() <= 0) return failed(spec.key, 'timeout', 'The lookup ran out of time before this input was reached.');

    let located: LocatedFile | undefined;
    let fileRef: ImportFileRef | undefined;
    /** Why a library attachment given alone cannot be identified (its file is not here). */
    let unidentifiable: { code: string; message: string } | undefined;
    if (spec.file?.attachment) {
        const found = await findStandaloneAttachment(spec.file, libraryID);
        if (!found.ok) return failed(spec.key, found.code, found.message);
        const attachment = await attachmentImportFile(found.item, found.id);
        fileRef = attachment.ref;
        located = attachment.file ?? undefined;
        unidentifiable = attachment.noFile;
    } else if (spec.file) {
        const location = await locateImportFile(spec.file, { threadId: options.threadId });
        if (!location.ok) return failed(spec.key, location.code, location.message);
        located = location.file;
        fileRef = location.file.ref;
    }

    const warnings: string[] = [];
    let resolution: Resolution | { error: { code: string; message: string } } | null = null;

    if (spec.item) {
        resolution = normalized(spec.item, libraryID, 'model_metadata', undefined, warnings);
    } else if (spec.identifier) {
        const translation = await translateIdentifier(spec.identifier, budget(PER_ITEM_MS.identifier));
        if (translation.ok) {
            resolution = normalized(translation.json, libraryID, 'translator', translation.translator, warnings);
            if ('item' in resolution && resolution.item) {
                resolution.attachment_urls = translation.attachments;
                fillFromFallback(resolution.item, spec.fallback_item);
            }
        } else if (spec.fallback_item) {
            warnings.push(`${FALLBACK_WARNINGS.identifier} (${translation.message}); ${fallbackNote(spec)}`);
            resolution = normalized(spec.fallback_item, libraryID, fallbackMethod(spec), undefined, warnings);
        } else {
            return failed(spec.key, translation.code, translation.message, { file: fileRef });
        }
    } else if (spec.url && urlNamesPdf(spec.url) && !fileRef) {
        // A link whose path names a PDF goes straight to the download.
        resolution = await resolveFromPdfLink(spec, spec.url, libraryID, budget(PER_ITEM_MS.file), warnings, null);
    } else if (spec.url) {
        const translation = await translateUrl(spec.url, budget(PER_ITEM_MS.url));
        if (!translation.ok && translation.code === 'file_download' && !fileRef) {
            // A repository link without `.pdf` (`…/bitstreams/<uuid>/content`) turned out to be a download.
            resolution = await resolveFromPdfLink(spec, spec.url, libraryID, itemBudget(PER_ITEM_MS.file), warnings, translation.message);
        } else if (translation.ok) {
            resolution = fromPageTranslation(translation, spec, libraryID, warnings, !!fileRef);
        } else if (spec.fallback_item) {
            warnings.push(`${FALLBACK_WARNINGS.page} (${translation.message}); ${fallbackNote(spec)}`);
            resolution = normalized(spec.fallback_item, libraryID, fallbackMethod(spec), undefined, warnings);
        } else if (located) {
            // The link did not load, but the file given with it can name the work.
            warnings.push(`${FALLBACK_WARNINGS.page} (${translation.message}); identified from the attached file`);
            resolution = await resolveFromFile(spec, located, libraryID, itemBudget(PER_ITEM_MS.file), warnings);
        } else {
            return failed(spec.key, translation.code, translation.message, { file: fileRef });
        }
    } else if (spec.fallback_item) {
        // A chosen reference without an identifier: its metadata names the work,
        // and an attached file belongs to it rather than being identified anew.
        resolution = normalized(spec.fallback_item, libraryID, fallbackMethod(spec), undefined, warnings);
    } else if (located) {
        resolution = await resolveFromFile(spec, located, libraryID, budget(PER_ITEM_MS.file), warnings);
        if ('item' in resolution && resolution.item) {
            fillFromFallback(resolution.item, undefined, resolution.recognizer_hints?.language);
        }
    } else if (unidentifiable) {
        return failed(spec.key, unidentifiable.code, unidentifiable.message, { file: fileRef });
    } else {
        return failed(spec.key, 'invalid_metadata', 'Nothing to resolve: pass an id, metadata or a file.');
    }

    if ('error' in resolution) return failed(spec.key, resolution.error.code, resolution.error.message, { file: fileRef });
    return {
        key: spec.key,
        status: 'resolved',
        ...(resolution.item ? { item: resolution.item } : {}),
        method: resolution.method,
        ...(resolution.translator ? { translator: resolution.translator } : {}),
        ...(resolution.attachment_urls?.length ? { attachment_urls: resolution.attachment_urls } : {}),
        ...(resolution.snapshot_url ? { snapshot_url: resolution.snapshot_url } : {}),
        ...(resolution.recognizer_hints ? { recognizer_hints: resolution.recognizer_hints } : {}),
        ...(fileRef ? { file: fileRef } : {}),
        ...(resolution.warnings.length ? { warnings: resolution.warnings } : {}),
    };
}

/**
 * Resolve a PDF link like an attached file: download it, identify it with
 * Zotero's recognizer, and keep the download for the write, which attaches it
 * as the item's PDF. Not recognized: the fallback item (the search result),
 * as a document with the downloaded PDF. The download failed: the fallback
 * item alone. A link that names no PDF but serves a page is translated as
 * one. `pageFailure`
 * is why the link did not load as a page, when it was tried as one first.
 */
async function resolveFromPdfLink(
    spec: ImportItemSpec,
    url: string,
    libraryID: number,
    timeoutMs: number,
    warnings: string[],
    pageFailure: string | null,
): Promise<Resolution | { error: { code: string; message: string } }> {
    const deadline = Date.now() + timeoutMs;
    const download = await downloadPdfLink(url, timeoutMs);
    let failure: string;
    if (download.ok) {
        const located: LocatedFile = {
            path: download.file.path,
            filename: download.filename,
            mimeType: PDF_MIME,
            size: download.size,
            ref: { filename: download.filename, mime_type: PDF_MIME, size: download.size },
        };
        let recognized: Resolution | { error: { code: string; message: string } };
        try {
            recognized = await resolveFromFile(spec, located, libraryID, Math.max(1, deadline - Date.now()), warnings);
        } catch (error) {
            await discardDownloadedFile(download.file);
            throw error;
        }
        // Kept either way: the item's PDF candidate is this link.
        keepResolvedPdf(url, download.file);
        if ('item' in recognized && recognized.item) {
            fillFromFallback(recognized.item, spec.fallback_item, recognized.recognizer_hints?.language);
            // The link names the item, so the library check by URL finds it later.
            if (!text(recognized.item.url)) recognized.item.url = url;
            recognized.attachment_urls = [{ url, mime_type: PDF_MIME }];
            return recognized;
        }
        failure = `${FALLBACK_WARNINGS.pdf} (${'error' in recognized ? recognized.error.message : 'no metadata'})`;
    } else if (download.code === 'not_pdf' && pageFailure === null) {
        // The path said PDF, but the server sent a page: translate it as one.
        const translation = await translateUrl(url, Math.max(1, deadline - Date.now()));
        if (translation.ok) return fromPageTranslation(translation, spec, libraryID, warnings, false);
        failure = `${FALLBACK_WARNINGS.page} (${translation.message})`;
    } else {
        failure = `${FALLBACK_WARNINGS.pdf_download} (${download.message})`;
    }
    // The link is a PDF: downloaded, or named one by its path (the page was
    // not loaded) and failing for a reason that may pass. A link that only
    // failed to load as a page is no evidence of a PDF (a page fails the same way).
    const isPdf = download.ok
        || (pageFailure === null && !['url_not_allowed', 'too_large', 'not_pdf', 'not_found'].includes(download.code));
    // A link the user gave has no search result: a PDF is named after its file.
    const fallbackItem = spec.fallback_item
        ?? (isPdf && spec.source?.kind === 'url' ? fileNamedReport(url, download.ok ? download.filename : null) : undefined);
    if (!fallbackItem) {
        const message = download.ok ? `Zotero could not identify ${download.filename}.` : pageFailure ?? download.message;
        return { error: { code: download.ok ? 'unrecognized_file' : download.code, message } };
    }
    warnings.push(`${failure}; ${fallbackNote(spec)}`);
    if (!isPdf) return normalized(fallbackItem, libraryID, fallbackMethod(spec), undefined, warnings);
    // A document with that PDF: the download attached, or the link fetched
    // again under the same guard. Not a web page (a repository link's record says `webpage`).
    const fallback = WEB_CONTENT_ITEM_TYPES.has(fallbackItem.itemType) ? { ...fallbackItem, itemType: 'report' } : fallbackItem;
    const resolution = normalized(fallback, libraryID, fallbackMethod(spec), undefined, warnings);
    if ('item' in resolution) resolution.attachment_urls = [{ url, mime_type: PDF_MIME }];
    return resolution;
}

/** A report named after a PDF's file (`w31161.pdf` → `w31161`), from the download or else the link. */
function fileNamedReport(url: string, filename: string | null): ZoteroItemJson {
    const name = (filename ?? pdfFilename(url, null)).replace(/\.pdf$/i, '').trim();
    let host = '';
    try { host = new URL(url).hostname; } catch { /* the link itself names it */ }
    const title = name && !['document', 'pdf', 'content'].includes(name.toLowerCase()) ? name : host || url;
    return { itemType: 'report', title, url };
}

/** A page Zotero's translators described: its item, the files they found, and its snapshot. */
function fromPageTranslation(
    translation: Extract<UrlTranslation, { ok: true }>,
    spec: ImportItemSpec,
    libraryID: number,
    warnings: string[],
    hasFile: boolean,
): Resolution | { error: { code: string; message: string } } {
    const resolution = normalized(translation.json, libraryID, 'web_translator', translation.translator, warnings);
    if ('item' in resolution && resolution.item) {
        resolution.attachment_urls = translation.attachments;
        resolution.snapshot_url = hasFile ? undefined : snapshotUrlFor(resolution.item, translation.pageUrl, translation.attachments);
        fillFromFallback(resolution.item, spec.fallback_item);
    }
    return resolution;
}

async function resolveFromFile(
    spec: ImportItemSpec,
    file: LocatedFile,
    libraryID: number,
    timeoutMs: number,
    warnings: string[],
): Promise<Resolution | { error: { code: string; message: string } }> {
    // One deadline for the whole file: recognition, then each identifier lookup.
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(0, deadline - Date.now());
    let recognition;
    try {
        recognition = await recognizeFile(file, timeoutMs);
    } catch (error: any) {
        if (error?.code === 'timeout') return { error: { code: 'timeout', message: `Identifying ${file.filename} took too long.` } };
        throw error;
    }
    switch (recognition.kind) {
        case 'error':
            return { error: { code: recognition.code, message: recognition.message } };
        case 'item': {
            const result = normalized(recognition.json, libraryID, 'recognizer', recognition.translator, warnings);
            if ('item' in result) result.recognizer_hints = recognition.hints;
            return result;
        }
        case 'identifiers': {
            for (const identifier of recognition.identifiers) {
                if (left() <= 0) break;
                const translation = await translateIdentifier(identifier, left());
                if (translation.ok) {
                    const result = normalized(translation.json, libraryID, 'recognizer', translation.translator, warnings);
                    if ('item' in result) result.recognizer_hints = recognition.hints;
                    return result;
                }
            }
            if (recognition.titleItem) {
                const result = normalized(recognition.titleItem, libraryID, 'recognizer', 'Zotero recognizer', warnings);
                if ('item' in result) result.recognizer_hints = recognition.hints;
                return result;
            }
            return { error: { code: 'unrecognized_file', message: `Zotero found an identifier in ${file.filename} but could not look it up.` } };
        }
    }
}

/** Resolve every spec (same order as the input). Never writes to the library. */
export async function resolveImportItems(specs: ImportItemSpec[], options: ResolveOptions): Promise<ResolvedItem[]> {
    const started = Date.now();
    const remainingMs = () => options.deadlineMs - (Date.now() - started);
    const lanes: Record<Lane, Semaphore> = {
        identifier: new Semaphore(CONCURRENCY.identifier),
        url: new Semaphore(CONCURRENCY.url),
        file: new Semaphore(CONCURRENCY.file),
        metadata: new Semaphore(CONCURRENCY.metadata),
    };

    const results = await Promise.all(specs.map((spec) => lanes[laneFor(spec)].run(async () => {
        try {
            return await resolveOne(spec, options, remainingMs);
        } catch (error) {
            logger(`itemImport/resolve: ${spec.key} failed: ${error}`, 1);
            return failed(spec.key, 'resolution_failed', `Could not resolve this input: ${error instanceof Error ? error.message : String(error)}`);
        }
    })));

    if (!options.skipDuplicateCheck) {
        const withItems = results
            .filter((result) => result.status === 'resolved' && result.item)
            .map((result) => ({ key: result.key, json: result.item! }));
        const existing = await findExistingItems(withItems, options.libraryID);
        for (const result of results) {
            const match = existing.get(result.key);
            if (!match) continue;
            result.status = 'already_in_library';
            result.existing_item = {
                library_id: match.library_id,
                zotero_key: match.zotero_key,
                ...(match.library_ref ? { library_ref: match.library_ref } : {}),
            };
        }
    }

    logger(`itemImport/resolve: ${specs.length} spec(s) in ${Date.now() - started}ms: `
        + results.map((result) => `${result.key}=${result.status}${result.error ? `(${result.error.code})` : ''}`).join(', '), 2);
    return results;
}
