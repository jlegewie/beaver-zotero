/**
 * Sites whose open-access PDFs Beaver can recover once the user passes the
 * site's human check, and the rule for which imports qualify.
 *
 * A site joins the list only after a test showed that one check lets Zotero's
 * hidden browser download the site's open-access PDFs. Whether a check is
 * passed is never read from the site's cookies, whose names vary by check
 * (Elsevier's own, Cloudflare's): a download that goes through shows it. The
 * backend keeps the same list for the sentence it adds to the `create_items`
 * result.
 *
 * Esbuild-safe and Zotero-free: plain data and pure functions.
 */

export interface PdfRecoverySite {
    /** Host of the site, as `publisher_host` names it. */
    host: string;
    /** The site's name, as the card shows it. */
    name: string;
    /** Minimum spacing of downloads from the site; faster, it refuses (HTTP 429). */
    paceMs: number;
}

export const PDF_RECOVERY_SITES: readonly PdfRecoverySite[] = [
    {
        host: 'www.sciencedirect.com',
        name: 'ScienceDirect',
        paceMs: 8_000,
    },
];

/**
 * OpenAlex statuses of works that are free at the publisher. `green` is left
 * out: its free copy lives elsewhere, and the publisher still asks for a
 * subscription after the check.
 */
export const RECOVERABLE_OA_STATUSES: ReadonlySet<string> = new Set(['gold', 'hybrid', 'bronze', 'diamond']);

/** The recovery site with this host, if it is one. */
export function pdfRecoverySite(host: string | null | undefined): PdfRecoverySite | undefined {
    if (!host) return undefined;
    const normalized = host.toLowerCase();
    return PDF_RECOVERY_SITES.find((site) => site.host === normalized);
}

/** The recovery site a URL belongs to, if any. */
export function pdfRecoverySiteForUrl(url: string): PdfRecoverySite | undefined {
    try {
        return pdfRecoverySite(new URL(url).hostname);
    } catch {
        return undefined;
    }
}

/** The recovery site of an import whose PDF can be recovered: open access, on a tested site. */
export function recoverableImportSite(
    data: { oa_status?: string | null; publisher_host?: string | null } | undefined,
): PdfRecoverySite | undefined {
    if (!data?.oa_status || !RECOVERABLE_OA_STATUSES.has(data.oa_status)) return undefined;
    return pdfRecoverySite(data.publisher_host);
}
