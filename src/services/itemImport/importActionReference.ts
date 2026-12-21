import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { supplierForExternalId } from '@beaver/agent-core/citations/externalRecords';
import {
    importItemDisplayJson,
    itemJsonPmid,
    itemJsonDisplay,
    type ImportItemProposedData,
    type ZoteroItemJson,
} from '@beaver/agent-core/types/itemImport';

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
