/**
 * A paper's page on the web: where the user passes a site's check, and what
 * "Open in browser" opens. React-free; the item's data must be loaded.
 */

/** The work's DOI: the field, else a `DOI:` line in Extra. */
export function itemDoi(item: Zotero.Item): string | null {
    let doi = '';
    try { doi = (item.getField('DOI') as string) || ''; } catch { /* the type has no DOI field */ }
    const field = (Zotero.Utilities as any).cleanDOI?.(doi);
    if (field) return field;
    doi = /^DOI:\s*(\S+)/im.exec((item.getField('extra') as string) || '')?.[1] ?? '';
    return (Zotero.Utilities as any).cleanDOI?.(doi) || null;
}

/** The paper's DOI link, else its web URL. */
export function itemPageUrl(item: Zotero.Item): string | null {
    const doi = itemDoi(item);
    if (doi) return `https://doi.org/${doi}`;
    const url = (item.getField('url') as string) || '';
    return /^https?:\/\//i.test(url) ? url : null;
}
