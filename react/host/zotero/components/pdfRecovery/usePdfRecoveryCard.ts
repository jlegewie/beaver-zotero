import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { isImportItemAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { logger } from '@beaver/agent-core/platform/logger';
import { filterPdfAttachments } from '../../../../../src/utils/attachmentFiles';
import { getItemDisplayName } from '../../../../../src/utils/itemDisplayName';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { canOpenCheckWindow } from '../../../../../src/services/pdfRecovery/checkWindow';
import { itemPageUrl } from '../../../../../src/services/pdfRecovery/itemPage';
import {
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryJobSnapshot,
} from '../../../../../src/services/pdfRecovery/service';
import { mayRecoverOaStatus, recoverableImportSite } from '../../../../../src/services/pdfRecovery/sites';
import { getTasksForItem, subscribeToTasks } from '../../../../runtime/backgroundTasks';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import { searchableLibraryIdsAtom } from '../../../../atoms/profile';
import { pdfRecoveryCardModel, type PdfRecoveryCardModel, type PdfRecoveryPaper } from './pdfRecoveryCardModel';

/** An item an answer imported whose PDF its site's check may have stopped. */
export interface RecoveryCandidate {
    libraryRef?: string | null;
    libraryId?: number | null;
    itemKey: string;
    /** The recovery site whose check stopped it: its main host. */
    siteHost: string;
}

export interface PdfRecoveryCardData {
    /** The card's key, which keys its recovery job: the answer's first run id. */
    cardKey: string;
    model: PdfRecoveryCardModel;
}

/** A work's open-access status: as its PDF fetch had it, else as proposed. */
function importOaStatus(action: AgentAction): string | null | undefined {
    if (!isImportItemAgentAction(action)) return undefined;
    return action.result_data?.oa_status ?? action.proposed_data.oa_status;
}

/**
 * The answer's imports a recovery site's check may have stopped: applied,
 * free on a tested site (open access, or green on a repository site), in the
 * answer's order. From the run history only; whether each one still lacks a
 * PDF is a local question, asked by `describePapers`.
 */
export function recoveryCandidates(
    actions: AgentAction[],
    /** The site that stopped an item's download this session, before the thread reloads with `blocked_host`. */
    blockedThisSession: (libraryId: number, itemKey: string) => string | undefined = () => undefined,
): RecoveryCandidate[] {
    const candidates: RecoveryCandidate[] = [];
    for (const action of actions) {
        if (!isImportItemAgentAction(action) || action.status !== 'applied') continue;
        const result = action.result_data;
        const libraryId = result ? resolveLibraryRef({ library_ref: result.library_ref, library_id: result.library_id }) : null;
        // The site the download actually ran into, recorded on the import or,
        // before the thread reloads with it, by this session.
        const blockedHost = result?.blocked_host
            ?? (libraryId != null && result?.zotero_key ? blockedThisSession(libraryId, result.zotero_key) : undefined);
        const site = recoverableImportSite({
            oa_status: importOaStatus(action),
            publisher_host: action.proposed_data.publisher_host,
            blocked_host: blockedHost,
        });
        if (!site || !result?.zotero_key) continue;
        candidates.push({
            libraryRef: result.library_ref ?? action.proposed_data.library_ref,
            libraryId: result.library_id ?? action.proposed_data.library_id,
            itemKey: result.zotero_key,
            siteHost: site.host,
        });
    }
    return candidates;
}

/** The site that stopped an item's download this session, as the recovery service recorded it. */
const blockedThisSession = (libraryId: number, itemKey: string) => Zotero.Beaver.pdfRecovery?.blockedHost(libraryId, itemKey);

/** "Kim et al. 2025 · Energy Reports" */
function paperMeta(item: Zotero.Item): string {
    const venue = (item.getField('publicationTitle') as string) || '';
    return [getItemDisplayName(item), venue].filter(Boolean).join(' · ');
}

/** Whether Beaver may save a file into the library: searchable for this account, and writable. */
function libraryAcceptsFiles(libraryId: number): boolean {
    const library = Zotero.Libraries.get(libraryId);
    return !!Zotero.Beaver.libraryScopeInitialized
        && !!Zotero.Beaver.searchableLibraryIds?.includes(libraryId)
        && !!library && library.editable && library.filesEditable !== false;
}

/**
 * The candidates as the library has them now. Items that are gone are left
 * out; the rest say whether they have a PDF and whether the card offers to
 * get one, which it never does in a library Beaver may not write. Such an
 * item is still described: the import card shows what it has.
 */
async function describePapers(candidates: RecoveryCandidate[]): Promise<PdfRecoveryPaper[]> {
    const papers: PdfRecoveryPaper[] = [];
    for (const candidate of candidates) {
        const libraryId = resolveLibraryRef({ library_ref: candidate.libraryRef, library_id: candidate.libraryId });
        if (libraryId == null) continue;
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, candidate.itemKey);
        if (!item || item.deleted || !item.isRegularItem()) continue;
        await Zotero.Items.loadDataTypes([item], ['itemData', 'creators', 'childItems']);
        const hasPdf = (await filterPdfAttachments(item.getAttachments())).length > 0;
        const fetching = getTasksForItem(libraryId, candidate.itemKey)
            .some((task) => task.type === 'pdf_fetch' && (task.status === 'pending' || task.status === 'running'));
        papers.push({
            libraryId,
            itemKey: candidate.itemKey,
            siteHost: candidate.siteHost,
            title: item.getDisplayTitle() || 'Untitled',
            meta: paperMeta(item),
            pageUrl: itemPageUrl(item) ?? undefined,
            needsPdf: !hasPdf && !fetching && libraryAcceptsFiles(libraryId),
            hasPdf,
        });
    }
    return papers;
}

/**
 * The papers among `actions` whose PDF a recovery site's check stopped, as
 * the library has them now; `needsPdf` marks the ones the card offers. Null
 * when the answer has no such import; empty while the library is being read,
 * or when none of them is left in a library Beaver may write.
 *
 * Derived, never stored: from the import actions in the run history (which
 * carry each work's open-access status and site, or the site a download ran
 * into), the downloads blocked this session, and a look at the library,
 * repeated when the library, its searchable scope or a PDF download changes.
 */
export function useRecoveryPapers(actions: AgentAction[]): PdfRecoveryPaper[] | null {
    // A download that fails this session can make an import a candidate:
    // re-derive when one of the answer's open-access imports finishes fetching,
    // and once on subscribing, in case one finished before.
    const [fetchesSettled, setFetchesSettled] = useState(0);
    const watchedKeys = useMemo(() => new Set(actions.flatMap((action) => (
        isImportItemAgentAction(action) && action.status === 'applied' && action.result_data?.zotero_key
        && mayRecoverOaStatus(importOaStatus(action))
            ? [action.result_data.zotero_key]
            : []
    ))), [actions]);
    useEffect(() => {
        if (watchedKeys.size === 0) return;
        const unsubscribe = subscribeToTasks((task) => {
            if (task.type === 'pdf_fetch' && task.itemKey && watchedKeys.has(task.itemKey)
                && task.status !== 'pending' && task.status !== 'running') {
                setFetchesSettled((value) => value + 1);
            }
        });
        setFetchesSettled((value) => value + 1);
        return unsubscribe;
    }, [watchedKeys]);
    const derived = useMemo(
        () => (canOpenCheckWindow() ? recoveryCandidates(actions, blockedThisSession) : []),
        // `fetchesSettled`: re-read the session's blocked downloads when a fetch settles.
        [actions, fetchesSettled],
    );
    // Kept identical while nothing changed, so a settled fetch does not re-read the library.
    const signature = JSON.stringify(derived);
    const candidates = useMemo(() => derived, [signature]);
    const [papers, setPapers] = useState<PdfRecoveryPaper[]>([]);
    const [revision, setRevision] = useState(0);
    // A library leaving or rejoining the searchable scope changes which papers qualify.
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);

    // Re-read the library when a candidate or one of its attachments changes,
    // or a PDF download for a candidate settles.
    useEffect(() => {
        if (candidates.length === 0) return;
        const keys = new Set(candidates.map((candidate) => candidate.itemKey));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = () => {
            clearTimeout(timer);
            timer = setTimeout(() => setRevision((value) => value + 1), 250);
        };
        const concerns = (id: number, extra?: { key?: string }): boolean => {
            const item = Zotero.Items.get(id) as Zotero.Item | false;
            // A deleted item is gone from the cache; its key is in the event data.
            if (!item) return !!extra?.key && keys.has(extra.key);
            if (keys.has(item.key)) return true;
            const parent = item.parentItemID ? Zotero.Items.get(item.parentItemID) as Zotero.Item | false : false;
            return !!parent && keys.has(parent.key);
        };
        const observer = Zotero.Notifier.registerObserver(
            {
                // `refresh` included: erasing an attachment refreshes its parent.
                notify: (_event: string, _type: string, ids: Array<number | string>, extraData: Record<string, any>) => {
                    if (ids.some((id) => concerns(Number(id), extraData?.[id]))) changed();
                },
            },
            ['item'],
            'beaver-pdf-recovery',
        );
        const unsubscribeTasks = subscribeToTasks((task) => {
            if (task.type === 'pdf_fetch' && task.itemKey && keys.has(task.itemKey)) changed();
        });
        return () => {
            clearTimeout(timer);
            Zotero.Notifier.unregisterObserver(observer);
            unsubscribeTasks();
        };
    }, [candidates]);

    useEffect(() => {
        if (candidates.length === 0) {
            setPapers([]);
            return;
        }
        let cancelled = false;
        describePapers(candidates)
            .then((described) => { if (!cancelled) setPapers(described); })
            .catch((error) => logger(`useRecoveryPapers: ${error}`, 2));
        return () => { cancelled = true; };
    }, [candidates, revision, searchableLibraryIds]);

    return candidates.length === 0 ? null : papers;
}

/**
 * Everything the PDF recovery card under an answer needs: its papers, from
 * every site whose check stopped one (`useRecoveryPapers`), and the job
 * getting them, if one ran this session, as the card's model. Null when the
 * card has nothing to show. A reopened thread shows the card exactly while
 * one of its papers still lacks its PDF.
 *
 * @param key The answer's first run id, which keys its recovery job.
 * @param papers The answer's `useRecoveryPapers`.
 */
export function usePdfRecoveryCard(key: string | undefined, papers: PdfRecoveryPaper[] | null): PdfRecoveryCardData | null {
    const [job, setJob] = useState<PdfRecoveryJobSnapshot | null>(null);
    const hasPapers = papers !== null;

    // The job, from the plugin's published snapshots.
    useEffect(() => {
        if (!key || !hasPapers) return;
        setJob(Zotero.Beaver.pdfRecovery?.job(key) ?? null);
        const runtime = tryGetWindowRuntime();
        if (!runtime) return;
        return Zotero.Beaver.runtime.subscribeWindow(runtime, PDF_RECOVERY_CHANGED_EVENT, (snapshot: PdfRecoveryJobSnapshot) => {
            // A PDF the job adds reaches the papers through the library observer.
            if (snapshot?.key === key) setJob(snapshot);
        });
    }, [key, hasPapers]);

    // Null while there is nothing to show, so the answer's review block can tell.
    return useMemo(() => {
        const model = key && papers ? pdfRecoveryCardModel(papers, job) : null;
        return model && key ? { cardKey: key, model } : null;
    }, [key, papers, job]);
}
