import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
    normalizeWebUrl,
    parseWebLinkHref,
    textFragmentUrl,
    tryNormalizeWebUrl,
} from '@beaver/agent-core/identity/webPages';
import { externalIdNamespace, supplierForExternalId, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { normalizeCitationTag, parseLoc } from '@beaver/agent-core/citations/citationGrammar';

const FIXTURE = JSON.parse(
    readFileSync(join(__dirname, '../../fixtures/external_references/web_urls.json'), 'utf8'),
) as { cases: Array<{ input: string; normalized: string; web_id: string }>; invalid: string[] };

/** The backend's key: standard base32 of the SHA-256 of the normalized URL, first 10 characters. */
function webIdFor(normalized: string): string {
    const bytes = createHash('sha256').update(normalized, 'utf8').digest();
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
    let key = '';
    for (let i = 0; i < 50; i += 5) key += alphabet[parseInt(bits.slice(i, i + 5), 2)];
    return `web-${key}`;
}

describe('normalizeWebUrl (shared fixture with the backend)', () => {
    it.each(FIXTURE.cases)('normalizes $input like the backend', ({ input, normalized, web_id }) => {
        expect(normalizeWebUrl(input)).toBe(normalized);
        expect(webIdFor(normalizeWebUrl(input))).toBe(web_id);
    });

    it.each(FIXTURE.invalid)('rejects %j', (input) => {
        expect(() => normalizeWebUrl(input)).toThrow();
        expect(tryNormalizeWebUrl(input)).toBeNull();
    });
});

describe('web page ids', () => {
    it('recognizes web- ids in any case and returns the canonical form', () => {
        expect(webPageId('web-mjnnmkh4ed')).toBe('web-MJNNMKH4ED');
        expect(externalIdNamespace('web-MJNNMKH4ED')).toBe('web');
        expect(supplierForExternalId('web-MJNNMKH4ED')).toBe('exa');
        expect(webPageId('web-MJNNMKH4E1')).toBeNull(); // 1 is not in the base32 alphabet
        expect(webPageId('web-MJNNMKH4E')).toBeNull();
    });

    it('parses web- link targets and nothing else', () => {
        expect(parseWebLinkHref('web-MJNNMKH4ED')).toBe('web-MJNNMKH4ED');
        expect(parseWebLinkHref('https://who.int')).toBeNull();
        expect(parseWebLinkHref('u-ABCD1234')).toBeNull();
    });

    it('parses web citations written with id= or external_id=', () => {
        const byId = normalizeCitationTag({ id: 'web-mjnnmkh4ed', loc: 's12-s14' });
        expect(byId.ok && byId.ref).toMatchObject({ kind: 'external', external_id: 'web-MJNNMKH4ED', loc: { kind: 'sentence', value: '12-14' } });
        const byExternalId = normalizeCitationTag({ external_id: 'web-MJNNMKH4ED', loc: 'h3' });
        expect(byExternalId.ok && byExternalId.ref).toMatchObject({ kind: 'external', external_id: 'web-MJNNMKH4ED', loc: { kind: 'highlight', value: '3' } });
    });

    it('parses highlight locators without taking heading ids', () => {
        expect(parseLoc('h3-h4')).toMatchObject({ kind: 'highlight', value: '3-4' });
        expect(parseLoc('heading12')).toMatchObject({ kind: 'heading', value: '12' });
    });
});

describe('textFragmentUrl', () => {
    const url = 'https://www.who.int/news-room/fact-sheets/detail/obesity';

    /** The directives of a fragment URL, each as its decoded terms. */
    function terms(fragmentUrl: string): string[][] {
        const fragment = fragmentUrl.split(':~:')[1];
        if (!fragment) return [];
        return fragment.split('&').map((directive) => directive.replace(/^text=/, '').split(',').map(decodeURIComponent));
    }

    it('percent-encodes the characters the directive syntax reserves, and non-ASCII text as UTF-8', () => {
        expect(textFragmentUrl(url, ['In 2022, 1 in 8 had obesity-related disease & more.']))
            .toBe(`${url}#:~:text=In%202022%2C%201%20in%208%20had%20obesity%2Drelated%20disease%20%26%20more.`);
        expect(textFragmentUrl(url, ['Die Anforderungen sind technologieoffen ausgestaltet: 65-Prozent-EE-Vorgabe.']))
            .toBe(`${url}#:~:text=Die%20Anforderungen%20sind%20technologieoffen%20ausgestaltet%3A%2065%2DProzent%2DEE%2DVorgabe.`);
    });

    // Real cited sentences: what the browser is asked to find for each.
    it.each([
        {
            kind: 'a short sentence, matched whole',
            sentence: 'Chevron is overruled.',
            expected: [['Chevron is overruled.']],
        },
        {
            kind: 'a long sentence, from its first words to its last',
            sentence: 'Prevalence of overweight varied by region, from 32% in the WHO South-East Asia Region and the African Region to 68% in the Region of the Americas.',
            expected: [['Prevalence of overweight varied', 'Region of the Americas.']],
        },
        {
            kind: 'code identifiers, as written',
            sentence: 'The new sys._is_gil_enabled() function can be used to check whether the GIL is actually disabled in the running process.',
            expected: [['The new sys._is_gil_enabled() function', 'in the running process.']],
        },
        {
            kind: 'an environment variable and an option',
            sentence: 'Free-threaded builds of CPython support optionally running with the GIL enabled at runtime using the environment variable PYTHON_GIL or the command-line option -X gil=1.',
            expected: [['Free-threaded builds of CPython', 'command-line option -X gil=1.']],
        },
        {
            kind: 'identifiers keep their underscores',
            sentence: 'Identifiers like file_name.txt and obj.__class__.__name__ keep them.',
            expected: [['Identifiers like file_name.txt and obj.__class__.__name__ keep them.']],
        },
        {
            kind: 'a highlight from an older conversation: words with Markdown marks are left out of the terms',
            sentence: 'The new `sys._is_gil_enabled()` function **can** be used to check whether the GIL is actually disabled.',
            expected: [['be used to check', 'GIL is actually disabled.']],
        },
        {
            kind: 'curly quotes and non-ASCII text kept as written',
            sentence: 'To check if the current interpreter supports free-threading, python -VV and sys.version contain “experimental free-threading build”.',
            expected: [['To check if the', 'contain “experimental free-threading build”.']],
        },
        {
            kind: 'a word cut by line-end hyphenation is left out of the terms',
            sentence: 'Courts must exercise their inde- pendent judgment in deciding whether an agency has acted within its statutory authority, as the APA requires.',
            expected: [['Courts must exercise their', 'as the APA requires.']],
        },
        {
            kind: 'neither half of a hyphenated split starts a term',
            sentence: 'An inde- pendent review found serious issues in several schools this year.',
            expected: [['review found serious issues', 'several schools this year.']],
        },
        {
            kind: 'a negative number',
            sentence: 'It reached -10 °C in January.',
            expected: [['It reached -10 °C in January.']],
        },
        {
            kind: 'a permalink sign and a definition-list join are left out of the terms',
            sentence: '_is_gil_enabled()¶ : Return True if the GIL is enabled and False if it is disabled.',
            expected: [['Return True if the', 'if it is disabled.']],
        },
        {
            kind: 'a table row is searched only in a cell long enough to name it',
            sentence: 'Adults who have obesity Percent of adults aged 18 years and older who have obesity | 2025 | 33.5%',
            expected: [['Adults who have obesity', 'older who have obesity']],
        },
        {
            kind: 'a list item',
            sentence: 'overweight is a BMI greater than or equal to 25; and',
            expected: [['overweight is a BMI', 'equal to 25; and']],
        },
        {
            kind: 'a short sentence of one script with no spaces, matched whole',
            sentence: 'これは完全な文です。',
            expected: [['これは完全な文です。']],
        },
        {
            kind: 'a heading keeps its text and loses its Markdown mark',
            sentence: '## Article L2242-17',
            expected: [['Article L2242-17']],
        },
        {
            kind: 'a sentence the page copy split after a module name, as written',
            sentence: '_is_gil_enabled() function can be used to check whether the GIL is actually disabled in the running process.',
            expected: [['_is_gil_enabled() function can be', 'in the running process.']],
        },
        {
            kind: 'French legal text with an ordinal sign and apostrophes',
            sentence: "7° Les modalités du plein exercice par le salarié de son droit à la déconnexion et la mise en place par l'entreprise de dispositifs de régulation.",
            expected: [['7° Les modalités du', 'de dispositifs de régulation.']],
        },
        {
            kind: 'a numbered list item, without its number',
            sentence: '1. Fernwärmeanschluss nach § 71b',
            expected: [['Fernwärmeanschluss nach § 71b']],
        },
        {
            kind: 'a sentence of table marks only',
            sentence: '| Country | Rate |',
            expected: [],
        },
    ])('$kind', ({ sentence, expected }) => {
        expect(terms(textFragmentUrl(url, [sentence]))).toEqual(expected);
    });

    it('searches each cited sentence on its own, so one the page shows differently does not stop the others', () => {
        // Neighbouring sentences can sit in different blocks (a date line, a heading, a list item),
        // and a term must lie within one block, so no term joins two sentences.
        expect(terms(textFragmentUrl(url, [
            '7 October 2026',
            'Key facts',
            'Of these, 940 million were living with obesity.',
            'Of these, 940 million were living with obesity.',
            null,
            '',
        ]))).toEqual([
            ['7 October 2026'],
            ['Key facts'],
            ['Of these, 940 million were living with obesity.'],
        ]);
    });

    it('leaves out sentences that would make the fragment too long, keeping the first ones', () => {
        const sentences = Array.from({ length: 40 }, (_, index) => `Sentence number ${index} of a long cited passage that runs on for a while here.`);
        const result = textFragmentUrl(url, sentences);
        expect(result.length - url.length).toBeLessThan(1520);
        expect(terms(result)[0]).toEqual(['Sentence number 0 of', 'for a while here.']);
        expect(terms(result).length).toBeGreaterThan(5);
        // A sentence too long on its own (one long word: a script without spaces) is left out, not the ones after it.
        expect(terms(textFragmentUrl(url, ['日本語の文'.repeat(60) + '。', 'A short one.']))).toEqual([['A short one.']]);
    });

    it('keeps an existing fragment and leaves PDFs and empty text alone', () => {
        expect(textFragmentUrl('https://a.org/x#intro', ['Hello world.'])).toBe('https://a.org/x#intro:~:text=Hello%20world.');
        expect(textFragmentUrl('https://a.org/report.pdf', ['Hello.'])).toBe('https://a.org/report.pdf');
        expect(textFragmentUrl('https://a.org/x', ['Hello.'], { isPdf: true })).toBe('https://a.org/x');
        // The backend's import classifier also treats a final /pdf as a PDF link.
        expect(textFragmentUrl('https://a.org/doi/10.1/x/pdf', ['Hello.'])).toBe('https://a.org/doi/10.1/x/pdf');
        expect(textFragmentUrl(url, ['  '])).toBe(url);
    });
});

describe('siteIconSrc', () => {
    it('takes an inline WebP or PNG icon and refuses anything that would load from elsewhere', async () => {
        const { siteIconSrc } = await import('@beaver/agent-core/identity/webPages');
        expect(siteIconSrc('data:image/webp;base64,UklGRg==')).toBe('data:image/webp;base64,UklGRg==');
        expect(siteIconSrc('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
        for (const icon of [
            'https://www.who.int/favicon.ico',
            'data:image/svg+xml;base64,PHN2Zz4=',
            'data:image/png;base64,iVBOR"><img src=x>',
            `data:image/webp;base64,${'A'.repeat(9000)}`,
            '',
            undefined,
        ]) {
            expect(siteIconSrc(icon)).toBeNull();
        }
    });
});

describe('web page exports', () => {
    const pages: Record<string, string> = { 'web-MJNNMKH4ED': 'https://www.who.int/fact-sheets/obesity' };

    it('rewrites web- link targets to the page URL and leaves unknown ids and prose alone', async () => {
        const { rewriteWebLinkTargets } = await import('@beaver/agent-core/identity/webPages');
        const md = 'See [the fact sheet](web-MJNNMKH4ED), <a href="web-MJNNMKH4ED">it</a>, [x](web-X45SUKGLKI) and web-MJNNMKH4ED.';
        expect(rewriteWebLinkTargets(md, (id) => pages[id])).toBe(
            'See [the fact sheet](https://www.who.int/fact-sheets/obesity), <a href="https://www.who.int/fact-sheets/obesity">it</a>, [x](web-X45SUKGLKI) and web-MJNNMKH4ED.',
        );
        expect(rewriteWebLinkTargets('[a](web-MJNNMKH4ED)', () => 'https://x.org/a (b)')).toBe('[a](<https://x.org/a%20(b)>)');
    });

    it('exports a cited page as its title, URL and site', async () => {
        const { webCitationExport } = await import('@beaver/agent-core/identity/webPages');
        expect(webCitationExport({ url: 'https://www.who.int/x', title: 'Obesity', site: 'World Health Organization' }))
            .toEqual({ url: 'https://www.who.int/x', title: 'Obesity', site: 'World Health Organization' });
        expect(webCitationExport({ url: 'https://who.int/x', site: 'who.int' }))
            .toEqual({ url: 'https://who.int/x', title: 'who.int', site: null });
        expect(webCitationExport({ title: 'No URL' })).toBeNull();
    });

    it('writes a cited page as a Markdown link whose label and site stay literal text', async () => {
        const { webCitationMarkdown } = await import('@beaver/agent-core/identity/webPages');
        expect(webCitationMarkdown({ url: 'https://x.org/a', title: 'Paths like C:\\ and [brackets] *stars*', site: 'x_org' }))
            .toBe('([Paths like C:\\\\ and \\[brackets\\] \\*stars\\*](https://x.org/a), x\\_org)');
    });
});

describe('web citation Markdown math', () => {
    it('keeps dollar signs in a title literal', async () => {
        const { webCitationMarkdown } = await import('@beaver/agent-core/identity/webPages');
        expect(webCitationMarkdown({ url: 'https://x.org/a', title: 'A $100 vs. $200 comparison', site: null }))
            .toBe('([A \\$100 vs. \\$200 comparison](https://x.org/a))');
    });
});
