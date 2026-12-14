import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { isImportItemAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { logger } from '@beaver/agent-core/platform/logger';
import { filterDocumentAttachments } from '../../../../../src/utils/attachmentFiles';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { canOpenCheckWindow } from '../../../../../src/services/pdfRecovery/checkWindow';
import {
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryJobSnapshot,
    type PdfRecoverySiteCopy,
} from '../../../../../src/services/pdfRecovery/service';
import { mayRecoverOaStatus, recoverableImportCopies } from '../../../../../src/services/pdfRecovery/sites';
import { itemDoi } from '../../../../../src/services/pdfRecovery/itemPage';
import { LIBRARY_TARGET_ID } from '../../../../../src/services/pdfRecovery/library/link';
import { libraryAttemptEnded, LIBRARY_FALLBACK_NAME, type LibraryAccessSnapshot } from '../../../../../src/services/pdfRecovery/library/types';
import { useLibraryAccess } from './useLibraryAccess';
import { getTasksForItem, subscribeToTasks } from '../../../../runtime/backgroundTasks';
import { useItemsRevision } from '../importCard/useItemsRevision';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import { searchableLibraryIdsAtom } from '../../../../atoms/profile';
import { usePreference } from '../../../../hooks/usePreference';
import { getPref } from '../../../../../src/utils/prefs';
import { pdfRecoveryCardModel, type PdfRecoveryCardModel, type PdfRecoveryPaper } from './pdfRecoveryCardModel';

/**
 * An item an answer imported whose PDF its site's check may have stopped:
 * the first recovery site to get it from, and the sites to try after it.
 */
export interface RecoveryCandidate extends PdfRecoverySiteCopy {
    actionId: string;
    publisherHost?: string | null;
    libraryRef?: string | null;
    libraryId?: number | null;
    itemKey: string;
    fallbacks?: PdfRecoverySiteCopy[];
}

export interface PdfRecoveryCardData {
    /** The card's key, which keys its recovery job: the answer's first run id. */
    cardKey: string;
    /** The tray's PDFs and job; null when only `connectLibrary` has something to say. */
    model: PdfRecoveryCardModel | null;
    /**
     * With no library set up: how many imported papers still lack a PDF that
     * a university library might give (a DOI, no free copy on a recovery
     * site), for the card's "Connect your library" line. 0 once it was dismissed.
     */
    connectLibrary: number;
    /** The connected library's name, as the card's rows say it. */
    libraryName: string;
    linkDisabled: boolean;
    vpn: boolean;
    needsSignIn: boolean;
}

const isLibraryPaper = (paper: { siteHost: string }) => paper.siteHost === LIBRARY_TARGET_ID;

/** A work's open-access status: as its PDF fetch had it, else as proposed. */
function importOaStatus(action: AgentAction): string | null | undefined {
    if (!isImportItemAgentAction(action)) return undefined;
    return action.result_data?.oa_status ?? action.proposed_data.oa_status;
}

/**
 * The answer's imports a recovery site's check may have stopped: applied,
 * free on a tested site (open access, or green on a repository site), in the
 * answer's order. With a library connected, every other applied import is a
 * library candidate (`siteHost` `library`). From the run history only;
 * whether each one still lacks a PDF, and has a DOI, is a local question,
 * asked by `describePapers`.
 */
export function recoveryCandidates(
    actions: AgentAction[],
    /** The site that stopped an item's download this session, before the thread reloads with `blocked_host`. */
    blockedThisSession: (libraryId: number, itemKey: string) => string | undefined = () => undefined,
    libraryConnected = false,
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
        // The publisher's site first, then the repositories holding a free copy.
        const copies = recoverableImportCopies({
            oa_status: importOaStatus(action),
            publisher_host: action.proposed_data.publisher_host,
            blocked_host: blockedHost,
            pdf_candidates: action.proposed_data.pdf_candidates,
        }).map(({ site, pageUrl, version }): PdfRecoverySiteCopy => ({ siteHost: site.host, pageUrl, version }));
        if (copies.length === 0 && libraryConnected) copies.push({ siteHost: LIBRARY_TARGET_ID });
        if (copies.length === 0 || !result?.zotero_key) continue;
        const [first, ...fallbacks] = copies;
        candidates.push({
            actionId: action.id,
            publisherHost: action.proposed_data.publisher_host,
            libraryRef: result.library_ref ?? action.proposed_data.library_ref,
            libraryId: result.library_id ?? action.proposed_data.library_id,
            itemKey: result.zotero_key,
            ...first,
            fallbacks: fallbacks.length > 0 ? fallbacks : undefined,
        });
    }
    return candidates;
}

/** The site that stopped an item's download this session, as the recovery service recorded it. */
const blockedThisSession = (libraryId: number, itemKey: string) => Zotero.Beaver.pdfRecovery?.blockedHost(libraryId, itemKey);

/** Whether Beaver may save a file into the library: searchable for this account, and writable. */
function libraryAcceptsFiles(libraryId: number): boolean {
    const library = Zotero.Libraries.get(libraryId);
    return !!Zotero.Beaver.libraryScopeInitialized
        && !!Zotero.Beaver.searchableLibraryIds?.includes(libraryId)
        && !!library && library.editable && library.filesEditable !== false;
}

/**
 * The candidates as the Zotero library has them now. Items that are gone are
 * left out, and so are library candidates without a DOI; the rest say
 * whether they have a PDF and whether the card offers to get one, which it
 * never does in a library Beaver may not write. Such an item is still
 * described: the import card shows what it has.
 */
async function describePapers(candidates: RecoveryCandidate[]): Promise<PdfRecoveryPaper[]> {
    const papers: PdfRecoveryPaper[] = [];
    for (const candidate of candidates) {
        const libraryId = resolveLibraryRef({ library_ref: candidate.libraryRef, library_id: candidate.libraryId });
        if (libraryId == null) continue;
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, candidate.itemKey);
        if (!item || item.deleted || !item.isRegularItem()) continue;
        const viaLibrary = candidate.siteHost === LIBRARY_TARGET_ID;
        const checkedAt = Date.now();
        await Zotero.Items.loadDataTypes([item], viaLibrary ? ['childItems', 'itemData'] : ['childItems']);
        if (viaLibrary && !itemDoi(item)) continue;
        const hasPdf = (await filterDocumentAttachments(item.getAttachments())).length > 0;
        const fetching = getTasksForItem(libraryId, candidate.itemKey)
            .some((task) => task.type === 'pdf_fetch' && (task.status === 'pending' || task.status === 'running'));
        papers.push({
            actionId: candidate.actionId,
            publisherHost: candidate.publisherHost,
            libraryId,
            itemKey: candidate.itemKey,
            siteHost: candidate.siteHost,
            pageUrl: candidate.pageUrl,
            version: candidate.version,
            fallbacks: candidate.fallbacks,
            needsPdf: !hasPdf && !fetching && libraryAcceptsFiles(libraryId),
            checkedAt,
            hasPdf,
        });
    }
    return papers;
}

/**
 * Where each library paper's attempt stands this session, from the user's
 * library's snapshot: the card no longer offers one the library gave nothing
 * or whose daily limit was reached.
 */
function withLibrary(papers: PdfRecoveryPaper[], library: LibraryAccessSnapshot): PdfRecoveryPaper[] {
    return papers.map((paper) => {
        // Without a connected library its papers are only prospects for connecting one: no attempts, no limit.
        if (paper.siteHost !== LIBRARY_TARGET_ID || !library.connected) return paper;
        const key = `${paper.libraryId}-${paper.itemKey}`;
        const recorded = library.outcomes[key];
        // The daily limit stops only a paper Beaver would otherwise get: not one in a library it may not write.
        const ended = libraryAttemptEnded(recorded, library.details[key]);
        const limited = library.dailyLimitReached && paper.needsPdf && !ended;
        return {
            ...paper,
            needsPdf: paper.needsPdf && !ended && !limited,
            library: {
                outcome: limited ? 'daily_limit' : recorded,
                detail: library.details[key],
                waiting: library.waiting.includes(key) || library.running === key,
            },
        };
    });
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
export function useRecoveryPapers(
    actions: AgentAction[],
    /**
     * Without a library connected, list the papers a library might give too,
     * for the import card's "Connect your library" line, until it is dismissed.
     */
    { libraryProspects = false }: { libraryProspects?: boolean } = {},
): PdfRecoveryPaper[] | null {
    // A download that fails this session can make an import a candidate:
    // re-derive when one of the answer's open-access imports finishes fetching,
    // and once on subscribing, in case one finished before.
    const [fetchesSettled, setFetchesSettled] = useState(0);
    const library = useLibraryAccess();
    // Read only by the import card, which shows the line.
    const [promptDismissed] = usePreference(() => libraryProspects && getPref('libraryAccessPromptDismissed') === true);
    // Library papers: through the connected library or the user's VPN, or as prospects for connecting one.
    const libraryConnected = library.connected || library.kind === 'vpn' || (libraryProspects && (!promptDismissed || library.connectOutcome === 'not_enabled'));
    const watchedKeys = useMemo(() => new Set(actions.flatMap((action) => (
        isImportItemAgentAction(action) && action.status === 'applied' && action.result_data?.zotero_key
        && (libraryConnected || mayRecoverOaStatus(importOaStatus(action)))
            ? [action.result_data.zotero_key]
            : []
    ))), [actions, libraryConnected]);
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
        () => (canOpenCheckWindow() ? recoveryCandidates(actions, blockedThisSession, libraryConnected) : []),
        // `fetchesSettled`: re-read the session's blocked downloads when a fetch settles.
        [actions, fetchesSettled, libraryConnected],
    );
    // Kept identical while nothing changed, so a settled fetch does not re-read the library.
    const signature = JSON.stringify(derived);
    const candidates = useMemo(() => derived, [signature]);
    const [papers, setPapers] = useState<PdfRecoveryPaper[]>([]);
    // A library leaving or rejoining the searchable scope changes which papers qualify.
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    // Re-read the library when a candidate or one of its attachments changes,
    // or a PDF download for a candidate settles.
    const keys = useMemo(() => candidates.map((candidate) => candidate.itemKey), [candidates]);
    const revision = useItemsRevision(keys);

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

    // The library's queue and outcomes change often: they need no new look at Zotero.
    const withAttempts = useMemo(() => withLibrary(papers, library), [papers, library]);
    return candidates.length === 0 ? null : withAttempts;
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
    const { name: libraryName, state: libraryState, connected, kind, connectOutcome } = useLibraryAccess();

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
        if (!key || !papers) return null;
        const name = libraryName ?? LIBRARY_FALLBACK_NAME;
        const vpn = kind === 'vpn';
        const library = { name, state: libraryState, vpn };
        // Without a library set up, its papers are only prospects (`useRecoveryPapers`
        // lists them until the line is dismissed): the card offers none of them.
        const offered = connected || vpn ? papers : papers.filter((paper) => !isLibraryPaper(paper));
        const connectLibrary = connected || vpn ? 0 : papers.filter((paper) => isLibraryPaper(paper) && paper.needsPdf).length;
        const model = pdfRecoveryCardModel(offered, job, library);
        return model || connectLibrary > 0 ? {
            cardKey: key, model, connectLibrary, libraryName: name,
            linkDisabled: connectOutcome === 'not_enabled', vpn, needsSignIn: connected && libraryState !== 'live',
        } : null;
    }, [key, papers, job, libraryName, libraryState, connected, kind, connectOutcome]);
}
