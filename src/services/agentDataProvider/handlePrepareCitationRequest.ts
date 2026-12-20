import {
    citationItemData, isPrepareCitationParams, isPreparedCitation,
    type PreparedCitation, type WSPrepareCitationRequest, type WSPrepareCitationResponse,
} from '@beaver/agent-core/protocol/prepareCitation';
import type { AgentDataRequestContext } from '@beaver/agent-core/transport/agentDataDispatch';
import { cslHtmlToText } from '@beaver/agent-export/citations/inlineHtml';
import { citationFieldCode, randomId } from '@beaver/agent-export/docx/zoteroFields';
import { libraryRefForLibraryID, resolveLibraryRef } from '../../utils/libraryIdentity';
import { getPref } from '../../utils/prefs';
import { getLibraryRevocations, isLibrarySearchable } from './utils';

export function citationFailure(
    request: WSPrepareCitationRequest,
    code: 'invalid_params' | 'access_denied' | 'citation_unavailable' = 'citation_unavailable',
): WSPrepareCitationResponse {
    return {
        type: 'prepare_citation', request_id: request.request_id,
        error: 'Citation unavailable.', error_code: code,
    };
}

/** A connected app must name both the source and the work it expects that source to cite. */
export async function handlePrepareCitationRequest(
    request: WSPrepareCitationRequest,
    context?: AgentDataRequestContext,
): Promise<WSPrepareCitationResponse> {
    const { params, account_id } = request;
    if (!isPrepareCitationParams(params)) return citationFailure(request, 'invalid_params');

    const account = Zotero.Beaver.account;
    const libraryID = resolveLibraryRef(params);
    if (!account || !account_id || !libraryID) return citationFailure(request, 'access_denied');
    const generation = account.getGeneration();
    const revocations = getLibraryRevocations();
    const userID = Zotero.Users.getCurrentUserID();
    const allowed = () => {
        context?.assertCurrent?.();
        const snapshot = account.getSnapshot();
        return !context?.signal?.aborted && getPref('dataProviderEnabled') === true
            && account === Zotero.Beaver.account && generation === snapshot.generation
            && snapshot.session?.user.id === account_id && snapshot.data?.profile.user_id === account_id
            && snapshot.scopeReady && revocations !== null && revocations === getLibraryRevocations()
            && isLibrarySearchable(libraryID) && libraryRefForLibraryID(libraryID) === params.library_ref
            && Zotero.Users.getLocalUserKey() === params.local_user_key && Zotero.Users.getCurrentUserID() === userID;
    };
    const denied = () => citationFailure(request, 'access_denied');
    const unavailable = () => citationFailure(request);
    if (!allowed()) return denied();
    const source = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, params.zotero_key);
    if (!allowed()) return denied();
    if (!source || source.deleted || source.libraryID !== libraryID || source.key !== params.zotero_key) return unavailable();

    const child = params.zotero_key !== params.work_key;
    if (child && (!source.isPDFAttachment() || !source.parentItemID)) return unavailable();
    const work = child ? await Zotero.Items.getByLibraryAndKeyAsync(libraryID, params.work_key) : source;
    if (!allowed()) return denied();
    if (!work) return unavailable();
    const matches = () => !source.deleted && !work.deleted && work.isRegularItem() && !work.parentItemID
        && work.libraryID === libraryID && work.key === params.work_key
        && source.libraryID === libraryID && source.key === params.zotero_key
        && (!child || (source.isPDFAttachment() && source.parentItemID === work.id));
    if (!matches()) return unavailable();
    await work.loadAllData();
    if (!allowed()) return denied();
    // Erasure can remove a cached item without marking the old object as deleted.
    if (!matches() || Zotero.Items.getByLibraryAndKey(libraryID, params.zotero_key) !== source
        || Zotero.Items.getByLibraryAndKey(libraryID, params.work_key) !== work) return unavailable();

    const service = Zotero.Beaver.citationService;
    if (!service || !Zotero.Styles.get(params.style_id)) return unavailable();
    const item = { id: work.id, ...(params.locator ? { locator: params.locator, label: 'page' } : {}) };
    const sequence = service.formatCitationSequence({
        styleId: params.style_id, locale: params.locale,
        clusters: [{ items: [item], noteIndex: 0 }], embeddedItems: {},
    });
    const formatted = sequence.clusters[0];
    if (sequence.styleId !== params.style_id || sequence.locale !== params.locale
        || sequence.styleClass !== 'in-text' || !formatted?.rtf) return unavailable();

    const uri = Zotero.URI.getItemURI(work);
    if (params.library_ref === 'u' && uri !== Zotero.URI.getCurrentUserURI() + '/items/' + work.key) return unavailable();
    const plain = cslHtmlToText(formatted.html);
    const citationID = randomId();
    const itemData = citationItemData(sequence.itemData[work.id]);
    const data: PreparedCitation = {
        local_user_key: params.local_user_key, library_ref: params.library_ref,
        zotero_key: source.key, work_key: work.key, item_id: work.id, uri,
        citation_id: citationID, plain_citation: plain,
        field_code: citationFieldCode({
            ...formatted, plain, noteIndex: 0, fallbackTexts: [],
            items: [{ ...item, uris: [uri], itemData }],
        }, citationID),
    };
    if (!allowed()) return denied();
    if (!isPreparedCitation(data, params)) return unavailable();
    return { type: 'prepare_citation', request_id: request.request_id, data };
}
