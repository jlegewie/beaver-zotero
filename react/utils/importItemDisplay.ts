/**
 * Display helpers for `import_item` actions (create_items v2): the source
 * badge, the enrichment note, and an `ExternalReference`-shaped view for the
 * citation "Import" card, which predates Zotero item JSON.
 */

import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { supplierForExternalId } from '@beaver/agent-core/citations/externalRecords';
import { externalSourceLabel } from '@beaver/agent-core/citations/externalRecordDisplay';
import { urlNamesPdf } from '@beaver/agent-core/identity/webPages';
import {
    fallbackLookup,
    type FallbackLookup,
    importItemDisplayJson,
    itemJsonPmid,
    itemJsonDisplay,
    type ImportFileRef,
    type ImportItemProposedData,
    type ZoteroItemJson,
} from '@beaver/agent-core/types/itemImport';

export interface SourceBadge {
    label: string;
    /** Metadata nothing checked against a database: shown as a caution. */
    caution: boolean;
    tooltip?: string;
}

const IDENTIFIER_LABEL: Record<string, string> = {
    doi: 'DOI',
    isbn: 'ISBN',
    arxiv: 'arXiv',
    pmid: 'PubMed',
    pmcid: 'PubMed Central',
};

const ENRICHMENT_PROVIDER_LABEL: Record<string, string> = {
    openalex: 'OpenAlex',
    search_result: 'the search result',
    zotero_recognizer: "Zotero's recognizer",
};

const FIELD_LABEL: Record<string, string> = {
    abstractNote: 'Abstract',
    language: 'Language',
};

/** Why an item kept the search result's metadata: a page or PDF link names no identifier to look up. */
function fallbackReason(data: ImportItemProposedData): string {
    const identifier = data.source?.identifier ?? data.pending_resolution?.identifier;
    const url = data.pending_resolution?.url ?? data.source?.url;
    const lookup = fallbackLookup(data.warnings) ?? (identifier || !url ? null : urlNamesPdf(url) ? 'pdf' : 'page');
    // A link the user gave has no search result: its fallback is named after the file.
    const origin = data.source?.kind === 'url' ? 'named after the file' : 'from the search result';
    return `${lookup ? FALLBACK_TOOLTIP[lookup] : 'Lookup failed'}; ${origin}`;
}

const FALLBACK_TOOLTIP: Record<FallbackLookup, string> = {
    identifier: 'Lookup failed',
    page: 'The page could not be loaded',
    pdf_download: 'The PDF could not be downloaded',
    pdf: 'The PDF could not be identified',
};

/** Where an item's metadata came from, as a short badge. Model-written metadata has none. */
export function importSourceBadge(data: ImportItemProposedData | undefined): SourceBadge | null {
    if (!data) return null;
    const method = data.resolution?.method;
    const translator = data.resolution?.translator;
    const translatorTip = translator ? `Translator: ${translator}` : undefined;
    if (method === 'model_metadata') return null;
    if (method === 'fallback_metadata') {
        return { label: 'Partial metadata', caution: true, tooltip: fallbackReason(data) };
    }
    if (method === 'recognizer') {
        return { label: 'Identified from file', caution: false, tooltip: translatorTip };
    }
    if (method === 'web_translator') {
        return { label: 'From web page', caution: false, tooltip: translatorTip };
    }
    const source = data.source;
    if (source?.kind === 'external' && source.provider) {
        return { label: `via ${externalSourceLabel(source.provider)}`, caution: false, tooltip: translatorTip };
    }
    const identifierType = source?.identifier?.type ?? data.pending_resolution?.identifier?.type;
    if (identifierType) {
        return { label: `via ${IDENTIFIER_LABEL[identifierType] ?? identifierType}`, caution: false, tooltip: translatorTip };
    }
    if (source?.kind === 'url') return { label: 'From web page', caution: false, tooltip: translatorTip };
    return null;
}

/** Zotero's attachment icon for an import's file, by its type. */
export function importFileIconName(file: ImportFileRef): string {
    const type = (file.mime_type ?? '').toLowerCase();
    const name = (file.filename ?? '').toLowerCase();
    if (type === 'application/pdf' || name.endsWith('.pdf')) return 'attachmentPDF';
    if (type === 'application/epub+zip' || name.endsWith('.epub')) return 'attachmentEPUB';
    if (type.startsWith('image/')) return 'attachmentImage';
    if (type === 'text/html') return 'attachmentSnapshot';
    return 'attachmentFile';
}

/**
 * What the item was looked up from, for the details view: "DOI 10.1038/…",
 * a URL, or the search result. Null for model-written metadata.
 */
export function importSourceDetail(data: ImportItemProposedData | undefined): string | null {
    if (!data || data.resolution?.method === 'model_metadata') return null;
    const source = data.source;
    const identifier = source?.identifier ?? data.pending_resolution?.identifier;
    if (identifier) return `${IDENTIFIER_LABEL[identifier.type] ?? identifier.type} ${identifier.value}`;
    if (source?.kind === 'url' && (source.url || data.pending_resolution?.url)) return source.url ?? data.pending_resolution!.url!;
    if (source?.kind === 'external' && source.provider) {
        const provider = externalSourceLabel(source.provider);
        return source.external_id ? `${provider} search result ${source.external_id}` : `${provider} search result`;
    }
    if (data.resolution?.method === 'recognizer') return data.file?.attachment ? 'Identified from the file' : 'Identified from the attached file';
    return null;
}

/** "Abstract from OpenAlex" for fields enrichment filled in. */
export function enrichmentNote(data: ImportItemProposedData | undefined): string | null {
    const entries = Object.entries(data?.enrichment ?? {});
    if (!entries.length) return null;
    return entries
        .map(([field, provider]) => `${FIELD_LABEL[field] ?? field} from ${ENRICHMENT_PROVIDER_LABEL[provider] ?? provider}`)
        .join('; ');
}

function creatorNames(json: ZoteroItemJson | undefined): string[] {
    return (json?.creators ?? [])
        .map((creator) => creator.name || [creator.firstName, creator.lastName].filter(Boolean).join(' '))
        .filter((name): name is string => !!name && !!name.trim());
}

/**
 * The reference a citation-derived `import_item` action stands for, for the
 * citation card. Prefers the search result already in the citation mapping
 * (it carries citation counts and open-access links); otherwise derives one
 * from the action's fallback metadata.
 */
export function importActionReference(
    data: ImportItemProposedData,
    mapping: Record<string, ExternalReference>,
): ExternalReference {
    const externalId = data.source?.external_id;
    const known = externalId ? mapping[externalId] : undefined;
    if (known) return known;
    const json = importItemDisplayJson(data);
    const display = json ? itemJsonDisplay(json) : undefined;
    const doi = display?.doi;
    const sourceId = externalId ?? data.source?.input ?? '';
    const pmid = itemJsonPmid(json);
    const fields: Record<string, string> = {};
    for (const name of ['reportNumber', 'reportType', 'institution']) {
        const value = json?.[name];
        if (typeof value === 'string' && value.trim()) fields[name] = value.trim();
    }
    return {
        source: data.source?.provider ?? supplierForExternalId(sourceId) ?? '',
        source_id: sourceId,
        title: display?.title,
        authors: creatorNames(json),
        ...(json?.creators ? { creators: json.creators } : {}),
        ...(json?.itemType ? { item_type: json.itemType } : {}),
        ...(Object.keys(fields).length ? { zotero_fields: fields } : {}),
        year: display?.year ? Number(display.year) : undefined,
        venue: display?.venue,
        abstract: display?.abstract,
        url: display?.url ?? (doi ? `https://doi.org/${doi}` : undefined),
        identifiers: {
            ...(doi ? { doi } : {}),
            ...(display?.isbn ? { isbn: display.isbn } : {}),
            ...(pmid ? { pmid } : {}),
        },
        library_items: [],
    };
}
