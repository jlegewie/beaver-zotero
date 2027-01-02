import type { PdfEvidence } from '../pdfFetchHistory';
import { attachmentDocumentType } from '../../utils/attachmentFiles';
import { isPdfFetchInProgress } from '../../utils/backgroundTasks';
import { libraryRefForLibraryID } from '../../utils/libraryIdentity';
import { systemDelay } from '../../utils/systemTimers';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { withTimeout } from '../itemImport/zoteroApis';
import type { LibraryPage } from './libraryDiscovery';
import { itemDoi } from './itemPage';
import type { PdfRecoveryItemRef } from './service';

export interface Selection {
    label: string;
    intent: 'single' | 'batch';
    read(generation: number | undefined, signal: AbortSignal): AsyncIterable<Zotero.Item[] | { reason: string; retry?: boolean }>;
}

export interface PaperTarget extends PdfRecoveryItemRef {
    title: string;
    attachmentKey?: string;
}

export interface Paper extends PaperTarget {
    evidence?: PdfEvidence;
    review?: { checked: boolean; reason: string };
    source?: string;
    /** The free search finished before the library step was interrupted. */
    freeResult?: string;
    byline: string;
    doi: string;
    outcome?: string;
}

export interface Discovery {
    page?: LibraryPage;
    papers: Paper[];
    skipped: Map<string, number>;
    skippedItems: (PaperTarget & { reason: string; deleted: boolean })[];
    canRetry: boolean;
}

export const paperTypes = ['journalArticle', 'conferencePaper', 'preprint'];
const chunk = 50;

export function supportedPaper(item: Zotero.Item): boolean {
    return item.isRegularItem() && !item.isFeedItem && paperTypes.includes(item.itemType);
}

export const attached = 'Already attached';
export const unknown = 'Could not check attachments';
export const unavailable = 'No longer available';

export function accessIssue(libraryId: number, generation: number | undefined): string | undefined {
    const account = Zotero.Beaver.account;
    if (!account?.getSnapshot().session || generation !== account.getGeneration()) return 'Sign in to Beaver and try again';
    if (!Zotero.Beaver.libraryScopeInitialized) return 'Zotero libraries are still loading';
    if (!libraryRefForLibraryID(libraryId)) return 'Zotero library unavailable';
    if (!Zotero.Beaver.searchableLibraryIds?.includes(libraryId)) return 'Zotero library excluded';
    try {
        pdfSaveAccessCheck(libraryId)();
    } catch {
        return 'Zotero library is read-only or unavailable';
    }
}

/** A missing local file is still an attachment. Never fetch a second copy for it. */
async function inspect(item: Zotero.Item, generation: number | undefined, hasRoute = false): Promise<Paper | string> {
    const libraryId = item.libraryID;
    const itemKey = item.key;
    const issue = accessIssue(libraryId, generation);
    if (issue) return issue;
    if (item.deleted) return 'In Trash';
    if (!item.isRegularItem() || (!hasRoute && !supportedPaper(item))) return 'Unsupported item type';
    const doi = itemDoi(item);
    if (!hasRoute && !doi) return 'No valid DOI';
    if (isPdfFetchInProgress(libraryId, itemKey) || Zotero.Beaver.pdfRecovery?.recovering(libraryId, itemKey)) return 'Download in progress';
    const ids = item.getAttachments();
    const files = await Zotero.Items.getAsync(ids);
    if (files.length !== ids.length) return unknown;
    for (const file of files) {
        if (!file || !file.isAttachment()) return unknown;
        if (!file.deleted && attachmentDocumentType(file)) return attached;
    }
    const title = String(item.getField('title', false, true) || '').replace(/<[^>]+>/g, '').trim() || doi || 'Untitled paper';
    const year = /\b\d{4}\b/.exec(String(item.getField('date', false, true) || ''))?.[0];
    const byline = [item.getField('firstCreator'), year].filter(Boolean).join(' · ');
    return { libraryId, itemKey, title, byline, doi: doi ?? '' };
}

/** Look up the paper again at each source boundary, including after a queue wait. */
export async function recheck(paper: Paper, generation: number | undefined): Promise<string | undefined> {
    try {
        const read = async () => {
            const issue = accessIssue(paper.libraryId, generation);
            if (issue) return issue;
            const item = await Zotero.Items.getByLibraryAndKeyAsync(paper.libraryId, paper.itemKey);
            if (!item || item.deleted) return unavailable;
            await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems', 'creators']);
            const result = await inspect(item, generation);
            if (typeof result === 'string') return result;
            if (result.doi !== paper.doi) return 'DOI changed';
        };
        return await withTimeout(read(), 15_000, 'Paper');
    } catch {
        return unknown;
    }
}

/** Deduplicate across input groups and check local metadata in bounded batches. */
export async function discover(selection: Selection, generation: number | undefined, signal: AbortSignal, hasRoute = false): Promise<Discovery> {
    const papers: Paper[] = [];
    const skipped = new Map<string, number>();
    const seen = new Set<string>();
    const skippedItems: Discovery['skippedItems'] = [];
    const skip = (reason: string, item?: Zotero.Item) => {
        skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
        // Only read titles from accessible libraries with loaded metadata.
        if (!item || accessIssue(item.libraryID, generation)) return;
        try {
            const title = String(item.getField('title', false, true) || '').replace(/<[^>]+>/g, '').trim();
            skippedItems.push({
                libraryId: item.libraryID, itemKey: item.key, title: title || 'Untitled item', reason, deleted: item.deleted,
            });
        } catch { /* The counted reason is still available. */ }
    };
    async function check(items: Zotero.Item[]) {
        for (let i = 0; i < items.length && !signal.aborted; i += chunk) {
            await systemDelay(0);
            if (signal.aborted) return;
            const batch = items.slice(i, i + chunk).filter(item => {
                const id = `${item.libraryID}-${item.key}`;
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
            });
            try {
                await withTimeout(Zotero.Items.loadDataTypes(batch, ['itemData', 'childItems', 'creators']), 15_000, 'Paper metadata');
                const results = await Promise.all(batch.map(item =>
                    withTimeout(inspect(item, generation, hasRoute), 15_000, 'Paper').catch(() => unknown)));
                for (const [index, result] of results.entries()) {
                    if (typeof result === 'string') skip(result, batch[index]);
                    else papers.push(result);
                }
            } catch {
                for (let j = 0; j < batch.length; j++) skip(unknown);
            }
        }
    }
    let canRetry = false;
    for await (const group of selection.read(generation, signal)) {
        if (signal.aborted) break;
        if (Array.isArray(group)) await check(group);
        else {
            skip(group.reason);
            if (group.retry) canRetry = true;
        }
    }
    return { papers, skipped, skippedItems, canRetry: canRetry || skipped.has(unknown) };
}

/** Reveal the saved attachment or the original paper for an unsuccessful search. */
export async function revealResult(paper: PaperTarget, generation: number | undefined): Promise<boolean> {
    const { attachmentKey, libraryId } = paper;
    const sameAccount = () => generation === Zotero.Beaver.account?.getGeneration();
    if (!sameAccount()) return false;
    try {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, attachmentKey ?? paper.itemKey);
        if (!item || item.deleted || !sameAccount()) return false;
        if (attachmentKey && (!item.isAttachment() || item.parentKey !== paper.itemKey || !attachmentDocumentType(item))) return false;
        const win = Zotero.getMainWindow();
        if (!win?.ZoteroPane) return false;
        if (await win.ZoteroPane.selectItem(item.id) === false) return false;
        win.focus();
        return true;
    } catch {
        return false;
    }
}
