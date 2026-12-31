import React from 'react';
import Tooltip from '../primitives/Tooltip';
import { isImeKeyEvent } from '../primitives/ime';
import { useAtomValue } from 'jotai';
import {
    getCitationBoundingBoxes,
    getContentKind,
    getSymbolicLocation,
    type Citation as CitationMetadata,
} from '@beaver/agent-core/types/citations';
import {
    externalReferenceMappingAtom,
    formatExternalReferenceLabel,
    getExternalReferenceUrl,
} from '@beaver/agent-core/citations/externalReferences';
import { pageLabelsByAttachmentIdAtom, externalFileLocalPathsAtom } from '@beaver/agent-core/citations/atoms';
import { textFragmentUrl, webCitationExport, webPageSiteName } from '@beaver/agent-core/identity/webPages';
import { formatRegistryDate } from '@beaver/agent-core/citations/externalRecordDisplay';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { modelObjectIdFromReference } from '@beaver/agent-core/identity/libraryRef';
import { useCitationMarker } from './useCitationMarker';
import { useLinkedObject } from './useLinkedObject';
import { getHost } from '../host';
import type { CitationExportRender, CitationReaderTarget } from '../host/types';
import { useCitationViewModel, type CitationViewModel } from './useCitationViewModel';
import SiteIcon from './SiteIcon';
import { hasAlternateModifier, useAlternateActivation } from './useAlternateActivation';
import { Icon, LibraryIcon, PdfIcon, FileIcon, FolderIcon, GlobalSearchIcon, NoteIcon, HighlighterIcon, TextAlignLeftIcon, ExternalLinkIcon, TableIcon, ArrowUpRightIcon, ViewIcon } from '../icons';
const TOOLTIP_WIDTH = 'min(250px, 100vw - 16px)';

/**
 * Presentational citation component. Client-agnostic: it renders from the
 * citation view model and delegates every client-specific concern (navigation,
 * note export, display config) to the host registry (`../host`). It must not
 * touch the `Zotero` global or import a client's host implementation — the lint
 * guard in `eslint.config.mjs` and the `typecheck:ui` closure gate enforce this.
 *
 * Supported citation tag formats from LLM:
 *   <citation id="libraryID-itemKey"/>           - library item reference
 *   <citation id="..." loc="page5"/>             - library item with page reference
 *   <citation id="..." loc="s25"/>               - library item with sentence/record ID
 *   <citation external_id="..."/>                - external reference
 * Legacy item_id/att_id/page attrs are still accepted by preprocessing.
 *
 * Note: Props are passed from HTML attributes after sanitization,
 * so values may have 'user-content-' prefix added by rehype-sanitize.
 */
interface CitationProps {
    dataLibraryId?: string | number;
    dataLibraryRef?: string;
    dataZoteroKey?: string;
    dataExternalId?: string;
    dataExternalSource?: string;
    dataExtKey?: string;
    dataLoc?: string;
    dataLocKind?: string;
    dataLocValue?: string;
    dataRequestedCitationKey?: string;
    dataResolvedCitationKey?: string;
    dataConsecutive?: boolean | string;
    dataAdjacent?: boolean | string;
    dataFollowsCitation?: boolean | string;
    dataInvalidReason?: string;
    dataRawIdentity?: string;
    dataIdentityAttr?: string;
    [key: string]: unknown;
    // Rendering options
    exportRendering?: boolean;
    children?: React.ReactNode;
    /**
     * An assembled citation, rendered without a tag or the thread's store, and
     * the numeric marker its caller numbered it with.
     */
    citation?: CitationMetadata;
    marker?: string;
    /**
     * Replace navigation (including modified clicks and web links) with a
     * read-only preview. Pass {} for hover and focus only. The host owns
     * the pinned view, dismissal and focus restoration. Never insert here.
     */
    preview?: {
        onOpen?: (citation: CitationMetadata, anchor: HTMLSpanElement) => void;
        active?: boolean;
    };
}

/**
 * Wrap a host-rendered export citation: raw HTML, or a native citation span
 * carrying its serialized payload. Both hold HTML, e.g.
 * "(<span class="citation-item">Author, 2024</span>)". `spaced` sets it off
 * from a citation written directly before it, so the two never run together.
 */
function renderExportedCitation(exported: CitationExportRender, spaced: boolean): React.ReactElement {
    const space = spaced ? ' ' : null;
    if (exported.kind === 'html') {
        return <>{space}<span dangerouslySetInnerHTML={{ __html: exported.html }} /></>;
    }
    return (
        <>
            {space}
            <span
                className="citation"
                data-citation={exported.citationData}
                dangerouslySetInnerHTML={{ __html: exported.html }}
            />
        </>
    );
}

/**
 * What a citation is and where its click leads, derived from its view model.
 * Shared by the citation marker and by callers that draw their own anchor for
 * an assembled citation (a table's page tags), so both navigate alike.
 */
export interface CitationTargetFlags {
    isNoteCitation: boolean;
    isAnnotationCitation: boolean;
    isEpubCitation: boolean;
    hasEpubSymbolicLocator: boolean;
    isTextCitation: boolean;
    isSnapshotCitation: boolean;
    hasSnapshotSymbolicLocator: boolean;
    hasBoundingBoxes: boolean;
    /** A research table's cell or row: the click opens the table at it. */
    isTableCitation: boolean;
    /** A PDF or EPUB page-or-box locator: the click lands inside the document. */
    hasLocator: boolean;
    /** Whether alternate activation (reveal the cited work) changes anything. */
    canRevealItem: boolean;
}

export function citationTargetFlags(vm: CitationViewModel): CitationTargetFlags {
    const metadata = vm.metadata;
    const isNoteCitation = metadata?.citation_type === 'note';
    const isTableCitation = !!vm.table;
    const isAnnotationCitation = metadata?.citation_type === 'annotation';
    const contentKind = getContentKind(metadata);
    const symbolic = getSymbolicLocation(metadata);
    const isEpubCitation = contentKind === 'epub';
    const hasEpubSymbolicLocator = isEpubCitation && symbolic?.content_kind === 'epub';
    const isTextCitation = contentKind === 'text';
    const isSnapshotCitation = contentKind === 'snapshot';
    // Snapshots resolve a cited passage from the symbolic anchor/text, not pages
    // (the reader is a continuous scroll view); any synthetic page on the wire is
    // a coarse navigation hint only and is never shown.
    const hasSnapshotSymbolicLocator = isSnapshotCitation && symbolic?.content_kind === 'snapshot';
    const hasBoundingBoxes = !isNoteCitation && !isAnnotationCitation && !!metadata && getCitationBoundingBoxes(metadata).length > 0;
    // PDF/EPUB page-or-box locator. Snapshots are excluded here: they carry a
    // synthetic page that must not be presented as a PDF page locator.
    const hasLocator = !isNoteCitation && !isAnnotationCitation && !isSnapshotCitation
        && (vm.pages.length > 0 || hasBoundingBoxes || hasEpubSymbolicLocator);
    // Alternate activation acts on the cited work rather than the cited passage.
    // It stays inert wherever it would change nothing: an unmapped external
    // reference and an external file have no library item behind them; a
    // streaming or invalid citation has no click at all; and a plain
    // locator-less item is already revealed in the library by an ordinary
    // click. What is left is exactly the set whose click it redirects.
    const defaultRevealsItem = !hasLocator
        && !isTableCitation
        && !isSnapshotCitation
        && !isTextCitation
        && !isNoteCitation
        && !isAnnotationCitation;
    const canRevealItem = !vm.isExternalFile
        && (!vm.isExternal || !!vm.mappedZoteroItem)
        && !!vm.effectiveItemKey
        && !vm.isStreaming
        && !vm.isInvalid
        && !defaultRevealsItem;
    return {
        isNoteCitation,
        isAnnotationCitation,
        isEpubCitation,
        hasEpubSymbolicLocator,
        isTextCitation,
        isSnapshotCitation,
        hasSnapshotSymbolicLocator,
        hasBoundingBoxes,
        isTableCitation,
        hasLocator,
        canRevealItem,
    };
}

/**
 * Where citations rendered below open the cited document. A surface that lives
 * in a tab provides `window`, so a click does not replace the surface itself;
 * unset, the host decides.
 */
export const CitationReaderTargetContext = React.createContext<CitationReaderTarget | undefined>(undefined);

/** The cited web page's URL, with a text fragment for the cited sentences. */
function webPageUrl(vm: CitationViewModel): string | null {
    const page = vm.webPage;
    if (!page?.url) return null;
    const sentences = (vm.metadata?.locations ?? []).map((location) => location.text);
    return textFragmentUrl(page.url, sentences, { isPdf: page.isPdf });
}

/**
 * Hand a ready citation to the host's activation: the cited passage, or the
 * cited work when `alternate` asks for it and that changes anything.
 */
function activateCitationViewModel(
    vm: CitationViewModel,
    flags: CitationTargetFlags,
    ownerDocument: Document,
    alternate: boolean,
    readerTarget: CitationReaderTarget | undefined,
): void {
    if (!vm.metadata || vm.isStreaming || vm.isInvalid) return;
    const intent = flags.canRevealItem && alternate ? 'item' : 'passage';
    // A web page opens in the browser at the cited sentences. They are
    // sentences of Beaver's copy of the page, never a Zotero snapshot's, so a
    // reader never opens; the alternate click reveals an imported page.
    if (vm.webPage && intent === 'passage') {
        const pageUrl = webPageUrl(vm);
        if (pageUrl) getHost().navigation?.openExternalUrl(pageUrl);
        return;
    }
    void getHost().navigation?.activateCitation({
        metadata: vm.metadata,
        intent,
        ...(readerTarget ? { readerTarget } : {}),
        isExternal: vm.isExternal,
        isExternalFile: vm.isExternalFile,
        externalFileKey: vm.externalFileKey,
        externalSourceId: vm.externalSourceId,
        hasMappedItem: !!vm.mappedZoteroItem,
        effectiveLibraryID: vm.effectiveLibraryID,
        effectiveItemKey: vm.effectiveItemKey,
        effectiveLibraryRef: vm.effectiveLibraryRef,
        previewText: vm.previewText,
        ownerDocument,
    });
}

/** An assembled citation's view model and its activation, for a caller-drawn anchor. */
export interface CitationActivationHandle {
    vm: CitationViewModel;
    flags: CitationTargetFlags;
    /** Whether the citation can be activated at all (ready, not invalid). */
    ready: boolean;
    /**
     * Activate as the citation marker's own click does. Pass the click so the
     * alternate-activation modifier is honoured; anything with an
     * `ownerDocument` (an element) activates the passage.
     */
    activate(source: React.MouseEvent | { ownerDocument: Document }): void;
}

/**
 * The click of the chat's `Citation` for an assembled citation whose anchor
 * the caller draws itself: the same view model and the same host activation,
 * so a table's page tag opens the passage exactly as a marker would.
 */
export function useCitationActivation(citation: CitationMetadata): CitationActivationHandle {
    const props = React.useMemo(() => ({ citation }), [citation]);
    const vm = useCitationViewModel(props);
    const flags = citationTargetFlags(vm);
    const ready = !!vm.metadata && !vm.isStreaming && !vm.isInvalid;
    const readerTarget = React.useContext(CitationReaderTargetContext);
    const activate = (source: React.MouseEvent | { ownerDocument: Document }) => {
        if ('currentTarget' in source) {
            source.preventDefault();
            const target = source.currentTarget as Element;
            const doc = target.ownerDocument;
            activateCitationViewModel(vm, flags, doc, hasAlternateModifier(source, doc.defaultView?.navigator), readerTarget);
            return;
        }
        activateCitationViewModel(vm, flags, source.ownerDocument, false, readerTarget);
    };
    return { vm, flags, ready, activate };
}

/** The default host action for this particular preview. */
function navigationHint(vm: CitationViewModel, flags: CitationTargetFlags, showItemInfo: boolean) {
    const { webPage, table, pageReference } = vm;
    if (showItemInfo) return { icon: LibraryIcon, label: 'Reveals item in library' };
    if (table) return { icon: ArrowUpRightIcon, label: table.column_header ? 'Opens cell in table' : 'Opens row in table' };
    if (webPage) return webPage.url
        ? { icon: ArrowUpRightIcon, label: webPage.isPdf ? 'Opens PDF in browser' : 'Opens page in browser' }
        : null;
    if (vm.isExternal && !vm.mappedZoteroItem) return { icon: GlobalSearchIcon, label: 'View details' };
    if (vm.isExternalFile) return { icon: ExternalLinkIcon, label: 'Opens external file' };
    if (flags.isNoteCitation) return { icon: NoteIcon, label: 'Opens note' };
    if (flags.isAnnotationCitation) return { icon: HighlighterIcon, label: 'Opens annotation in PDF' };
    if (flags.isTextCitation) return { icon: TextAlignLeftIcon, label: 'Opens text file (external application)' };
    if (flags.isSnapshotCitation) return { icon: FileIcon, label: flags.hasSnapshotSymbolicLocator ? 'Opens Snapshot at location' : 'Opens Snapshot' };
    if (!flags.hasLocator) return { icon: LibraryIcon, label: 'Reveals item in library' };
    const label = flags.isEpubCitation
        ? (pageReference ? `Opens EPUB at ${pageReference}` : 'Opens EPUB at location')
        : flags.hasBoundingBoxes
            ? (pageReference ? `Highlights passage on ${pageReference}` : 'Highlights passage in PDF')
            : (pageReference ? `Opens at ${pageReference}` : 'Opens PDF at location');
    return { icon: PdfIcon, label };
}

/** Widest a collection citation gets inline; the tooltip has the whole name. */
const COLLECTION_CITATION_MAX_WIDTH = '200px';

/**
 * A citation whose id names a collection. A collection is not a source, so it
 * takes no marker and has no passage: it shows its name in either citation
 * format, and a click reveals it.
 */
function CollectionCitation({ collection, name }: { collection: ZoteroItemReference; name: string }) {
    const navigation = getHost().navigation;
    // revealObject rather than revealCollection: it tells the user when the
    // collection cannot be selected, as one in the trash cannot.
    const canReveal = !!navigation?.revealObject;
    return (
        <Tooltip
            content={name}
            customContent={
                <span className="block" style={{ overflow: 'hidden' }}>
                    <span className="px-3 py-15 block font-color-primary text-sm" style={{ overflowWrap: 'anywhere' }}>
                        {name}
                    </span>
                    {canReveal && (
                        <span className="px-3 py-15 display-flex flex-row items-center gap-15 border-top-quinary">
                            <Icon icon={LibraryIcon} className="font-color-secondary" />
                            <span className="text-sm font-color-secondary">Reveals collection in library</span>
                        </span>
                    )}
                </span>
            }
            width={TOOLTIP_WIDTH}
            padding={false}
        >
            <span
                className="zotero-citation"
                style={canReveal ? undefined : { cursor: 'default' }}
                onClick={canReveal ? (event) => {
                    event.preventDefault();
                    void navigation?.revealObject?.(collection);
                } : undefined}
            >
                <span
                    className="truncate"
                    // `clip`, unlike `hidden`, keeps the box on the text baseline.
                    style={{ display: 'inline-block', maxWidth: COLLECTION_CITATION_MAX_WIDTH, overflow: 'clip' }}
                >
                    <span className="markdown-link-icon" aria-hidden="true"><Icon icon={FolderIcon} /></span>
                    {name}
                </span>
            </span>
        </Tooltip>
    );
}

const Citation: React.FC<CitationProps> = (props) => {
    const { exportRendering = false, preview } = props;
    // Written directly after another citation (note export sets the two apart).
    const followsCitation = props.dataFollowsCitation === true || props.dataFollowsCitation === 'true'
        || props['data-follows-citation'] === 'true';

    // Derive the render-ready view model. This is client-agnostic: it reads only
    // self-contained citation metadata (citation v2) and shared atoms, with the
    // one host-specific concern (legacy page-label fallback) delegated to the
    // citation host. Zotero data access below is confined to the click/export
    // paths, which are inherently host-specific.
    const vm = useCitationViewModel(props as Record<string, unknown>);
    const readerTarget = React.useContext(CitationReaderTargetContext);
    const {
        metadata: citationMetadata,
        isExternal,
        isExternalFile,
        externalFileKey,
        markerKey,
        displayState,
        isStreaming,
        isInvalid,
        libraryID,
        itemKey,
        requestedRef,
        externalSourceId,
        webPage,
        mappedZoteroItem,
        effectiveLibraryID,
        effectiveItemKey,
        effectiveLibraryRef,
        consecutive,
        adjacent,
        citation,
        formatted_citation,
        previewText,
        locatorDisplay,
        pageReference,
        pages,
    } = vm;

    // External-reference map is read for the (presentational) external-citation
    // export branch below.
    const externalReferenceMap = useAtomValue(externalReferenceMappingAtom);
    // Read via the active store (the Provider's, isolated during note export) so
    // export locators use the labels renderToHTML preloads.
    const labelsByAttachmentId = useAtomValue(pageLabelsByAttachmentIdAtom);
    // Host-resolved local paths for external files (note export only); empty
    // otherwise. Read from the active store so it respects the isolated export store.
    const externalFileLocalPaths = useAtomValue(externalFileLocalPathsAtom);

    // Get the citation format preference
    const authorYearFormat = (getHost().config?.citationFormat() ?? 'author-year') !== 'numeric';

    // Get or assign numeric marker using base key (same item = same marker)
    // Uses markerKey (without sid/page) so all citations to the same item share a marker
    // A direct citation belongs to its caller (a table's evidence), which numbers
    // it; it never takes a number from the thread's marker map.
    const direct = props.citation !== undefined;
    // Neither does an invalid citation, which names no source to number.
    const numericMarker = useCitationMarker(direct || isInvalid ? '' : markerKey, exportRendering);

    // An invalid citation's id may name a collection, which no citation resolves
    // to. Until the host says so it shows the invalid marker, which looks like
    // the streaming one it replaces.
    const unresolvedRef = isInvalid && !exportRendering && !preview && requestedRef?.kind === 'zotero'
        ? requestedRef
        : null;
    const unresolvedObject = useLinkedObject(unresolvedRef ? modelObjectIdFromReference(unresolvedRef) : null);

    // Whether the alternate-activation modifier is being held. Document-wide, so
    // every citation flips together and the hold reads as a mode.
    const { isAlternate, ref: citationRef } = useAlternateActivation();

    // Render as soon as we have an identifier; citationMetadata may arrive later.
    // 'error' state means no valid identifier was found - don't render.
    if (displayState === 'error') return null;

    // Format for display
    let displayText = '';
    const hasLocatorDisplay = locatorDisplay.length > 0;
    const workLabel = citation || (preview && !exportRendering ? citationMetadata?.filename || webPage?.title || 'Source' : '');
    if (authorYearFormat) {
        if (isStreaming || isInvalid) {
            // We don't know the author/year string yet, or citation is invalid. Render a subtle placeholder.
            displayText = '?';
        } else {
            displayText = consecutive
                ? (hasLocatorDisplay ? locatorDisplay : 'Ibid')
                : (hasLocatorDisplay ? `${workLabel}, ${locatorDisplay}` : workLabel);
        }
    } else {
        // Numeric markers should be stable and independent of citationMetadata.
        // If key is missing (invalid/malformed citation) or invalid, show placeholder.
        displayText = (markerKey && !isInvalid) ? (direct ? props.marker ?? '?' : numericMarker) : '?';
    }

    // Rendering for export to Zotero note (using CSL JSON for citations)
    if (exportRendering) {
        // A citation that resolved to nothing gives a reader nothing to follow:
        // leave it out, as Copy does, rather than export its raw id.
        if (isInvalid) return null;
        displayText = authorYearFormat ? ` (${displayText})` : ` [${displayText}]`;

        // A web page, in the library or not: a link to the page with its title
        // and site. Its sentences are Beaver's copy of the page, not a Zotero item's.
        const exportedPage = webPage ? webCitationExport(citationMetadata?.web_page) : null;
        if (exportedPage) {
            // Another passage of the page just cited, with nothing between: one citation.
            if (consecutive && adjacent) return null;
            return (
                <span>
                    {followsCitation ? ' (' : '('}
                    <a href={exportedPage.url} target="_blank" rel="noopener noreferrer">{exportedPage.title}</a>
                    {exportedPage.site ? `, ${exportedPage.site}` : ''}
                    )
                </span>
            );
        }
        // A web page citation that names no page: its id means nothing to a
        // reader, and Copy leaves it out too.
        if (webPage) return null;

        // External works not in the library: a host-native citation when the
        // host can build one, otherwise a link to the work.
        if (isExternal && !mappedZoteroItem) {
            const externalReference = externalSourceId
                ? externalReferenceMap[externalSourceId]
                : undefined;
            const exportedReference = externalSourceId && externalReference
                ? getHost().documentExport?.renderExternalReferenceCitation?.({
                    externalId: externalSourceId,
                    reference: externalReference,
                    requestedRef,
                })
                : null;
            if (exportedReference) return renderExportedCitation(exportedReference, followsCitation);
            const label = citation
                || (externalReference ? formatExternalReferenceLabel(externalReference) : '')
                || externalSourceId
                || 'External reference';
            const url = externalReference
                ? getExternalReferenceUrl(externalReference)
                : undefined;
            if (url) {
                return (
                    <span>
                        (
                        <a href={url} target="_blank" rel="noopener noreferrer">{label}</a>
                        )
                    </span>
                );
            }
            return (<span>{`(${label})`}</span>);
        }

        // External-file citations have no Zotero item to format and are excluded
        // from the bibliography. Preserve the cited page/section locator so the
        // export is as specific as the chat view. The host may upgrade this to a
        // clickable link to the locally stored file; the plain-text form is the
        // client-agnostic fallback when the host can't (e.g. no local copy).
        if (isExternalFile) {
            // A file this device has never seen carries neither metadata nor a
            // local copy. Name it by its id rather than export an empty pair of
            // parentheses.
            const fileLabel = citation || (externalFileKey ? `Attached file ext-${externalFileKey}` : '');
            const locatorSuffix = hasLocatorDisplay ? `, ${locatorDisplay}` : '';
            const exportedFile = getHost().documentExport?.renderExternalFileCitation?.({
                externalFileKey,
                displayName: fileLabel,
                locatorSuffix,
                localPathsByExtKey: externalFileLocalPaths,
            });
            if (exportedFile && exportedFile.kind === 'html') {
                return <span dangerouslySetInnerHTML={{ __html: exportedFile.html }} />;
            }
            return (<span>{`(${fileLabel}${locatorSuffix})`}</span>);
        }

        // A table cell names no work a bibliography could format: it exports
        // as its row's paper.
        if (citationMetadata?.citation_type === 'table') {
            return (<span>{` (${citation})`}</span>);
        }

        // For library citations, delegate host-native formatting (CSL for
        // Zotero) to the host. The host returns formatted HTML; the wrapping
        // element shape stays here so this component owns all the JSX.
        const exported = getHost().documentExport?.renderCitation({
            effectiveLibraryID,
            effectiveItemKey,
            effectiveLibraryRef,
            requestedRef,
            pages,
            metadata: citationMetadata,
            pageLabelsByAttachmentId: labelsByAttachmentId,
        });
        return exported ? renderExportedCitation(exported, followsCitation) : null;
    }

    if (unresolvedRef && unresolvedObject?.kind === 'collection' && unresolvedObject.name) {
        return <CollectionCitation collection={unresolvedRef} name={unresolvedObject.name} />;
    }

    // Determine the CSS class based on citation type and state
    const flags = citationTargetFlags(vm);
    const {
        isAnnotationCitation, isTextCitation, hasSnapshotSymbolicLocator,
        isTableCitation, hasLocator, canRevealItem,
    } = flags;
    const symbolicLocationForDisplay = getSymbolicLocation(citationMetadata);
    const textLineLocation = isTextCitation && symbolicLocationForDisplay?.content_kind === 'text'
        ? symbolicLocationForDisplay
        : undefined;
    const ready = displayState === 'ready';
    const navigate = ready && !preview && !!getHost().navigation;
    const showItemInfo = navigate && isAlternate && canRevealItem;
    const openPreview = ready ? preview?.onOpen : undefined;
    const active = !!openPreview && preview?.active;
    const hint = openPreview
        ? { icon: ViewIcon, label: 'View source details' }
        : navigate ? navigationHint(vm, flags, showItemInfo) : null;

    const handleClick = (e: React.MouseEvent<HTMLSpanElement>) => {
        e.preventDefault();
        if (preview) {
            e.stopPropagation();
            if (citationMetadata) openPreview?.(citationMetadata, e.currentTarget);
            return;
        }
        // Read the modifier off the click rather than the hover state, so the
        // action always matches the key that was actually held down.
        activateCitationViewModel(
            vm,
            flags,
            e.currentTarget.ownerDocument,
            hasAlternateModifier(e, e.currentTarget.ownerDocument.defaultView?.navigator),
            readerTarget,
        );
    };

    // The locator style promises navigation to a place inside the document.
    // While the modifier is held the click reveals the work instead, so the
    // marker drops to the plain style — which is already exactly how a citation
    // whose click reveals its item is drawn. A web page keeps the external
    // style once imported, since its click still opens the page in the
    // browser, until the modifier turns the click into a reveal.
    const citationClassBase = (isExternal && !mappedZoteroItem) || (webPage && !showItemInfo)
        ? "zotero-citation external-citation"
        : (hasLocator || isAnnotationCitation || hasSnapshotSymbolicLocator || isTableCitation) && !isExternalFile && !showItemInfo
        ? "zotero-citation with-locator"
        : "zotero-citation";
    const citationClass = isStreaming
        ? `${citationClassBase} streaming`
        : isInvalid
        ? `${citationClassBase} invalid`
        : citationClassBase;
    const sourceName = (!showItemInfo && webPage?.title) || workLabel || citationMetadata?.filename || 'Source';
    const body = showItemInfo ? formatted_citation : previewText;
    const showBody = body && body !== sourceName;
    const focusable = ready && !navigate;
    const label = [authorYearFormat ? '' : `Citation ${displayText}`, sourceName, pageReference].filter(Boolean).join(', ');
    // The tooltip mounts after focus, so the description must stand on its own.
    const description = [vm.table?.title, vm.table?.value || (showBody ? body : ''), hint?.label].filter(Boolean).join(' ');
    const citationElement = (
        <span
            ref={citationRef}
            onClick={ready && (preview || navigate) ? handleClick : undefined}
            role={openPreview ? 'button' : focusable ? 'note' : undefined}
            tabIndex={focusable ? 0 : undefined}
            aria-label={focusable ? label : undefined}
            aria-description={focusable && description ? description : undefined}
            aria-current={active || undefined}
            onKeyDown={openPreview ? event => {
                if (isImeKeyEvent(event.nativeEvent) || (event.key !== 'Enter' && event.key !== ' ')) return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) event.currentTarget.click();
            } : undefined}
            style={focusable && !openPreview ? { cursor: 'help' } : undefined}
            className={citationClass}
            data-pages={pages}
            data-item-key={itemKey}
            data-library-id={libraryID}
        >
            {displayText}
        </span>
    );

    // A web page's preview reads like its row in web search results: the site's
    // icon beside the title, which leads, and the site and date quietly below.
    const pageHeader = webPage && !showItemInfo;
    const pageSite = pageHeader ? webPageSiteName(webPage.site, webPage.url) : null;
    const pageDate = pageHeader ? formatRegistryDate(webPage.published) : null;
    const pageTitle = pageHeader ? webPage.title : null;
    const actionHint = hint && (
        <span className={`px-3 py-15 block ${vm.table || showBody ? 'border-top-quinary' : ''}`}>
            <span className="display-flex flex-row items-center gap-15">
                <Icon icon={hint.icon} className="font-color-secondary" />
                <span className="text-sm font-color-secondary">{hint.label}</span>
            </span>
        </span>
    );
    const citationPreview = (
        <span className="block" style={{ overflow: 'hidden' }}>
            <span className="px-3 py-15 display-flex flex-row border-bottom-quinary gap-2">
                {pageHeader && (
                    // One title line tall (the zero-width space takes the title's
                    // line height), so the icon centers on the title's first line.
                    <span className="text-sm display-flex items-center" style={{ flexShrink: 0, alignSelf: 'flex-start' }}>
                        {'\u200b'}
                        <SiteIcon icon={webPage.icon} isPdf={webPage.isPdf} />
                    </span>
                )}
                <span className="display-flex flex-col gap-05 min-w-0">
                    {/* A page's title names it better than its site and year; a long
                        one is cut to two lines so the cited passage stays in view. */}
                    <span
                        className="font-color-primary text-sm"
                        style={{
                            minWidth: 0,
                            wordBreak: 'break-word',
                            overflowWrap: 'anywhere',
                            ...(pageTitle ? { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' } : {}),
                        }}
                    >
                        {sourceName}
                    </span>
                    {(pageSite || pageDate) && (
                        // A long publisher name is cut; the date after it stays whole.
                        <span className="display-flex flex-row text-sm font-color-secondary min-w-0">
                            {pageSite && <span className="truncate min-w-0">{pageSite}</span>}
                            {pageDate && (
                                <span style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                    {pageSite ? `\u00a0·\u00a0${pageDate}` : pageDate}
                                </span>
                            )}
                        </span>
                    )}
                </span>
                <span className="flex-1" />
                {!showItemInfo && hasLocatorDisplay && (
                    <span className="font-color-secondary text-sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                        {pageReference.charAt(0).toUpperCase() + pageReference.slice(1)}
                    </span>
                )}
                {!showItemInfo && (!pages || pages.length === 0) && textLineLocation && (
                    <span className="font-color-secondary text-sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                        {textLineLocation.line_end && textLineLocation.line_end !== textLineLocation.line
                            ? `Lines ${textLineLocation.line}–${textLineLocation.line_end}`
                            : `Line ${textLineLocation.line}`}
                    </span>
                )}
            </span>
            {showBody && (
                <span className="font-color-secondary text-sm px-3 py-15 block" style={{
                    wordBreak: 'break-word', overflowWrap: 'anywhere',
                    whiteSpace: showItemInfo ? 'normal' : 'pre-wrap',
                    ...(openPreview ? { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 6, overflow: 'hidden' } : {}),
                }}>
                    {body}
                </span>
            )}
            {actionHint}
        </span>
    )

    // A table citation's tooltip: the table in the header, the cell's answer
    // as it was when cited, and the paper and column it belongs to. From the
    // citation alone.
    const table = vm.table;
    const tableCell = !!table?.column_header;
    const tableText = !table
        ? ''
        : !tableCell
        ? citation
        : table.value ?? (table.provenance === 'user' ? 'Cleared by you' : 'No answer yet');
    const tableSource = table && tableCell
        ? [citation, table.column_header, table.value && table.provenance === 'user' && table.column_role !== 'manual' ? 'Edited by you' : '']
            .filter(Boolean)
            .join(' · ')
        : '';
    const tablePreview = table ? (
        <span className="block" style={{ overflow: 'hidden' }}>
            <span className="px-3 py-15 display-flex flex-row items-center border-bottom-quinary gap-15">
                <Icon icon={TableIcon} className="font-color-secondary" style={{ flexShrink: 0 }} />
                <span className="font-color-primary text-sm" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {table.title}
                </span>
            </span>
            <span className="px-3 py-15 block">
                <span
                    className="font-color-primary text-sm"
                    style={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 6, overflow: 'hidden', wordBreak: 'break-word', overflowWrap: 'anywhere' }}
                >
                    {tableText}
                </span>
                {tableSource && (
                    <span className="block font-color-secondary text-xs mt-1" style={{ wordBreak: 'break-word' }}>
                        {tableSource}
                    </span>
                )}
            </span>
            {actionHint}
        </span>
    ) : null;

    if (isStreaming) return citationElement;
    if (isInvalid) {
        return <Tooltip content="Invalid citation" width="104px" singleLine>{citationElement}</Tooltip>;
    }
    return (
        <Tooltip
            openOnFocus
            disabled={active}
            content={previewText || sourceName}
            customContent={tablePreview && !showItemInfo ? tablePreview : citationPreview}
            contentKey={showItemInfo ? 'item' : 'passage'}
            width={TOOLTIP_WIDTH}
            padding={false}
        >
            {citationElement}
        </Tooltip>
    );
};

export default Citation;
