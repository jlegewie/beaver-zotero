/**
 * Web pages cited in the link form, as every export shows them: inline
 * `(Title, site)` with the title linking to the page, and one entry after the
 * bibliography's own (`Title. Site. URL`). The writers render both through the
 * same path as citation processor output.
 */

import type { WebCitationExport } from '@beaver/agent-core/identity/webPages';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { escapeHtml } from '../html/escape';
import { issuedDate } from './externalCsl';
import type { WebPageSource } from '../types';

/** The inline citation of a page: `(<a href="URL">Title</a>, site)`. */
export function webPageCitationHtml(page: WebCitationExport): string {
    const site = page.site ? `, ${escapeHtml(page.site)}` : '';
    return `(<a href="${escapeHtml(page.url)}">${escapeHtml(page.title)}</a>${site})`;
}

/** A sentence-ending period, unless the text already ends a sentence. */
function sentence(text: string): string {
    return /[.!?…]$/.test(text) ? text : `${text}.`;
}

/** A page's entry after the bibliography: `Title. Site. <a href="URL">URL</a>`. */
export function webPageEntryHtml(page: WebCitationExport): string {
    const parts = [
        ...(page.title !== page.url ? [escapeHtml(sentence(page.title))] : []),
        ...(page.site ? [escapeHtml(sentence(page.site))] : []),
        `<a href="${escapeHtml(page.url)}">${escapeHtml(page.url)}</a>`,
    ];
    return `<div class="csl-entry">${parts.join(' ')}</div>`;
}

/**
 * A cited page as the formatted citations carry it, with CSL-JSON for formats
 * that list it from their own bibliography file (LaTeX). Only what the citation
 * shows is used: a web record's author is a free-text guess.
 */
export function webPageSource(id: string, page: WebCitationExport, reference?: ExternalReference | null): WebPageSource {
    const itemData: Record<string, unknown> = { id, type: 'webpage', URL: page.url };
    if (page.title !== page.url) itemData.title = page.title;
    if (page.site) itemData['container-title'] = page.site;
    const issued = reference ? issuedDate(reference) : undefined;
    if (issued) itemData.issued = issued;
    const accessed = reference?.retrieved_at?.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (accessed) itemData.accessed = { 'date-parts': [accessed.slice(1).map(Number)] };
    return { ...page, id, itemData };
}
