import React, { useState, useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { ArrowUpRightIcon, ExternalLinkIcon, FileIcon, Icon, LibraryIcon, PdfIcon, TableIcon } from '../icons';
import IconButton from '../primitives/IconButton';
import {
    CitedSource,
    getCitationKey,
    getRequestedRef,
    getResolvedRef,
    isExternalCitation,
    isExternalFileCitation,
    itemTypeToIconName,
    type WebPageCitation,
} from '@beaver/agent-core/types/citations';
import Tooltip from '../primitives/Tooltip';
import { externalReferenceMappingAtom, externalReferenceItemMappingAtom, formatExternalCitation } from '@beaver/agent-core/citations/externalReferences';
import { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { webPageId, webPagesCitedAsWorks } from '@beaver/agent-core/citations/externalRecords';
import { webPageIsPdf, webPageSiteName } from '@beaver/agent-core/identity/webPages';
import SiteIcon from './SiteIcon';
import { formatRegistryDate } from '@beaver/agent-core/citations/externalRecordDisplay';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { getHost, type ResolvedItemDisplay } from '../host';
import { useItemContextMenu } from './useItemContextMenu';

interface CitedSourcesListProps<T extends CitedSource> {
    /** Already grouped by the caller, which owns each row's occurrences. */
    citations: readonly T[];
    /** Supply the grouping key when it differs from the work within a run. */
    getRowKey?: (source: T) => React.Key;
    /** Replace the library controls and context menu. Hosts with navigation
     * stubs should supply this or pass null for no actions. */
    renderActions?: ((source: T) => React.ReactNode) | null;
    /** Shown below the reference, with the original host data intact. */
    renderOccurrences?: (source: T) => React.ReactNode;
}

function CitedSourcesList<T extends CitedSource>({
    citations, getRowKey, renderActions, renderOccurrences,
}: CitedSourcesListProps<T>) {
    const { navigation, components, config } = getHost();
    const defaultActions = renderActions === undefined;
    const authorYearFormat = (config?.citationFormat() ?? 'author-year') !== 'numeric';
    const externalReferenceMapping = useAtomValue(externalReferenceMappingAtom);
    const externalItemMapping = useAtomValue(externalReferenceItemMappingAtom);
    const { openItemMenu, itemMenu } = useItemContextMenu(defaultActions);

    // Per-citation display metadata (icon item type + attachment availability),
    // resolved via the host. Rows render from citation v2 metadata alone; this
    // only backs the icon for mapped external citations and the PDF-button
    // enabled state, neither of which is in the citation metadata yet.
    // Cache by work: renumbering creates new row objects for the same items.
    const [displayMetaByKey, setDisplayMetaByKey] = useState<Map<string, ResolvedItemDisplay>>(new Map());

    useEffect(() => {
        const itemData = getHost().itemData;
        if (!itemData?.resolveItemDisplay) return;
        let cancelled = false;

        const resolveDisplayMeta = async () => {
            const next = new Map<string, ResolvedItemDisplay>();
            for (const citation of citations) {
                if (cancelled) return;
                // Resolve only where a row needs host data: mapped external
                // citations (icon item type) and item citations (attachment
                // availability for the PDF button).
                let ref: ZoteroItemReference | undefined;
                if (isExternalCitation(citation)) {
                    const sourceId = getExternalSourceId(citation);
                    // A web page shows its site's icon from the citation, imported or not.
                    if (webPageId(sourceId)) continue;
                    const mapped = sourceId ? externalItemMapping[sourceId] : null;
                    ref = mapped ?? undefined;
                } else if (citation.citation_type === 'item') {
                    ref = getZoteroReference(citation);
                }
                if (!ref) continue;

                const meta = await itemData.resolveItemDisplay(ref, { attachment: defaultActions });
                if (cancelled) return;
                if (meta) next.set(getCitationKey(citation), meta);
            }

            if (!cancelled) setDisplayMetaByKey(next);
        };

        resolveDisplayMeta();

        return () => {
            cancelled = true;
        };
    }, [citations, externalItemMapping, defaultActions]);

    // Helper to get external reference from mapping
    const getExternalReference = (citation: CitedSource): ExternalReference | undefined => {
        const externalSourceId = getExternalSourceId(citation);
        if (!isExternalCitation(citation) || !externalSourceId) return undefined;
        return externalReferenceMapping[externalSourceId];
    };

    // Helper to get mapped Zotero item for external citations
    const getMappedZoteroItem = (citation: CitedSource): ZoteroItemReference | undefined => {
        const externalSourceId = getExternalSourceId(citation);
        if (!isExternalCitation(citation) || !externalSourceId) return undefined;
        const mapping = externalItemMapping[externalSourceId];
        return mapping ?? undefined; // Convert null to undefined
    };

    // Check if PDF button should be enabled for a citation
    const isPdfButtonEnabled = (citation: CitedSource, mappedZoteroItem: ZoteroItemReference | undefined): boolean => {
        const zoteroRef = getZoteroReference(citation);
        if (mappedZoteroItem) return true;
        if (citation.citation_type === "attachment" && zoteroRef) return true;
        if (citation.citation_type === "item") {
            return !!displayMetaByKey.get(getCitationKey(citation))?.hasReadableAttachment;
        }
        return false;
    };

    // Filter out invalid citations
    const validCitations = citations.filter(citation => !citation.invalid);

    return (
        <div className="mt-2 rounded-card border border-card">
            <div className="space-y-3">
                {validCitations.map((citation, index) => {
                    const isExternal = isExternalCitation(citation);
                    const isExternalFile = isExternalFileCitation(citation);
                    // A table's cells and rows list as the table.
                    const table = citation.citation_type === 'table' ? citation.table : undefined;
                    const externalRef = getExternalReference(citation);
                    const mappedZoteroItem = getMappedZoteroItem(citation);
                    const zoteroRef = getZoteroReference(citation);

                    // Only show as external if there's no mapped Zotero item
                    const showAsExternal = isExternal && !mappedZoteroItem;
                    // The library item a right-click acts on; none for unmapped external sources.
                    const menuTarget = isExternalFile ? undefined : mappedZoteroItem || zoteroRef;

                    // Item type icon for mapped external citations comes from the
                    // host-resolved display meta (not a render-time Zotero read).
                    const resolvedItemType = displayMetaByKey.get(getCitationKey(citation))?.itemType;
                    const mappedItemType = isExternal && mappedZoteroItem ? resolvedItemType : undefined;

                    // Legacy item citations (pre-citation-v2) carry no item_type,
                    // so the icon would fall back to the generic document glyph.
                    // Reuse the item type the host already resolves for the
                    // PDF-button state (no extra lookup) to recover the precise
                    // icon; when absent (non-Zotero host / unresolvable) the
                    // metadata value stands.
                    const iconName = showAsExternal
                        ? undefined
                        : mappedItemType ?? itemTypeToIconName(citation.item_type ?? resolvedItemType, citation.content_kind);
                    // A web page shows its site's icon, as in its citation's preview,
                    // also once it is in the library.
                    const webPage = isExternal && webPageId(getExternalSourceId(citation)) ? citation.web_page ?? {} : null;

                    return (
                        <div
                            key={getRowKey?.(citation) ?? `${citation.run_id ?? ''}:${getCitationKey(citation) || citation.citation_id}`}
                            className={`p-2 rounded-md display-flex flex-row ${index > 0 ? 'pt-0' : ''}`}
                            onContextMenu={menuTarget ? (event) => openItemMenu(menuTarget, event) : undefined}
                        >
                            {/* Left column - numeric citation */}
                            {!authorYearFormat &&
                                <div className="p-2">
                                    {/* A web page's marker stays blue once imported, as in the text. */}
                                    <div className={`source-citation text-sm ${showAsExternal ? 'mt-020' : ''} ${showAsExternal || (isExternal && webPageId(externalRef?.source_id)) ? 'source-citation-external' : ''}`}>
                                        {citation.numericCitation}
                                    </div>
                                </div>
                            }

                            {/* Right column */}
                            <div className="display-flex flex-col justify-between w-full min-w-0">
                                {/* Right top section */}
                                <div className={`display-flex flex-row w-full items-center min-w-0 ${defaultActions ? '' : 'flex-wrap'}`}>
                                    <div className="display-flex flex-1 min-w-0 p-2" style={defaultActions ? undefined : { flexBasis: '9em' }}>
                                        {/* Icon */}
                                        {table ? (
                                            <span className="mr-2 flex-shrink-0 display-flex items-center font-color-secondary">
                                                <Icon icon={TableIcon} />
                                            </span>
                                        ) : webPage ? (
                                            <span className="mr-2 flex-shrink-0 display-flex items-center">
                                                <SiteIcon
                                                    icon={webPage.icon}
                                                    isPdf={webPageIsPdf(webPage.content_type, webPage.url)}
                                                    size={14}
                                                />
                                            </span>
                                        ) : iconName && (
                                            <span className="mr-2 flex-shrink-0" style={{ transform: 'translateY(-2px)' }}>
                                                {/* The client owns its item-type artwork; the generic
                                                    document glyph is the honest fallback when it has none. */}
                                                {components?.itemTypeIcon({ itemType: iconName, className: 'scale-85' })
                                                    ?? <Icon icon={FileIcon} className="scale-85" />}
                                            </span>
                                        )}
                                        {/* Author-year heading; a web page's title, since its
                                            label (its site and year) would not tell pages apart. */}
                                        <span className="truncate">
                                            {table ? table.title : (webPage?.title || citation.display_name || citation.filename || 'Source')}
                                        </span>
                                    </div>

                                    {/* Action buttons */}
                                    {!defaultActions ? renderActions?.(citation) : (
                                        <div className="display-flex gap-4 flex-shrink-0 p-2">
                                            {showAsExternal ? (
                                                externalRef && components?.externalReferenceActions({
                                                    item: externalRef,
                                                    buttonVariant: 'ghost-secondary',
                                                    revealButtonMode: 'icon-only',
                                                    importButtonMode: 'none',
                                                    // A web page has no abstract or PDF of its own.
                                                    detailsButtonMode: webPageId(externalRef.source_id) ? 'none' : 'icon-only',
                                                    webButtonMode: 'icon-only',
                                                    pdfButtonMode: webPageId(externalRef.source_id) ? 'none' : 'icon-only',
                                                    showCitationCount: false,
                                                    className: 'scale-12',
                                                })
                                            ) : isExternalFile ? (
                                                navigation?.launchExternalFile && <Tooltip content="Open file" singleLine>
                                                    <IconButton
                                                        icon={ExternalLinkIcon}
                                                        variant="ghost-secondary"
                                                        onClick={() => {
                                                            const ref = getDisplayRef(citation);
                                                            if (ref?.kind === 'external_file') {
                                                                navigation.launchExternalFile(ref.ext_key);
                                                            }
                                                        }}
                                                        ariaLabel="Open file"
                                                        title="Open file"
                                                        className="display-flex scale-11"
                                                    />
                                                </Tooltip>
                                            ) : (
                                                <>
                                                    {navigation?.revealInLibrary && (
                                                        <Tooltip content="Reveal in Zotero" singleLine>
                                                            <IconButton
                                                                icon={() => (
                                                                    <>
                                                                        {components?.revealInLibraryIcon({})
                                                                            ?? <Icon icon={LibraryIcon} />}
                                                                    </>
                                                                )}
                                                                variant="ghost-secondary"
                                                                onClick={() => {
                                                                    const target = mappedZoteroItem || zoteroRef;
                                                                    if (target) navigation.revealInLibrary(target);
                                                                }}
                                                                ariaLabel="Reveal source"
                                                                title="Reveal in Zotero"
                                                                className="display-flex scale-11"
                                                                disabled={!mappedZoteroItem && !zoteroRef}
                                                            />
                                                        </Tooltip>
                                                    )}
                                                    {table && zoteroRef && navigation?.openTable && (
                                                        <Tooltip content="Open table" singleLine>
                                                            <IconButton
                                                                icon={ArrowUpRightIcon}
                                                                variant="ghost-secondary"
                                                                onClick={(event) => {
                                                                    void navigation.openTable?.(
                                                                        `${zoteroRef.library_ref ?? zoteroRef.library_id}-${zoteroRef.zotero_key}`,
                                                                        event.currentTarget.ownerDocument.defaultView,
                                                                    );
                                                                }}
                                                                ariaLabel="Open table"
                                                                title="Open table"
                                                                className="display-flex scale-11"
                                                            />
                                                        </Tooltip>
                                                    )}
                                                    {navigation?.openSource && citation.citation_type !== "note" && !table && (
                                                        <Tooltip content="Open PDF" singleLine>
                                                            <IconButton
                                                                icon={PdfIcon}
                                                                variant="ghost-secondary"
                                                                onClick={() => {
                                                                    const target = mappedZoteroItem || zoteroRef;
                                                                    if (target) navigation.openSource(target);
                                                                }}
                                                                ariaLabel="Open PDF"
                                                                title="Open PDF"
                                                                className="display-flex scale-12"
                                                                disabled={!isPdfButtonEnabled(citation, mappedZoteroItem)}
                                                            />
                                                        </Tooltip>
                                                    )}
                                                </>
                                            )}
                                        </div>
                                    )}
                                </div>

                                {/* Right bottom section - formatted citation */}
                                <div className="flex-1 px-2 text-sm font-color-secondary
                                                min-w-0 overflow-hidden text-ellipsis">
                                    {webPage
                                        // As in the page's preview and its result rows: its site and date.
                                        ? webPageSiteLine(webPage) || stripUrlsFromCitation(citation.formatted_citation)
                                        : showAsExternal && externalRef && !webPageId(externalRef.source_id)
                                        ? formatExternalCitation(externalRef)
                                        : table
                                        ? 'Research table'
                                        : stripUrlsFromCitation(citation.formatted_citation)
                                    }
                                </div>
                                {renderOccurrences?.(citation)}
                            </div>
                        </div>
                    );
                })}
            </div>
            {itemMenu}
        </div>
    );
}

/**
 * One entry per work: a web page whose record names a work (a DOI, an arXiv
 * id or a PMID: a journal landing page, an arXiv page, a PDF link) merges into
 * another cited external record of that work, or into an earlier web page of
 * it. The backend lists such a page as the paper, so the two entries would
 * show the same work. The entry kept shows the numeric markers of both, since
 * each was cited under its own.
 */
export function mergeWebPagesByDoi(
    citations: CitedSource[],
    references: Record<string, ExternalReference>,
): CitedSource[] {
    const merged = citations.map((citation) => ({ ...citation }));
    const byId = new Map<string, CitedSource>();
    for (const citation of merged) {
        const id = getExternalSourceId(citation);
        if (id && !byId.has(id)) byId.set(id, citation);
    }
    const standsFor = webPagesCitedAsWorks(byId.keys(), references);
    const dropped = new Set<CitedSource>();
    for (const citation of merged) {
        const id = getExternalSourceId(citation);
        const keeper = id ? byId.get(standsFor.get(id) ?? '') : undefined;
        if (!keeper) continue;
        dropped.add(citation);
        const markers = [keeper.numericCitation, citation.numericCitation].filter((marker): marker is string => !!marker);
        const numbers = [...new Set(markers.join(', ').split(', '))].sort((a, b) => Number(a) - Number(b));
        keeper.numericCitation = numbers.length ? numbers.join(', ') : null;
    }
    return merged.filter((citation) => !dropped.has(citation));
}

/**
 * Return the citation identity used for source-list actions and lookups.
 */
/** "nyc.gov · Jan 2024": a cited page's site and date. */
function webPageSiteLine(page: WebPageCitation): string {
    return [webPageSiteName(page.site, page.url), formatRegistryDate(page.published)].filter(Boolean).join(' · ');
}

function getDisplayRef(citation: CitedSource) {
    return getResolvedRef(citation) ?? getRequestedRef(citation);
}

/**
 * Resolve a Zotero item reference from the citation's structured identity.
 */
function getZoteroReference(citation: CitedSource): ZoteroItemReference | undefined {
    const ref = getDisplayRef(citation);
    if (ref?.kind === 'zotero') {
        return {
            library_id: ref.library_id,
            zotero_key: ref.zotero_key,
            library_ref: ref.library_ref,
        };
    }
    return undefined;
}

/**
 * Resolve the external reference cache key for the active citation identity.
 */
function getExternalSourceId(citation: CitedSource): string | undefined {
    const ref = getDisplayRef(citation);
    if (ref?.kind === 'external') return ref.external_id;
    return undefined;
}

/**
 * Remove URLs from a formatted citation string
 */
function stripUrlsFromCitation(citation: string | null | undefined): string {
    if (!citation) return '';
    // Remove URLs (http/https) and clean up trailing punctuation/whitespace
    return citation
        .replace(/https?:\/\/[^\s]+/g, '')
        .replace(/\s+\.$/, '.')  // Clean up " ." at end
        .replace(/\s{2,}/g, ' ') // Collapse multiple spaces
        .trim();
}

export default CitedSourcesList;
