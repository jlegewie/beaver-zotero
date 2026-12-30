import {
    citationItemData, isLibraryWork, isPrepareCitationParams, isPreparedCitation,
    type LibraryWork, type PreparedCitation, type WSPrepareCitationRequest, type WSPrepareCitationResponse,
} from '@beaver/agent-core/protocol/prepareCitation';
import type { AgentDataRequestContext } from '@beaver/agent-core/transport/agentDataDispatch';
import { libraryRefForLibraryID, resolveLibraryRef } from '../../utils/libraryIdentity';
import { getPref } from '../../utils/prefs';
import { labelSegments } from './citationLabel';
import { documentCitationStyle } from './citationStyle';
import { getLibraryRevocations, isLibrarySearchable } from './utils';

type Failure = Extract<WSPrepareCitationResponse, { error: string }>['error_code'];

export function citationFailure(
    request: WSPrepareCitationRequest,
    code: Failure = 'citation_unavailable',
): WSPrepareCitationResponse {
    return {
        type: 'prepare_citation', request_id: request.request_id,
        error: 'Citation unavailable.', error_code: code,
    };
}

/** A source and the work it stands for, both checked again after every wait. */
interface Lookup { ref: LibraryWork; libraryID: number; source: Zotero.Item; work: Zotero.Item }

function stillValid({ ref, libraryID, source, work }: Lookup): boolean {
    // Erasure can remove a cached item without marking the old object as deleted.
    return !source.deleted && !work.deleted && work.isRegularItem() && !work.parentItemID
        && work.libraryID === libraryID && work.key === ref.work_key
        && source.libraryID === libraryID && source.key === ref.zotero_key
        && (source === work || (source.isPDFAttachment() && source.parentItemID === work.id))
        && Zotero.Items.getByLibraryAndKey(libraryID, ref.zotero_key) === source
        && Zotero.Items.getByLibraryAndKey(libraryID, ref.work_key) === work;
}

/**
 * Format citations of a document that a connected app is about to write.
 *
 * Works in the library are named by the caller, together with the work each
 * source must belong to. Works known only from the document are formatted from
 * the data sent along and never looked up.
 */
export async function handlePrepareCitationRequest(
    request: WSPrepareCitationRequest,
    context?: AgentDataRequestContext,
): Promise<WSPrepareCitationResponse> {
    const { params, account_id } = request;
    if (!isPrepareCitationParams(params)) return citationFailure(request, 'invalid_params');

    const account = Zotero.Beaver.account;
    const library = params.works.flatMap((ref, index) => isLibraryWork(ref)
        ? [{ ref, index, libraryID: resolveLibraryRef(ref) }] : []);
    const generation = account?.getGeneration();
    const revocations = getLibraryRevocations();
    const userID = Zotero.Users.getCurrentUserID();
    const allowed = () => {
        context?.assertCurrent?.();
        const snapshot = account?.getSnapshot();
        return !!account && !!account_id && !!snapshot && !context?.signal?.aborted && getPref('dataProviderEnabled') === true
            && account === Zotero.Beaver.account && generation === snapshot.generation
            && snapshot.session?.user.id === account_id && snapshot.data?.profile.user_id === account_id
            && snapshot.scopeReady && revocations !== null && revocations === getLibraryRevocations()
            && Zotero.Users.getLocalUserKey() === params.local_user_key && Zotero.Users.getCurrentUserID() === userID
            && library.every(({ ref, libraryID }) => libraryID && isLibrarySearchable(libraryID)
                && libraryRefForLibraryID(libraryID) === ref.library_ref);
    };
    const denied = () => citationFailure(request, 'access_denied');
    const unavailable = () => citationFailure(request);
    // Deleted, merged into another item or moved to another parent.
    const missing = () => citationFailure(request, 'work_not_found');
    if (!allowed()) return denied();

    const found = new Map<number, Lookup>();
    for (const { ref, index, libraryID } of library) {
        if (!libraryID) return denied();
        const source = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, ref.zotero_key);
        if (!allowed()) return denied();
        const work = source && ref.zotero_key !== ref.work_key
            ? await Zotero.Items.getByLibraryAndKeyAsync(libraryID, ref.work_key) : source;
        if (!allowed()) return denied();
        if (!source || !work) return missing();
        const lookup = { ref, libraryID, source, work };
        if (!stillValid(lookup)) return missing();
        await work.loadAllData();
        if (!allowed()) return denied();
        found.set(index, lookup);
    }
    // Refresh waits for the lazy style cache, including any reload in progress.
    try {
        await Zotero.Styles.init();
    } catch {
        return citationFailure(request, 'style_unavailable');
    }
    if (!allowed()) return denied();
    const current = () => [...found.values()].every(stillValid);
    if (!current()) return missing();

    const service = Zotero.Beaver.citationService;
    if (!service) return unavailable();
    const style = documentCitationStyle(params.style_id, params.locale);
    if (typeof style === 'string') return citationFailure(request, style);
    // A string never reaches Zotero's lookup by number.
    const embedded = (index: number) => `embedded-${index}`;
    const format = () => service.formatCitationSequence({
        styleId: params.style_id, locale: params.locale,
        automaticJournalAbbreviations: params.abbreviate, plainLinks: true, bibliography: false,
        clusters: params.clusters.map(({ items, note_index, unsorted }) => ({
            noteIndex: note_index, unsorted,
            items: items.map(({ work, 'suppress-author': suppressAuthor, ...options }) => ({
                ...options, suppressAuthor, id: found.get(work)?.work.id ?? embedded(work),
            })),
        })),
        embeddedItems: Object.fromEntries(params.works.flatMap((work, index) =>
            isLibraryWork(work) ? [] : [[embedded(index), work.itemData]])),
    });
    let sequence;
    try {
        sequence = format();
    } catch {
        return unavailable();
    }
    if (sequence.styleId !== params.style_id) return citationFailure(request, 'style_unavailable');
    if (sequence.locale !== params.locale || sequence.styleClass !== style.styleClass) return unavailable();

    const citations: PreparedCitation['citations'] = [];
    for (const target of params.targets) {
        const formatted = sequence.clusters[target];
        if (!formatted) return unavailable();
        const segments = labelSegments(formatted.html, formatted.rtf);
        if (!segments?.length) return citationFailure(request, 'unsupported_format');
        citations.push({ target, plain: segments.map(s => s.text).join(''), rtf: formatted.rtf, segments });
    }
    const works = [...found].map(([index, { work }]) => ({
        work: index, uri: Zotero.URI.getItemURI(work), itemData: citationItemData(sequence.itemData[work.id] ?? {}),
    }));
    if (works.some(({ work, uri }) => found.get(work)!.ref.library_ref === 'u'
        && uri !== Zotero.URI.getCurrentUserURI() + '/items/' + found.get(work)!.ref.work_key)) return unavailable();
    const data: PreparedCitation = {
        style_id: params.style_id, locale: params.locale, style_class: sequence.styleClass, citations, works,
    };
    if (!allowed()) return denied();
    if (!current()) return missing();
    if (!isPreparedCitation(data, params)) return unavailable();
    return { type: 'prepare_citation', request_id: request.request_id, data };
}
