/**
 * Sites whose open-access PDFs Beaver can recover once the user passes the
 * site's human check, and the rule for which imports qualify.
 *
 * A site joins the list only after a test showed that one check lets Beaver
 * download the site's open-access PDFs in the background. Whether a check is
 * passed is never read from the site's cookies, whose names vary by check
 * (Elsevier's own, Cloudflare's): a download that goes through shows it. The
 * backend keeps the same list for the sentence it adds to the `create_items`
 * result.
 *
 * Esbuild-safe and Zotero-free: plain data and pure functions.
 */

/** A paper's page on a recovery site, as the hidden browser loaded it. */
export interface SitePage {
    /** Where the page ended up, after redirects. */
    url: string;
    /** The paper's DOI, when the item has one. */
    doi: string | null;
    /** The page's HTML. */
    html: string;
}

export interface PdfRecoverySite {
    /**
     * The site's main host: where its check window lands, and the name the
     * site goes by on the wire (`blocked_host`) and in a recovery job.
     */
    host: string;
    /** Every host on this domain belongs to the site (journal subdomains, `www.`). */
    domain: string;
    /** The site's name, as the card shows it. */
    name: string;
    /** Minimum spacing of downloads from the site; faster, it refuses them. */
    paceMs: number;
    /**
     * The site is a repository: it holds the free copy of `green` works,
     * whose publisher still asks for a subscription.
     */
    holdsFreeCopy?: boolean;
    /**
     * The start of the DOIs the site registers for its own copies
     * (`10.2139/ssrn.`), so a DOI link is known to lead to the site. Only
     * for a prefix no other site uses.
     */
    doiPrefix?: string;
    /**
     * For a site that turns away every plain request, such as one behind
     * Cloudflare's bot check: the PDF link on a paper's page, which Beaver's
     * site download (`siteBrowserSource`) opens from the page in a hidden
     * browser under a plain Firefox identity. Without it, the site's PDFs
     * come through Zotero's own resolvers, which reach a site in Zotero's
     * challenge table through its hidden browser.
     */
    pdfLink?: (page: SitePage) => string | null;
}

/** The value of a `<meta name="citation_pdf_url">` tag, resolved against the page. */
export function citationPdfUrl(page: SitePage): string | null {
    for (const tag of page.html.match(/<meta\b[^>]*>/gi) ?? []) {
        if (!/\bname\s*=\s*["']citation_pdf_url["']/i.test(tag)) continue;
        const content = /\bcontent\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
        if (!content) continue;
        try {
            return new URL(content.replace(/&amp;/g, '&'), page.url).href;
        } catch {
            return null;
        }
    }
    return null;
}

/** The DOI of a page under `/doi/…`, for a site whose links are built from it. */
function pageDoi(page: SitePage): string | null {
    if (page.doi) return page.doi;
    const path = /\/doi\/(?:abs\/|full\/|epdf\/|pdf\/|pdfdirect\/)?(10\.\d{4,9}\/[^?#]+)/i.exec(page.url)?.[1];
    return path ? decodeURIComponent(path) : null;
}

/** SSRN's "Open PDF in Browser" link; without the page as referrer it leads back to the page. */
function ssrnPdfLink(page: SitePage): string | null {
    let id: string | null = null;
    try { id = new URL(page.url).searchParams.get('abstract_id'); } catch { /* not a URL */ }
    id ??= /^10\.2139\/ssrn\.(\d+)$/i.exec(page.doi ?? '')?.[1] ?? null;
    return id && /^\d+$/.test(id) ? `https://papers.ssrn.com/sol3/Delivery.cfm?abstractid=${id}&mirid=1&type=2` : null;
}

/** Wiley's file link, on the journal's own subdomain. Its `citation_pdf_url` opens the reader. */
function wileyPdfLink(page: SitePage): string | null {
    const doi = pageDoi(page);
    if (!doi) return null;
    try {
        return `${new URL(page.url).origin}/doi/pdfdirect/${doi}?download=true`;
    } catch {
        return null;
    }
}

/** Taylor & Francis's file link; its pages carry no `citation_pdf_url`. */
function tandfPdfLink(page: SitePage): string | null {
    const doi = pageDoi(page);
    return doi ? `https://www.tandfonline.com/doi/pdf/${doi}?download=true` : null;
}

export const SAGE_HOST = 'journals.sagepub.com';

export function sagePdfUrl(doi: string | null): string | null {
    return doi && /^10\.1177\/(?:\d{7}x)?\d+$/i.test(doi) ? `https://${SAGE_HOST}/doi/pdf/${doi.toUpperCase()}` : null;
}

/** SAGE advertises the reader, even on articles with no citation_pdf_url. */
function sagePdfLink(page: SitePage): string | null {
    const doi = page.doi?.toLowerCase();
    const pdf = sagePdfUrl(page.doi);
    if (!pdf) return null;
    const origin = `https://${SAGE_HOST}`;
    let article: URL;
    try { article = new URL(page.url); } catch { return null; }
    if (article.origin !== origin || article.username || article.password
        || ![`/doi/${doi}`, `/doi/full/${doi}`, `/doi/abs/${doi}`].includes(article.pathname.toLowerCase())) return null;
    const doc = new DOMParser().parseFromString(page.html, 'text/html');
    for (const anchor of Array.from(doc.querySelectorAll('a[href]')) as Element[]) {
        try {
            const reader = new URL(anchor.getAttribute('href')!, article);
            if (reader.origin === origin && !reader.username && !reader.password && reader.pathname.toLowerCase() === `/doi/reader/${doi}`) {
                return `${pdf}?download=true`;
            }
        } catch { /* malformed link */ }
    }
    return null;
}

export const PDF_RECOVERY_SITES: readonly PdfRecoverySite[] = [
    {
        host: 'www.sciencedirect.com',
        domain: 'www.sciencedirect.com',
        name: 'ScienceDirect',
        paceMs: 8_000,
    },
    {
        host: 'www.thelancet.com',
        domain: 'thelancet.com',
        name: 'The Lancet',
        paceMs: 8_000,
        pdfLink: citationPdfUrl,
    },
    {
        host: 'papers.ssrn.com',
        domain: 'ssrn.com',
        name: 'SSRN',
        paceMs: 8_000,
        holdsFreeCopy: true,
        doiPrefix: '10.2139/ssrn.',
        pdfLink: ssrnPdfLink,
    },
    {
        host: 'academic.oup.com',
        domain: 'academic.oup.com',
        name: 'Oxford Academic',
        paceMs: 8_000,
        pdfLink: citationPdfUrl,
    },
    {
        host: 'onlinelibrary.wiley.com',
        domain: 'onlinelibrary.wiley.com',
        name: 'Wiley',
        paceMs: 8_000,
        pdfLink: wileyPdfLink,
    },
    {
        host: 'www.tandfonline.com',
        domain: 'tandfonline.com',
        name: 'Taylor & Francis',
        paceMs: 8_000,
        pdfLink: tandfPdfLink,
    },
    {
        host: SAGE_HOST,
        domain: SAGE_HOST,
        name: 'SAGE',
        paceMs: 10_000,
        pdfLink: sagePdfLink,
    },
];

/**
 * OpenAlex statuses of works that are free at the publisher. `green` is left
 * out: its free copy lives elsewhere, and the publisher still asks for a
 * subscription after the check. A repository site takes `green` works too
 * (`holdsFreeCopy`).
 */
export const RECOVERABLE_OA_STATUSES: ReadonlySet<string> = new Set(['gold', 'hybrid', 'bronze', 'diamond']);

/** Whether some recovery site may take a work with this OpenAlex status. */
export function mayRecoverOaStatus(oaStatus: string | null | undefined): boolean {
    return PDF_RECOVERY_SITES.some((site) => siteTakesOaStatus(site, oaStatus));
}

/** The recovery site a host belongs to, if any. */
export function pdfRecoverySite(host: string | null | undefined): PdfRecoverySite | undefined {
    if (!host) return undefined;
    const normalized = host.toLowerCase();
    return PDF_RECOVERY_SITES.find((site) => normalized === site.domain || normalized.endsWith(`.${site.domain}`));
}

/** The recovery site a URL belongs to, if any. */
export function pdfRecoverySiteForUrl(url: string): PdfRecoverySite | undefined {
    try {
        return pdfRecoverySite(new URL(url).hostname);
    } catch {
        return undefined;
    }
}

/** The DOI a `doi.org` link resolves, if `url` is one. */
export function doiOfLink(url: string): string | null {
    try {
        const parsed = new URL(url);
        if (!/^(dx\.)?doi\.org$/i.test(parsed.hostname)) return null;
        const doi = decodeURIComponent(parsed.pathname.slice(1));
        return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
    } catch {
        return null;
    }
}

/**
 * Whether `url` is known to lead to `site`: it is on the site, or it is a
 * DOI link with the site's own DOI prefix. A publisher's DOI link may lead
 * to the site or not; it is not known before it loads.
 */
export function leadsToSite(site: PdfRecoverySite, url: string): boolean {
    if (!/^https?:\/\//i.test(url)) return false;
    if (pdfRecoverySiteForUrl(url) === site) return true;
    const doi = doiOfLink(url);
    return !!doi && !!site.doiPrefix && doi.toLowerCase().startsWith(site.doiPrefix);
}

/** A place an import found the paper free (`pdf_candidates`): its page, and which version of the paper it holds. */
export interface FreeCopyCandidate {
    page_url?: string | null;
    /** `publishedVersion`, `acceptedVersion` or `submittedVersion`. */
    version?: string | null;
}

/** The paper's copy on a recovery site: its page there, when known, and its version. */
export interface SiteCopy {
    site: PdfRecoverySite;
    /** Absent: the item's own DOI link or URL leads there. */
    pageUrl?: string;
    version?: string;
}

/**
 * The paper's page on `site` among the places its import found it free, and
 * the version of the paper there. A repository's copy has a page of its own,
 * which the item's DOI (the publisher's) does not lead to.
 */
export function siteCopyAmong(
    site: PdfRecoverySite,
    candidates: ReadonlyArray<FreeCopyCandidate> | null | undefined,
): Omit<SiteCopy, 'site'> {
    const candidate = candidates?.find((entry) => !!entry.page_url && leadsToSite(site, entry.page_url));
    if (!candidate?.page_url) return {};
    return { pageUrl: candidate.page_url, ...(candidate.version ? { version: candidate.version } : {}) };
}

/** Whether the site may recover a work with this OpenAlex status. */
export function siteTakesOaStatus(site: PdfRecoverySite, oaStatus: string | null | undefined): boolean {
    if (!oaStatus) return false;
    return RECOVERABLE_OA_STATUSES.has(oaStatus) || (oaStatus === 'green' && !!site.holdsFreeCopy);
}

/**
 * The recovery site of an import whose failed PDF download can be recovered:
 * the site whose check the download ran into (`blocked_host`), else the
 * publisher's site when Beaver refuses that site's URLs before any request
 * (one without a `pdfLink`), so a failed download there was the check's
 * doing; and the work is free there.
 */
export function recoverableImportSite(
    data: { oa_status?: string | null; publisher_host?: string | null; blocked_host?: string | null } | undefined,
): PdfRecoverySite | undefined {
    const publisherSite = pdfRecoverySite(data?.publisher_host);
    const site = pdfRecoverySite(data?.blocked_host) ?? (publisherSite?.pdfLink ? undefined : publisherSite);
    return site && siteTakesOaStatus(site, data?.oa_status) ? site : undefined;
}

/** Sites in order, publishers before repositories, whose copy is often a preprint. */
export function publisherFirst(sites: PdfRecoverySite[]): PdfRecoverySite[] {
    return [...sites.filter((site) => !site.holdsFreeCopy), ...sites.filter((site) => site.holdsFreeCopy)];
}

/**
 * The recovery sites to get an import's PDF from, in order, once its failed
 * download can be recovered (`recoverableImportSite`): the publisher's own
 * site first, for the published version, then the repositories holding a
 * free copy, in the order the import ranked them. Each with the paper's page
 * there, when the item's own DOI does not lead to it.
 */
export function recoverableImportCopies(
    data: {
        oa_status?: string | null;
        publisher_host?: string | null;
        blocked_host?: string | null;
        pdf_candidates?: ReadonlyArray<FreeCopyCandidate> | null;
    } | undefined,
): SiteCopy[] {
    const recoverable = recoverableImportSite(data);
    if (!recoverable) return [];
    const repositories = (data?.pdf_candidates ?? []).flatMap((candidate) => PDF_RECOVERY_SITES.filter((site) => (
        site.holdsFreeCopy && !!candidate.page_url && leadsToSite(site, candidate.page_url)
    )));
    const sites = [pdfRecoverySite(data?.publisher_host), recoverable, ...repositories]
        .filter((site): site is PdfRecoverySite => !!site && siteTakesOaStatus(site, data?.oa_status));
    return [...new Set(publisherFirst(sites))].map((site) => ({ site, ...siteCopyAmong(site, data?.pdf_candidates) }));
}

/**
 * Titles of challenge pages: Cloudflare's, a site's own robot check,
 * Silverchair's crawl prevention ("Validate User", a reCAPTCHA) and Project
 * MUSE's ("Verification required").
 */
const CHALLENGE_TITLE = /just a moment|are you a robot|attention required|verify you are human|security check|validate user|verification required|client challenge/i;

/** Whether a page title is a challenge page's. */
export function isChallengeTitle(title: string): boolean {
    return CHALLENGE_TITLE.test(title);
}

/** Whether a page at `location` titled `title` is `site`'s own page, not a challenge. */
export function isSitePage(site: PdfRecoverySite, location: string, title: string): boolean {
    let host = '';
    try { host = new URL(location).hostname; } catch { /* about:blank */ }
    return pdfRecoverySite(host) === site && !!title && !isChallengeTitle(title);
}

/**
 * How long a page on another site, not a challenge, must stay up before the
 * paper's page counts as leading elsewhere: long enough for a redirect
 * page on the way to the site.
 */
export const OFF_SITE_MS = 8_000;

/** Whether a page at `location` titled `title` is another site's own page, not `site`'s and not a challenge. */
export function isOtherSitePage(site: PdfRecoverySite, location: string, title: string): boolean {
    let host = '';
    try { host = new URL(location).hostname; } catch { /* about:blank */ }
    return !!host && pdfRecoverySite(host) !== site && !!title && !isChallengeTitle(title);
}
