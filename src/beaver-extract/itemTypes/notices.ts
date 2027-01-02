/**
 * Notices printed once: the line at the bottom of an article's or a chapter's
 * first page about its publication (copyright, license, DOI, ISSN, price).
 *
 * They look like footnotes, so the item-type model keeps them as text; their
 * wording is fixed, and this rule finds them. It leaves out what the same
 * words also stand in: picture credits, reprint permissions, the copyright
 * page of a book, footnotes and references with a DOI, and scan dirt read as
 * "©". The training repo has the same rule for its evaluation; the examples both
 * must pass are in `tests/unit/pdf/fixtures/itemTypeNotices.json`.
 */

/** A page's item as the rule reads it. */
export interface NoticeRow {
    text: string;
    /** [l, t, r, b] as shares of the page's width and height. */
    box: readonly [number, number, number, number];
    /** Stands in the left or right margin, or runs down the side of the page. */
    side: boolean;
    /** The model read it as text or a footnote; nothing else is removed. */
    open: boolean;
}

/** A notice starts below this share of the page height; one with only a DOI further down. */
const TOP = 0.8;
const DOI_TOP = 0.86;
/** Longest notice of each kind and longest row joined to one, in characters. */
const MAX_SIGNED = 600;
const MAX_DOI = 140;
const JOIN_CHARS = 120;
/** Largest gap to a joined row, as a share of the page height. */
const GAP = 0.015;
/** A page with more rows with "©" lists credits, or its scan is full of dirt read as one. */
const MAX_SIGNS = 3;
/** A page with this many rows with a DOI is a list of references. */
const LIST_DOIS = 3;

/** A copyright sign, or what text layers make of it, with a year or the authors close behind. */
// eslint-disable-next-line no-restricted-syntax -- ASCII on purpose: the training repo's rule matches the same letters
const SIGN_RE = /(?:(?<![A-Za-z0-9\u00c0-\u024f])(?:©|c ?\u20dd|\u20dd)|\(c\)(?= ?(?:19|20)\d\d)|\bcopyright\b|^\W*[#rq?](?= ?(?:(?:19|20)\d\d|the author|the editor|springer))|\bV C (?=the )).{0,90}?(?:\b(?:19|20)\d\d\b|\bauthor|\beditor)|(?:^|\s)# ?(?:19|20)\d\d [A-Z]/i;
const LICENSE_RE = /\bopen[- ]access article (?:under|distributed|published)|under the terms (?:and conditions )?of the creative commons|\bunder (?:the |a )?CC[- ]BY/i;
const DOI_RE = /\bdoi\b:? ?10[.+]\d|https?:\/\/(?:dx\.)?doi\.org\/10[.+]\d|dx\.doi\.org\/10[.+]\d/i;
const PRICE_RE = /\bISSN\b|^\W*[\dOIlX-]{8,10}\/[\w/ -]* ?\$ ?\d/i;
/** Credits, permissions, quoted titles and code: the row is about something else. */
const CREDIT_RE = /permission of|(?:with|by|used) permission|\breprinted|^\W*(?:source|quelle|fig|table|tab|abb|note)\b|\bphoto|\bcourtesy|\badapted|\bimages?\b|\billustration|\bexcerpt|\bcover\b|\btrademark|^\W*[‘’'"]|[“”„«]|\bsee\b/i;
/** Front matter that stays: dates, keywords, "Cite this article", correspondence, supplements. */
const FRONT_RE = /\breceived\b|\baccepted\b|\bavailable\b|\brevised\b|^\W*key ?words|\bcit(?:e|ation)\b|\bsupplement|\bsupporting\b|\borcid\b|\bcontact\b|\be-?mail\b|@|\bversions?\b|\bletter\b|\bresponse\b/i;
/** A note's marker; a reference entry ("Author AB, …", "12(3), 45-67"). */
const NOTE_RE = /^\W*(?:\d{1,3}|[*†‡§a-z])[.)\]]? ?(?:[A-Z“"]|https?:|see\b|cf\b)/;
// eslint-disable-next-line no-restricted-syntax -- ASCII on purpose: the training repo's rule matches the same letters
const ENTRY_RE = /^\W*[A-Za-z][^\s,]+,? [A-Z]{1,3}\b[.,]|\d+ ?\(\d+\) ?[:,]|\d[–-]\d+\W+(?:doi|DOI|http)/;
/** A book's copyright page. */
const COPYRIGHT_PAGE_RE = /\bISBN\b|library of congress|catalogu?ing|\bprinted in the\b|bibliothek/i;

const LETTER_RE = /\p{L}/gu;

/** Text without zero-width characters and with single spaces. */
function cleanText(text: string): string {
    return text.replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim();
}

function isAnchor(top: number, text: string, dois: number): boolean {
    if (top < TOP || text.length > MAX_SIGNED || CREDIT_RE.test(text)) return false;
    const sign = text.search(SIGN_RE);
    if (sign >= 0 && sign < 120 && (text.match(LETTER_RE)?.length ?? 0) >= 8) {
        return text.slice(0, 3).includes("©") || !NOTE_RE.test(text);
    }
    if (NOTE_RE.test(text) || ENTRY_RE.test(text) || FRONT_RE.test(text)) return false;
    if (LICENSE_RE.test(text) || (text.length <= MAX_DOI && PRICE_RE.test(text))) return true;
    return dois < LIST_DOIS && text.length <= MAX_DOI && top >= DOI_TOP && DOI_RE.test(text);
}

/** Indices of the page's rows that are notices. */
export function noticeRows(rows: readonly NoticeRow[]): Set<number> {
    // Most pages have none of the words; look before sorting and cleaning all of it.
    if (!rows.some((row) => row.box[1] >= TOP && /©|\u20dd|copyright|\(c\)|doi|issn|open[- ]access|creative|CC[- ]BY|\$|[#rq?] ?(?:19|20|the|springer)|V C the/i.test(cleanText(row.text)))) {
        return new Set();
    }
    const flat = rows
        .map((row, index) => ({ index, open: row.open, side: row.side, t: row.box[1], l: row.box[0], b: row.box[3], text: cleanText(row.text) }))
        .filter((row) => !row.side)
        .sort((a, b) => a.t - b.t || a.l - b.l);
    if (flat.some((row) => COPYRIGHT_PAGE_RE.test(row.text)) || flat.filter((row) => row.text.includes("©")).length > MAX_SIGNS) return new Set();
    const dois = flat.filter((row) => DOI_RE.test(row.text)).length;
    const hits = flat.map((row) => isAnchor(row.t, row.text, dois));
    const taken = flat.map((row, i) => hits[i] && row.open);
    // Whether a row can be the rest of a notice: short, and nothing of its own.
    const joins = (i: number) => {
        const { open, text, t } = flat[i];
        return !hits[i] && open && text.length <= JOIN_CHARS && t >= TOP && !CREDIT_RE.test(text) && !FRONT_RE.test(text) && !NOTE_RE.test(text);
    };
    const lastHit = hits.lastIndexOf(true);
    for (let i = 1; i < flat.length; i++) {
        if (flat[i].t - flat[i - 1].b > GAP) continue;
        // The end of a notice: below it, between two notices or last on the page.
        if (taken[i - 1] && joins(i) && (i === flat.length - 1 || lastHit > i)) taken[i] = true;
        // Its start: a row that ends in a comma right above ("A. Author, Title of the Book,").
        if (taken[i] && hits[i] && joins(i - 1) && flat[i - 1].text.endsWith(",")) taken[i - 1] = true;
    }
    return new Set(flat.filter((_, i) => taken[i]).map((row) => row.index));
}
