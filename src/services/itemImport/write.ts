/**
 * Writing an approved `import_item` action to the library.
 *
 * The item JSON was resolved before approval; execution writes exactly that.
 * The only network work here is the background attachment (PDF fetch or page
 * snapshot), which never opens a visible window: downloads go through
 * `pdfAttachmentFetch` (`shouldDisplayCaptcha: false`), never `ItemSaver`
 * download mode, `importFromURL` or `addAvailableFile`.
 *
 * Citation-derived actions carry no item yet (`pending_resolution`): they are
 * resolved here, at the user's click, and fail with `already_in_library` if
 * the work is already there — nothing is adopted, so undo can never erase a
 * pre-existing item. A resolved proposal is checked again before it is
 * written, since the work may have been added after it was proposed. An external record among them is first prepared afresh
 * by the backend (`importProposals`); if that fails, the import fails.
 *
 * Files a proposal names (`attachments`) are attached in order
 * (`attachInOrder`) instead of running PDF discovery. A standalone library
 * attachment given as the file is moved under the item, and undo moves it
 * back (`libraryAttachment`).
 *
 * Must run in the plugin realm (through `addon.libraryOperations`).
 */

import { fallbackLookup, type FallbackLookup } from '@beaver/agent-core/types/itemImport';
import type {
    ImportItemProposedData,
    ImportItemResultData,
    ImportItemSpec,
    MovedAttachment,
    ResolvedItem,
    ZoteroItemJson,
} from '@beaver/agent-core/types/itemImport';
import { logger } from '@beaver/agent-core/platform/logger';
import { cancelTasksForItem, generateTaskId, scheduleBackgroundTask } from '../../utils/backgroundTasks';
import { libraryRefForLibraryID, resolveItemReference, resolveLibraryRef, resolveWriteTargetLibrary } from '../../utils/libraryIdentity';
import { loadHiddenBrowserPage } from '../../utils/hiddenBrowser';
import { createProvenanceNote } from '../../utils/noteProvenance';
import { getPref } from '../../utils/prefs';
import type { TimingAccumulator } from '../../utils/timing';
import type { AttachmentResolvedPayload } from '../attachmentResolved';
import { assertLibraryWritable, recheckExistingCollections } from '../collections/collectionMutations';
import { coordinateLibraryMutation } from '../libraryMutations';
import { runCommittedTransaction } from '../committedTransaction';
import { isPdfDocument } from '../../utils/attachmentFiles';
import { findExistingItems, WEB_CONTENT_ITEM_TYPES } from './duplicates';
import { ImportItemError } from './errors';
import { filterPdfAttachments, schedulePdfFetchTask } from './pdfFetch';
import { scheduleAttachInOrderTask } from './attachInOrder';
import { fetchImportProposal } from './importProposals';
import type { PdfCandidate } from '@beaver/agent-core/types/agentActions/items';
import { BEAVER_PROVENANCE_MARKER, stampBeaverProvenanceExtra } from './provenance';
import { urlNamesPdf } from '@beaver/agent-core/identity/webPages';
import { webPageId } from '@beaver/agent-core/citations/externalRecords';
import { findStandaloneAttachment, moveUnderParent, restoreStandaloneAndErase } from './libraryAttachment';
import { locateImportFile, type LocatedFile } from './recognizeFile';
import { resolveImportItems } from './resolve';
import { checkUrlAllowed, createGuardedBrowser, landedOnBlockedHost } from './resolveUrl';
import { isApiAvailable, loadWebTranslationModules, looksLikeApiDrift, markApiUnavailable, withTimeout } from './zoteroApis';

export interface WriteImportOptions {
    /** Explicit target library (citation clicks use the UI context). Overrides the action's library. */
    libraryId?: number;
    /** Extra collection from the UI context (citation clicks). */
    collectionId?: number | null;
    actionId?: string;
    runId?: string;
    threadId?: string | null;
    onAttachmentResolved?: (payload: AttachmentResolvedPayload) => void;
    /** Checkpoint before irreversible work (execute deadline, account change). */
    assertCurrent?: () => void;
    timing?: TimingAccumulator;
}

export { ImportItemError };

const SNAPSHOT_BUDGET_MS = 60_000;
const MODEL_METADATA_LINE = 'Beaver Metadata: written by Beaver from the conversation';
/** A record with no identifier or URL to look up (e.g. a trial registration) is its own metadata. */
const RECORD_METADATA_LINE = 'Beaver Metadata: search-result metadata';
/** A PDF link the user gave, not identified: an item named after the file. */
const FILE_NAME_METADATA_LINE = 'Beaver Metadata: named after the file';
const FALLBACK_REASON: Record<FallbackLookup, string> = {
    identifier: 'identifier lookup failed',
    page: 'page could not be loaded',
    pdf_download: 'PDF could not be downloaded',
    pdf: 'PDF could not be identified',
};

/** The Extra line naming where unchecked metadata came from, or undefined for checked metadata. */
function metadataSourceLine(method: string | undefined, lookup: FallbackLookup | null, fromLink: boolean): string | undefined {
    if (method === 'model_metadata') return MODEL_METADATA_LINE;
    if (method !== 'fallback_metadata') return undefined;
    const line = fromLink ? FILE_NAME_METADATA_LINE : RECORD_METADATA_LINE;
    return lookup ? `${line} (${FALLBACK_REASON[lookup]})` : line;
}

function track<T>(timing: TimingAccumulator | undefined, name: string, fn: () => Promise<T>): Promise<T> {
    return timing ? timing.track(name, fn) : fn();
}

function assertWriteAccess(libraryId: number): void {
    if (!Zotero.Beaver?.libraryScopeInitialized || !Zotero.Beaver.searchableLibraryIds?.includes(libraryId)) {
        throw new ImportItemError('library_not_searchable', 'The target library is excluded from Beaver or unavailable.');
    }
    const library = Zotero.Libraries.get(libraryId);
    if (!library || !library.editable) {
        throw new ImportItemError('library_not_editable', 'The target library is read-only.');
    }
}

function targetLibrary(data: ImportItemProposedData, options: WriteImportOptions): number {
    if (options.libraryId !== undefined) return options.libraryId;
    const resolution = resolveWriteTargetLibrary(data);
    if (!resolution.ok) throw new ImportItemError(resolution.code, resolution.message);
    return resolution.libraryID;
}

/** Resolve a citation-derived action at apply time. */
async function resolvePending(data: ImportItemProposedData, libraryID: number, threadId?: string | null) {
    const pending = data.pending_resolution;
    const spec: ImportItemSpec = {
        key: data.source?.input || 'citation',
        source: data.source,
        identifier: pending?.identifier,
        url: pending?.url,
        fallback_item: pending?.fallback_item,
    };
    const [resolved] = await resolveImportItems([spec], { libraryID, deadlineMs: 20_000, threadId });
    // The library may have been excluded during resolution; a duplicate match
    // from it must not be reported.
    assertWriteAccess(libraryID);
    if (!resolved) throw new ImportItemError('resolution_failed', 'The reference could not be resolved.');
    if (resolved.status === 'already_in_library') {
        throw new ImportItemError('already_in_library', 'This work is already in your library.', {
            existing_item: resolved.existing_item,
        });
    }
    if (resolved.status === 'failed' || !resolved.item) {
        throw new ImportItemError(resolved.error?.code ?? 'resolution_failed', resolved.error?.message ?? 'The reference could not be resolved.');
    }
    return resolved;
}

/** Fields an import never sets: Zotero assigns them, or they are saved separately. */
const IMPORT_IGNORED_FIELDS = ['attachments', 'notes', 'dateAdded', 'dateModified', 'seeAlso', 'version', 'id', 'itemID', 'key', 'path'];

/**
 * Tags for the saved JSON. Resolved tags become automatic, as Zotero's
 * translator import makes them (and are dropped when the user turned automatic
 * tags off); the action's tags are manual and replace an automatic tag of the
 * same name, as `item.addTag(name, 0)` would.
 *
 * Names are compared as Zotero stores them (trimmed, NFC-normalized): two
 * entries that differ only before that cleanup would otherwise both reach the
 * save, where the automatic one would overwrite the manual one.
 */
function tagsForSave(resolved: ZoteroItemJson['tags'], manual: string[] | undefined): Array<{ tag: string; type: 0 | 1 }> {
    const tags = new Map<string, 0 | 1>();
    const add = (name: unknown, type: 0 | 1) => {
        if (typeof name !== 'string') return;
        const cleaned = name.trim().normalize();
        if (cleaned) tags.set(cleaned, type);
    };
    if (Zotero.Prefs.get('automaticTags')) {
        for (const entry of resolved ?? []) add(typeof entry === 'string' ? entry : entry?.tag, 1);
    }
    for (const name of manual ?? []) add(name, 0);
    return [...tags].map(([tag, type]) => ({ tag, type }));
}

/**
 * Save item JSON the way Zotero saves a translator result (creators, child
 * notes, automatic tags), attachments ignored, in one transaction that also
 * carries the action's manual tags.
 *
 * The save returns once it has committed, without waiting long for other
 * plugins' Notifier observers (see `runCommittedTransaction`).
 */
async function saveItemJson(
    json: ZoteroItemJson,
    libraryID: number,
    collectionIDs: number[],
    manualTags: string[] | undefined,
    timing: TimingAccumulator | undefined,
): Promise<Zotero.Item> {
    if (json.itemType === 'note' || json.itemType === 'attachment') {
        throw new ImportItemError('invalid_item_type', `Cannot import a standalone ${json.itemType}.`);
    }
    const fields = JSON.parse(JSON.stringify(json)) as ZoteroItemJson;
    const notes = Array.isArray(fields.notes) ? fields.notes : [];
    for (const name of IMPORT_IGNORED_FIELDS) delete fields[name];
    for (const creator of fields.creators ?? []) {
        if (!creator.creatorType) creator.creatorType = 'author';
    }
    if (fields.accessDate === 'CURRENT_TIMESTAMP') fields.accessDate = (Zotero.Date as any).dateToISO(new Date());
    const tags = tagsForSave(fields.tags, manualTags);
    if (tags.length) fields.tags = tags;
    else delete fields.tags;

    return runCommittedTransaction(async () => {
        const item = new Zotero.Item(fields.itemType as any);
        item.libraryID = libraryID;
        item.fromJSON(fields);
        if (collectionIDs.length) item.setCollections(collectionIDs);
        await item.save();
        for (const note of notes) {
            const text = typeof note === 'string' ? note : note?.note;
            if (typeof text !== 'string') continue;
            const child = new Zotero.Item('note');
            child.libraryID = libraryID;
            child.parentID = item.id;
            // eslint-disable-next-line beaver/note-schema -- a translator's own note HTML, saved as Zotero's importer saves it
            child.setNote(text);
            const noteTags = typeof note === 'object' ? tagsForSave((note as { tags?: ZoteroItemJson['tags'] }).tags, undefined) : [];
            if (noteTags.length) child.setTags(noteTags);
            await child.save();
        }
        return item;
    }, { timing, label: 'import_item save' });
}

/** Attach the input file as a child of `parent`, renamed the way Zotero renames on import. */
async function attachFile(parent: Zotero.Item, file: LocatedFile): Promise<Zotero.Item> {
    const attachments = Zotero.Attachments as any;
    const link = file.ref.mode === 'link';
    let fileBaseName: string | false | undefined;
    // Linked originals are never renamed: Beaver does not modify the user's files.
    if (!link && isApiAvailable('attachmentRename')) {
        try {
            if (attachments.shouldAutoRenameFile(false, parent.libraryID) && !parent.numNonHTMLFileAttachments()) {
                fileBaseName = await attachments.getRenamedFileBaseNameIfAllowedType(parent, file.path);
            }
        } catch (error) {
            if (looksLikeApiDrift(error)) markApiUnavailable('attachmentRename', error);
            fileBaseName = undefined;
        }
    }
    if (link) {
        return attachments.linkFromFile({ file: file.path, parentItemID: parent.id });
    }
    return attachments.importFromFile({
        file: file.path,
        libraryID: parent.libraryID,
        parentItemID: parent.id,
        ...(fileBaseName ? { fileBaseName } : {}),
    });
}

/** Erase an item created by an import that failed afterwards, first making a moved attachment standalone again. */
async function cleanupFailedImport(item: Zotero.Item | null, moved?: MovedAttachment): Promise<void> {
    if (!item) return;
    try {
        if (moved) await restoreStandaloneAndErase(item, moved);
        else await item.eraseTx();
    } catch (error) {
        logger(`itemImport/write: failed to clean up ${item.libraryID}-${item.key}: ${error}`, 1);
    }
}

/** An error that carries the `failure_reason` reported for a failed snapshot. */
function snapshotFailure(message: string, failureReason: string): Error {
    return Object.assign(new Error(message), { failureReason });
}

/** Capture a snapshot of `url` as a child attachment, in the background. */
function scheduleSnapshotTask(libraryId: number, itemKey: string, url: string, options: WriteImportOptions): void {
    const generation = Zotero.Beaver.account?.getGeneration();
    const assertAccess = () => {
        const library = Zotero.Libraries.get(libraryId);
        if (generation !== Zotero.Beaver.account?.getGeneration()) throw new Error('Account changed');
        if (!Zotero.Beaver.libraryScopeInitialized || !Zotero.Beaver.searchableLibraryIds?.includes(libraryId)
            || !library || !library.editable || library.filesEditable === false) {
            throw new Error('Library is excluded or unavailable');
        }
    };

    scheduleBackgroundTask(generateTaskId('snapshot', libraryId, itemKey), 'snapshot', async (signal: AbortSignal) => {
        const startedAt = Date.now();
        let snapshot: Zotero.Item | null = null;
        let browser: any = null;
        let release: () => void = () => {};
        let blocked: () => boolean = () => false;
        let failureReason = 'error';
        try {
            assertAccess();
            const allowed = await checkUrlAllowed(url);
            if (!allowed.ok) throw snapshotFailure(allowed.message, 'url_blocked');
            const modules = loadWebTranslationModules();
            if (!modules) throw new Error('Hidden browser unavailable');
            // Only loading is bounded: once the capture is saving, it settles on its own.
            let abandoned = false;
            await withTimeout((async () => {
                const guarded = await createGuardedBrowser(modules.HiddenBrowser);
                if (abandoned) {
                    guarded.release();
                    try { guarded.browser.destroy(); } catch { /* already destroyed */ }
                    return;
                }
                ({ browser, release, blocked } = guarded);
                const blockedFailure = () => snapshotFailure('The page reached a private-network address', 'url_blocked');
                // The guard cancels a blocked document, which surfaces as a failed load.
                // `load` returns false when navigation fails and throws on an error status.
                let loaded: boolean;
                try {
                    loaded = await loadHiddenBrowserPage(browser, url, { requireSuccessfulStatus: true });
                } catch (error) {
                    if (blocked()) throw blockedFailure();
                    throw snapshotFailure(`Page did not load: ${(error as any)?.message ?? error}`, 'page_load_failed');
                }
                if (blocked()) throw blockedFailure();
                if (!loaded) throw snapshotFailure('Page did not load', 'page_load_failed');
                if (landedOnBlockedHost(browser)) throw blockedFailure();
            })(), SNAPSHOT_BUDGET_MS, 'Loading the page for its snapshot').catch((error) => {
                abandoned = true;
                throw error;
            });
            if (!signal.aborted) {
                snapshot = await coordinateLibraryMutation(async () => {
                    assertAccess();
                    if (signal.aborted) return null;
                    const parent = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, itemKey);
                    if (!parent || parent.deleted) throw new Error('Snapshot parent item is unavailable');
                    return (Zotero.Attachments as any).importFromDocument({ browser, parentItemID: parent.id });
                }, { signal, assertCurrent: assertAccess });
            }
        } catch (error) {
            failureReason = (error as any)?.failureReason ?? ((error as any)?.code === 'timeout' ? 'timeout' : 'error');
            if (looksLikeApiDrift(error)) markApiUnavailable('importFromDocument', error);
            logger(`itemImport/write: snapshot of ${url} for ${itemKey} failed: ${error}`, 1);
        } finally {
            release();
            try { browser?.destroy(); } catch { /* already destroyed */ }
            if (!signal.aborted && generation === Zotero.Beaver.account?.getGeneration()
                && Zotero.Beaver.searchableLibraryIds?.includes(libraryId)) {
                const captured = snapshot as Zotero.Item | null;
                options.onAttachmentResolved?.({
                    threadId: options.threadId ?? undefined,
                    actionId: options.actionId,
                    libraryId,
                    zoteroKey: itemKey,
                    attachmentStatus: captured ? 'available' : 'failed',
                    attachmentKey: captured ? `${libraryId}-${captured.key}` : undefined,
                    accessMethod: captured ? 'snapshot' : undefined,
                    elapsedMs: Date.now() - startedAt,
                    failureReason: captured ? undefined : failureReason,
                });
            }
        }
    }, { itemKey, libraryId, progressMessage: 'Saving snapshot...' });
}

function resultFor(
    item: Zotero.Item,
    collections: { memberships: ReturnType<typeof recheckExistingCollections>; skipped: string[] },
    status: ImportItemResultData['attachment_status'],
    attachment?: Zotero.Item | null,
    fileAttachment?: Zotero.Item | null,
): ImportItemResultData {
    const libraryId = item.libraryID;
    const { memberships, skipped } = collections;
    return {
        library_id: libraryId,
        zotero_key: item.key,
        library_ref: libraryRefForLibraryID(libraryId) ?? undefined,
        collection_ids: memberships.map((entry) => entry.collectionId),
        collection_keys: memberships.map((entry) => entry.key),
        ...(skipped.length ? { skipped_collections: skipped } : {}),
        attachment_status: status,
        ...(attachment ? { attachment_key: `${libraryId}-${attachment.key}` } : {}),
        ...(fileAttachment ? { file_attachment_key: `${libraryId}-${fileAttachment.key}` } : {}),
    };
}

/** Extra with Beaver's provenance line and, for unchecked metadata, its source line. */
function withProvenanceLines(extra: string, sourceLine: string | undefined): string {
    const lines = extra ? [extra] : [];
    if (!extra.includes(BEAVER_PROVENANCE_MARKER)) lines.push(`${BEAVER_PROVENANCE_MARKER}: ${new Date().toISOString().slice(0, 10)}`);
    if (sourceLine && !extra.includes(sourceLine)) lines.push(sourceLine);
    return lines.join('\n');
}

/**
 * Restore Beaver's provenance and metadata-source stamp if the saved item lacks
 * them, and add the optional provenance note. Both are already in the first
 * save, so the stamp normally saves nothing.
 */
async function finishItem(item: Zotero.Item, sourceLine: string | undefined, options: WriteImportOptions): Promise<void> {
    if (item.isAttachment()) return;
    let needsSave = stampBeaverProvenanceExtra(item);
    const extra = (item.getField('extra') as string) || '';
    if (sourceLine && !extra.includes(sourceLine)) {
        item.setField('extra', extra ? `${extra}\n${sourceLine}` : sourceLine);
        needsSave = true;
    }
    if (needsSave) {
        await runCommittedTransaction(() => item.save(), { timing: options.timing, label: 'import_item stamp' });
    }
    if (getPref('addBeaverProvenanceNote') === true) {
        await createProvenanceNote(
            { library_id: item.libraryID, zotero_key: item.key, library_ref: libraryRefForLibraryID(item.libraryID) ?? undefined },
            { threadId: options.threadId ?? undefined, runId: options.runId },
            (note) => runCommittedTransaction(() => note.save(), { timing: options.timing, label: 'import_item provenance note' }),
        );
    }
}

/**
 * An external record without an approved item (a citation's Import, or a
 * result row's): prepared by the backend when the user clicks.
 */
function isUnresolvedExternal(data: ImportItemProposedData): boolean {
    return !data.item && data.source?.kind === 'external' && !!data.source.external_id;
}

/** A fresh proposal, written to the action's library, collections and tags. */
function withActionTarget(fresh: ImportItemProposedData, action: ImportItemProposedData): ImportItemProposedData {
    return {
        ...fresh,
        library_id: action.library_id,
        library_ref: action.library_ref,
        library_name: action.library_name,
        collection_keys: action.collection_keys,
        collection_ids: action.collection_ids,
        tags: action.tags,
    };
}

/**
 * Whether an import came from a PDF link (a web page's, or one the user gave):
 * resolution downloaded and identified the file (`pdfLinkImport`), or kept the
 * search result after trying, or the backend named the link as the page's PDF
 * (`access_method: "web"`). Its PDF is then fetched only under the
 * private-network guard.
 */
function isPdfLinkImport(
    plan: ImportItemProposedData,
    method: string | undefined,
    warnings: string[] | undefined,
    candidates: PdfCandidate[] | undefined,
): boolean {
    const source = plan.source;
    if (!webPageId(source?.external_id) && source?.kind !== 'url') return false;
    const lookup = fallbackLookup(warnings);
    return method === 'recognizer' || lookup === 'pdf' || lookup === 'pdf_download'
        || (candidates ?? []).some((candidate) => candidate.access_method === 'web');
}

/** PDF links a translator returned, as download candidates. */
function translatorPdfCandidates(attachments: ResolvedItem['attachment_urls']): PdfCandidate[] {
    return (attachments ?? [])
        .filter((attachment) => !attachment.snapshot && ((attachment.mime_type ?? '').toLowerCase() === 'application/pdf'
            || /\.pdf($|[?#])/i.test(attachment.url)))
        .map((attachment) => ({ url: attachment.url, access_method: 'translator' }));
}

/** Candidate lists joined in order, each URL once. */
function mergePdfCandidates(...groups: Array<PdfCandidate[] | undefined>): PdfCandidate[] {
    const seen = new Set<string>();
    const merged: PdfCandidate[] = [];
    for (const candidate of groups.flatMap((group) => group ?? [])) {
        const key = candidate.url || candidate.page_url || '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(candidate);
    }
    return merged;
}

/** Write one approved `import_item` action. */
export async function writeImportItem(data: ImportItemProposedData, options: WriteImportOptions = {}): Promise<ImportItemResultData> {
    if (!data || !data.source) throw new ImportItemError('missing_item_data', 'No item data provided.');
    const libraryID = targetLibrary(data, options);
    assertWriteAccess(libraryID);
    assertLibraryWritable(libraryID);
    const requested = data.collection_ids ?? data.collection_keys ?? [];
    // A collection deleted after approval is skipped and reported; the item is still created.
    const memberships = recheckExistingCollections(requested, libraryID);
    const skipped = requested.filter((input) => !memberships.some((entry) => entry.collectionId === input || entry.key === input));
    const collections = { memberships, skipped };
    const collectionIDs = memberships.map((entry) => entry.collection.id);
    if (options.collectionId != null && !collectionIDs.includes(options.collectionId)) {
        const contextCollection = Zotero.Collections.get(options.collectionId);
        if (contextCollection && contextCollection.libraryID === libraryID) collectionIDs.push(options.collectionId);
    }

    let file: LocatedFile | undefined;
    let standalone: Zotero.Item | undefined;
    if (data.file?.attachment) {
        const found = await findStandaloneAttachment(data.file, libraryID);
        if (!found.ok) throw new ImportItemError(found.code, found.message);
        standalone = found.item;
    } else if (data.file) {
        const location = await locateImportFile(data.file, { threadId: options.threadId, recheck: true });
        if (!location.ok) throw new ImportItemError(location.code, location.message);
        file = location.file;
        // Zotero supports linked files only in the personal library.
        if (file.ref.mode === 'link' && libraryID !== Zotero.Libraries.userLibraryID) {
            throw new ImportItemError('link_not_supported', 'Linked files can only be added to My Library.');
        }
    }

    let json = data.item;
    let method = data.resolution?.method;
    let warnings = data.warnings;
    // What the item's files come from: the approved proposal, or for an
    // unresolved external record the proposal prepared at this click.
    let plan: ImportItemProposedData = data;
    if (!json && isUnresolvedExternal(data)) {
        const fresh = await track(options.timing, 'proposal_ms', () =>
            fetchImportProposal(data.source.external_id!, data.source.provider));
        options.assertCurrent?.();
        plan = withActionTarget(fresh, data);
        json = plan.item;
    }
    let snapshotUrl = plan.snapshot_url;
    let resolvedNow = false;
    let pdfCandidates = plan.pdf_candidates;
    if (!json && plan.pending_resolution) {
        const resolved = await track(options.timing, 'resolve_ms', () => resolvePending(plan, libraryID, options.threadId));
        resolvedNow = true;
        json = resolved.item;
        method = resolved.method;
        warnings = resolved.warnings;
        snapshotUrl = resolved.snapshot_url;
        // Translator PDF links first, then the record's candidates.
        pdfCandidates = mergePdfCandidates(translatorPdfCandidates(resolved.attachment_urls), plan.pdf_candidates);
    }

    // A proposal was checked for duplicates when it was made, but the work may
    // have been added since (by the user, or by an earlier import). Resolution
    // just checked a citation.
    if (json && !resolvedNow) {
        const existing = (await findExistingItems([{ key: 'item', json }], libraryID)).get('item');
        // A match from a library excluded during the check must not be reported.
        assertWriteAccess(libraryID);
        if (existing) {
            throw new ImportItemError('already_in_library', 'This work is already in your library.', {
                existing_item: {
                    library_id: existing.library_id,
                    zotero_key: existing.zotero_key,
                    ...(existing.library_ref ? { library_ref: existing.library_ref } : {}),
                },
            });
        }
    }

    options.assertCurrent?.();
    // Resolution can take seconds: the library may have been excluded or made
    // read-only meanwhile, so check again right before anything is written.
    assertWriteAccess(libraryID);

    if (!json) throw new ImportItemError('missing_item_data', 'No item data provided.');

    const toSave: ZoteroItemJson = { ...json };
    // An access date the user gave is kept; otherwise web content records when it was saved.
    if ((WEB_CONTENT_ITEM_TYPES.has(json.itemType) || !!snapshotUrl) && !(typeof json.accessDate === 'string' && json.accessDate.trim())) {
        toSave.accessDate = (Zotero.Date as any).dateToISO(new Date());
    }
    // Provenance goes into the first save: other plugins that react to new items
    // (title linters, arXiv helpers) may re-save the item from their own copy,
    // which would drop a stamp added in a second save.
    const source = plan.source;
    // The resolution's own warning names what failed; older proposals carry none.
    const lookupUrl = plan.pending_resolution?.url || source?.url;
    const lookup: FallbackLookup | null = fallbackLookup(warnings)
        ?? (plan.pending_resolution?.identifier || source?.identifier || source?.kind === 'identifier'
            ? 'identifier'
            : lookupUrl || source?.kind === 'url'
                ? (lookupUrl && urlNamesPdf(lookupUrl) ? 'pdf' : 'page')
                : null);
    const sourceLine = metadataSourceLine(method, lookup, source?.kind === 'url');
    toSave.extra = withProvenanceLines(typeof json.extra === 'string' ? json.extra : '', sourceLine);

    const item = await track(options.timing, 'save_ms', () => saveItemJson(toSave, libraryID, collectionIDs, data.tags, options.timing));
    let moved: MovedAttachment | undefined;
    try {
        await finishItem(item, sourceLine, options);

        let fileAttachment: Zotero.Item | null = null;
        if (standalone) {
            // Never move the user's attachment for a stale run or into an excluded library.
            const assertCurrent = () => {
                options.assertCurrent?.();
                assertWriteAccess(libraryID);
            };
            moved = await track(options.timing, 'attach_file_ms', () => moveUnderParent(standalone!, item, { assertCurrent, timing: options.timing }));
            fileAttachment = standalone;
        } else if (file) {
            fileAttachment = await track(options.timing, 'attach_file_ms', () => attachFile(item, file!));
        }

        const pdfs = await filterPdfAttachments(item.getAttachments());
        if (fileAttachment) {
            const primary = pdfs[0] ?? fileAttachment;
            return {
                ...resultFor(item, collections, 'available', primary, fileAttachment),
                ...(moved ? { moved_attachment: moved } : {}),
            };
        }
        if (pdfs.length) return resultFor(item, collections, 'available', pdfs[0]);

        const filesEditable = (Zotero.Libraries.get(libraryID) as any)?.filesEditable !== false;
        // Files the record names are attached exactly, in order; PDF discovery
        // runs only for records that name none.
        const recordFiles = Array.isArray(plan.attachments) ? plan.attachments : null;
        if (recordFiles?.length && filesEditable) {
            scheduleAttachInOrderTask(libraryID, item.key, recordFiles, {
                actionId: options.actionId,
                runId: options.runId,
                threadId: options.threadId ?? undefined,
                onAttachmentResolved: options.onAttachmentResolved,
            });
            return resultFor(item, collections, 'pending');
        }

        // Web content gets a snapshot, following Zotero's own "Take automatic snapshots" setting.
        const snapshotEnabled = !!snapshotUrl && Zotero.Prefs.get('automaticSnapshots') !== false
            && isApiAvailable('importFromDocument') && isApiAvailable('remoteTranslate');
        if (snapshotEnabled) {
            scheduleSnapshotTask(libraryID, item.key, snapshotUrl!, options);
            return resultFor(item, collections, 'pending');
        }
        if (recordFiles) return resultFor(item, collections, 'none');
        // A PDF-link import fetches only under the guard, and always tries its
        // own link (the backend can filter it out as a candidate).
        const guardedOnly = isPdfLinkImport(plan, method, warnings, pdfCandidates);
        const link = plan.pending_resolution?.url || plan.source?.url;
        const candidates = guardedOnly && link
            // First, so a page_url entry for the same address cannot replace it in the merge.
            ? mergePdfCandidates([{ url: link, access_method: 'web' }], pdfCandidates)
            : pdfCandidates;
        // Zotero's own resolvers work from a DOI or URL; with neither and no
        // candidates there is nowhere to look.
        const hasPdfSource = (candidates?.length ?? 0) > 0
            || (typeof json.DOI === 'string' && !!json.DOI.trim())
            || (typeof json.url === 'string' && !!json.url.trim())
            || /(^|\n)\s*DOI:/i.test(typeof json.extra === 'string' ? json.extra : '');
        if (!WEB_CONTENT_ITEM_TYPES.has(json.itemType) && filesEditable && hasPdfSource) {
            schedulePdfFetchTask(libraryID, item.key, {
                pdfCandidates: candidates,
                guardedOnly,
                oaStatus: plan.oa_status,
                actionId: options.actionId,
                runId: options.runId,
                threadId: options.threadId ?? undefined,
                onAttachmentResolved: options.onAttachmentResolved,
            });
            // The status the fetch went by, which the PDF recovery card reads.
            return { ...resultFor(item, collections, 'pending'), ...(plan.oa_status ? { oa_status: plan.oa_status } : {}) };
        }
        return resultFor(item, collections, 'none');
    } catch (error) {
        await cleanupFailedImport(item, moved);
        throw error;
    }
}

/**
 * Undo an applied `import_item` action: erase the created item (and children).
 * A moved attachment is made standalone again first; linked files stay on disk.
 */
export async function undoImportItem(
    result: Pick<ImportItemResultData, 'library_id' | 'library_ref' | 'zotero_key' | 'moved_attachment'> | undefined,
    { movedAttachment = false }: { movedAttachment?: boolean } = {},
): Promise<void> {
    if (!result?.zotero_key) throw new ImportItemError('not_applied', 'Cannot undo: the item was not created.');
    // Erasing the item would delete the attachment moved under it.
    if (movedAttachment && !result.moved_attachment?.zotero_key) {
        throw new ImportItemError('missing_move_record', 'Cannot undo: Beaver no longer knows which attachment was moved under this item.');
    }
    const taskLibraryId = resolveLibraryRef(result);
    if (taskLibraryId) cancelTasksForItem(taskLibraryId, result.zotero_key);
    const resolved = await resolveItemReference(result);
    if (resolved.status !== 'found') {
        logger(`itemImport/write: undo found no item for ${result.library_ref ?? result.library_id}-${result.zotero_key} (${resolved.status})`, 1);
        return;
    }
    assertLibraryWritable(resolved.item.libraryID);
    if (result.moved_attachment) {
        await restoreStandaloneAndErase(resolved.item, result.moved_attachment);
    } else {
        await resolved.item.eraseTx();
    }
}
