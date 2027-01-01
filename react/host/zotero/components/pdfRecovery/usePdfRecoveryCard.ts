import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { isImportItemAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ImportedPdfsRead } from '../importCard/useImportedPdfs';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { canOpenCheckWindow } from '../../../../../src/services/pdfRecovery/checkWindow';
import {
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryJobSnapshot,
    type PdfRecoverySiteCopy,
} from '../../../../../src/services/pdfRecovery/service';
import { recoverableImportCopies } from '../../../../../src/services/pdfRecovery/sites';
import { LIBRARY_TARGET_ID } from '../../../../../src/services/pdfRecovery/library/link';
import { libraryAttemptEnded, libraryRuledOut, LIBRARY_FALLBACK_NAME, type LibraryAccessSnapshot } from '../../../../../src/services/pdfRecovery/library/types';
import { useLibraryAccess } from './useLibraryAccess';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import { accountGenerationAtom, searchableLibraryIdsAtom } from '../../../../atoms/profile';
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
    libraryConfigId?: string;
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
function describePapers(candidates: RecoveryCandidate[], read: ImportedPdfsRead | null): PdfRecoveryPaper[] {
    const papers: PdfRecoveryPaper[] = [];
    for (const candidate of candidates) {
        const match = read?.presence.get(candidate.actionId);
        if (!match || typeof match === 'string') continue;
        const libraryId = match.ref.library_id;
        const pdf = read?.byItem.get(`${libraryId}-${candidate.itemKey}`);
        if (!pdf || pdf.problem || (isLibraryPaper(candidate) && !pdf.attachmentId && !pdf.hasDoi)) continue;
        const hasPdf = pdf.attachmentId != null;
        papers.push({
            ...candidate, libraryId, hasPdf, checkedAt: pdf.checkedAt,
            needsPdf: !hasPdf && !pdf.fetching && libraryAcceptsFiles(libraryId),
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
        if (paper.siteHost !== LIBRARY_TARGET_ID || !library.connected || paper.hasPdf) return paper;
        const key = `${paper.libraryId}-${paper.itemKey}`;
        const waiting = library.waiting.includes(key) || library.running === key;
        const recorded = waiting ? undefined : library.outcomes[key];
        // The daily limit stops only a paper Beaver would otherwise get: not one in a library it may not write.
        const ended = libraryAttemptEnded(recorded, library.details[key]);
        const limited = paper.needsPdf && !waiting && library.dailyLimitReached && !ended;
        return {
            ...paper,
            needsPdf: paper.needsPdf && !waiting && !ended && !limited,
            library: {
                outcome: limited ? 'daily_limit' : recorded,
                detail: library.details[key],
                waiting,
            },
        };
    });
}

/**
 * A free-copy paper whose job went on to the library, which ruled it out: shown
 * like any other paper the library can't give, with its article to open. Its
 * free copies failed first, so it is not offered again.
 */
function ruledOutAfterFreeCopies(
    paper: PdfRecoveryPaper,
    job: PdfRecoveryJobSnapshot | null,
    library: Pick<LibraryAccessSnapshot, 'outcomes' | 'details'>,
): PdfRecoveryPaper {
    const key = `${paper.libraryId}-${paper.itemKey}`;
    const ended = !isLibraryPaper(paper) && libraryRuledOut(library, key) && job?.items.some((item) => (
        item.state === 'failed' && isLibraryPaper(item) && `${item.libraryId}-${item.itemKey}` === key
    ));
    if (!ended) return paper;
    return {
        ...paper, siteHost: LIBRARY_TARGET_ID, fallbacks: undefined, needsPdf: false,
        library: { outcome: library.outcomes[key], detail: library.details[key], waiting: false },
    };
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
    read: ImportedPdfsRead | null,
    /**
     * Without a library connected, list the papers a library might give too,
     * for the import card's "Connect your library" line, until it is dismissed.
     */
    { libraryProspects = false }: { libraryProspects?: boolean } = {},
): PdfRecoveryPaper[] | null {
    const library = useLibraryAccess();
    // Read only by the import card, which shows the line.
    const [promptDismissed] = usePreference(() => libraryProspects && getPref('libraryAccessPromptDismissed') === true);
    // Library papers: through the connected library or the user's VPN, or as prospects for connecting one.
    const libraryConnected = library.connected || library.kind === 'vpn' || (libraryProspects && (!promptDismissed || library.connectOutcome === 'not_enabled'));
    const searchable = useAtomValue(searchableLibraryIdsAtom);
    const papers = useMemo(() => {
        if (!canOpenCheckWindow()) return null;
        const candidates = recoveryCandidates(actions, blockedThisSession, libraryConnected);
        return candidates.length ? describePapers(candidates, read) : null;
    }, [actions, read, libraryConnected, searchable]);
    return useMemo(() => papers && withLibrary(papers, library), [papers, library]);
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
    const generation = useAtomValue(accountGenerationAtom);
    const [receipt, setReceipt] = useState<{ generation: number; job: PdfRecoveryJobSnapshot | null }>();
    const job = receipt && receipt.generation === generation && receipt.job?.key === key ? receipt.job : null;
    const hasPapers = papers !== null;
    const { name: libraryName, state: libraryState, connected, kind, connectOutcome, configId, outcomes, details } = useLibraryAccess();

    // The job, from the plugin's published snapshots.
    useEffect(() => {
        if (!key || !hasPapers) return;
        const setJob = (job: PdfRecoveryJobSnapshot | null) => setReceipt({ generation, job });
        setJob(Zotero.Beaver.pdfRecovery?.job(key) ?? null);
        const runtime = tryGetWindowRuntime();
        if (!runtime) return;
        return Zotero.Beaver.runtime.subscribeWindow(runtime, PDF_RECOVERY_CHANGED_EVENT, (snapshot: PdfRecoveryJobSnapshot) => {
            // A PDF the job adds reaches the papers through the library observer.
            if (snapshot?.key === key) setJob(snapshot);
        });
    }, [key, hasPapers, generation]);

    // Null while there is nothing to show, so the answer's review block can tell.
    return useMemo(() => {
        if (!key || !papers) return null;
        const name = libraryName ?? LIBRARY_FALLBACK_NAME;
        const vpn = kind === 'vpn';
        const library = { name, state: libraryState, vpn };
        // Without a library set up, its papers are only prospects (`useRecoveryPapers`
        // lists them until the line is dismissed): the card offers none of them.
        const offered = connected ? papers.map((paper) => ruledOutAfterFreeCopies(paper, job, { outcomes, details }))
            : vpn ? papers : papers.filter((paper) => !isLibraryPaper(paper));
        const connectLibrary = connected || vpn ? 0 : papers.filter((paper) => isLibraryPaper(paper) && paper.needsPdf).length;
        const model = pdfRecoveryCardModel(offered, job, library);
        return model || connectLibrary > 0 ? {
            cardKey: key, model, connectLibrary, libraryName: name,
            linkDisabled: connectOutcome === 'not_enabled', vpn, needsSignIn: connected && libraryState === 'needs_sign_in',
            libraryConfigId: connected ? configId : undefined,
        } : null;
    }, [key, papers, job, libraryName, libraryState, connected, kind, connectOutcome, configId, outcomes, details]);
}
