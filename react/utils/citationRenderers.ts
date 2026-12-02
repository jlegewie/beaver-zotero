import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider, createStore } from 'jotai';
import { store } from '../store';
import MarkdownRenderer from '../components/messages/MarkdownRenderer';
import { citationsAtom, citationKeyToMarkerAtom, compactCitationMarkers, getCitationMarkerBaseKeys, pageLabelsByAttachmentIdAtom, externalFileLocalPathsAtom, type PageLabelsByAttachmentId } from '@beaver/agent-core/citations/atoms';
import { externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { Citation as BeaverCitation } from '@beaver/agent-core/types/citations';
import { CITATION_TAG_PATTERN } from '../utils/citationPreprocessing';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { libraryRefForLibraryID } from '../../src/utils/libraryIdentity';
import { hydrateItemLinkLibraryRefs } from '@beaver/agent-core/identity/itemLinks';
import { rewriteWebLinkTargets } from '@beaver/agent-core/identity/webPages';
import { unwrapLegacyNoteTags } from '@beaver/agent-export/render/legacyNoteTags';
import {
    baseCitationKey,
    normalizeCitationTag,
    parseRawCitationAttributes,
} from '@beaver/agent-core/citations/citationGrammar';

function getEarliestExistingMarker(markerMap: Record<string, string>, keys: string[]): string | undefined {
    const markers = keys
        .map((key) => markerMap[key])
        .filter((marker): marker is string => !!marker);
    if (markers.length === 0) return undefined;

    const numericMarkers = markers
        .map((marker) => parseInt(marker, 10))
        .filter((marker) => Number.isFinite(marker));
    if (numericMarkers.length === 0) return markers[0];

    return Math.min(...numericMarkers).toString();
}

/**
 * Replace the legacy `<note>` sections of older threads with headers and
 * separators, so a saved response carries their body rather than the markup. Note creation itself moved to the `create_note` tool.
 * @param text Raw markdown text that may contain legacy note tags
 * @returns Processed markdown with note tags replaced by headers/lines
 */
export function preprocessNoteContent(text: string): string {
    // Clean up backticks around complete citations (handles both /> and > endings)
    return unwrapLegacyNoteTags(text.replace(/`(<citation[^>]*\/?>)`/g, '$1'));
}

export interface RenderContextData {
    citationDataMap?: Record<string, BeaverCitation>;
    externalMapping?: Record<string, ZoteroItemReference | null>;
    externalReferencesMap?: Record<string, ExternalReference>;
    pageLabelsByAttachmentId?: PageLabelsByAttachmentId;
    /** Absolute local paths for external-file citations present on this computer, keyed by ext key. */
    externalFileLocalPaths?: Record<string, string>;
}

/**
 * Assign the thread-scoped citation markers a static render needs up front.
 *
 * The live path assigns markers from effects, which never run under
 * `renderToStaticMarkup`, so the numbers are computed here instead: in tag
 * order first, then merged across the identities that name one source. The
 * alias groups come from `getCitationMarkerBaseKeys`, the same grouping the
 * live path assigns by, so a source cited by one name in the text and carrying
 * another in its metadata is numbered once in either path. Merging frees the
 * numbers the folded-in aliases held, so the result is compacted back to a
 * contiguous 1..N.
 */
export function computeStaticCitationMarkers(
    content: string,
    citationDataMap?: Record<string, BeaverCitation>,
): Record<string, string> {
    const markerMap: Record<string, string> = {};
    let markerCount = 0;

    // Use the same regex as preprocessCitations to find citations in order
    const pattern = new RegExp(CITATION_TAG_PATTERN);

    let match;
    while ((match = pattern.exec(content)) !== null) {
        const attributesStr = match[1] || '';
        const normalized = normalizeCitationTag(parseRawCitationAttributes(attributesStr));
        const citationKey = normalized.ok ? baseCitationKey(normalized.ref) : '';

        if (citationKey && !markerMap[citationKey]) {
            markerCount++;
            markerMap[citationKey] = markerCount.toString();
        }
    }

    if (!citationDataMap) return markerMap;

    const aliasGroups: string[][] = [];
    for (const citation of Object.values(citationDataMap)) {
        const uniqueKeys = getCitationMarkerBaseKeys(citation);
        if (uniqueKeys.length > 1) aliasGroups.push(uniqueKeys);
    }
    for (const keys of aliasGroups) {
        const existing = getEarliestExistingMarker(markerMap, keys);
        if (!existing) continue;
        for (const key of keys) markerMap[key] = existing;
    }

    return compactCitationMarkers(markerMap);
}

/**
 * Converts markdown content to HTML string using the MarkdownRenderer component
 * @param content Markdown content to convert
 * @param className Optional class name to apply to the markdown (defaults to "markdown")
 * @param contextData Optional context data (citations, mappings) to populate store for static render
 * @returns HTML string representation of the markdown
 */
export function renderToHTML(
    content: string,
    className: string = "markdown",
    contextData?: RenderContextData
): string {
    let renderStore = store;

    // Data boundary for the export render: legacy device-local item links in
    // older history become portable here, so the renderer can write them as
    // note links without consulting library state itself.
    content = hydrateItemLinkLibraryRefs(content, libraryRefForLibraryID);
    // Web page links (`[WHO fact sheet](web-…)`) point at the page's URL.
    const pages = contextData?.externalReferencesMap ?? store.get(externalReferenceMappingAtom);
    content = rewriteWebLinkTargets(content, (webId) => pages[webId]?.url);

    // Pre-calculate citation markers for static render to avoid React state updates during render.
    // This must happen before the render since effects don't run during renderToStaticMarkup.
    const markerMap = computeStaticCitationMarkers(content, contextData?.citationDataMap);

    // If context data is provided, we create a temporary store to ensure the data 
    // is available during the synchronous static render.
    if (contextData) {
        renderStore = createStore();
        
        if (contextData.citationDataMap) {
            renderStore.set(citationsAtom, Object.values(contextData.citationDataMap));
        }
        
        if (contextData.externalMapping) {
            renderStore.set(externalReferenceItemMappingAtom, contextData.externalMapping);
        }
        
        if (contextData.externalReferencesMap) {
            renderStore.set(externalReferenceMappingAtom, contextData.externalReferencesMap);
        }

        if (contextData.pageLabelsByAttachmentId) {
            renderStore.set(pageLabelsByAttachmentIdAtom, contextData.pageLabelsByAttachmentId);
        }

        if (contextData.externalFileLocalPaths) {
            renderStore.set(externalFileLocalPathsAtom, contextData.externalFileLocalPaths);
        }
    }

    // Set pre-calculated markers in the store (either ambient or isolated)
    if (Object.keys(markerMap).length > 0) {
        renderStore.set(citationKeyToMarkerAtom, markerMap);
    }

    // Create a React element using the existing MarkdownRenderer component
    // @ts-ignore createElement exists in React
    const markdownElement = React.createElement(MarkdownRenderer, {
        content,
        className,
        exportRendering: true,
    });

    // Wrap in Jotai Provider to share state
    const wrappedElement = React.createElement(Provider, { store: renderStore }, markdownElement);

    // Render the React element to an HTML string
    return renderToStaticMarkup(wrappedElement);
}
