import { describe, expect, it } from 'vitest';
import {
    isCheckPageHtml, libraryPageRecord, libraryPageType, pageFailureDetail,
} from '../../../src/services/pdfRecovery/library/article';
import { ezproxyGateway, OPENATHENS_GATEWAY } from '../../../src/services/pdfRecovery/library/chain';
import { libraryAttemptEnded, type LibraryFailureDetail } from '../../../src/services/pdfRecovery/library/types';

const DOI = '10.1177/00031224261502253';
const page = (url: string, html: string) => ({ url, doi: DOI, html });
const ARTICLE = `https://journals.sagepub.com/doi/${DOI}`;
const PASSWORD = '<form><input name="email"><input type="password" name="password"></form>';

/** Cloudflare's managed challenge, as Sage served it to the library's hidden browser. */
const CLOUDFLARE = '<html><head><title>Just a moment...</title></head><body><h1>journals.sagepub.com</h1>'
    + '<p>Performing security verification</p><div id="challenge-error-text">Enable JavaScript and cookies to continue</div>'
    + '<script>window._cf_chl_opt = { cType: "managed" };</script></body></html>';
/** The same page once Cloudflare verified the browser and waits for the site. */
const CLOUDFLARE_WAITING = '<html><head><title>journals.sagepub.com</title></head><body><p>Verification successful. '
    + 'Waiting for journals.sagepub.com to respond</p><script>(function(){window._cf_chl_opt={cRay:"a6aac1ee"};})();</script></body></html>';

describe('library page type', () => {
    it('takes a page naming the paper for the article, even with a sign-in box or off the registered domain', () => {
        const html = `<meta name="citation_doi" content="${DOI}">${PASSWORD}`;
        expect(libraryPageType(page(ARTICLE, html), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('article');
        expect(libraryPageType(page('https://elsewhere.example.org/a', html), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('article');
        // Written as a resolver link, in another case.
        expect(libraryPageType(page(ARTICLE, `<meta name="dc.Identifier" content="https://doi.org/${DOI.toUpperCase()}">`), null, OPENATHENS_GATEWAY)).toBe('article');
    });

    it("takes a page naming only another DOI for another paper's", () => {
        const other = page(ARTICLE.replace('2253', '1373'), '<meta name="citation_doi" content="10.1177/00031224261501373">');
        expect(libraryPageType(other, 'sagepub.com', OPENATHENS_GATEWAY)).toBe('other_article');
        expect(libraryPageType(other, null, OPENATHENS_GATEWAY)).toBe('other_article');
        // A meta value that isn't a DOI names no paper.
        expect(libraryPageType(page(ARTICLE, '<meta name="dc.identifier" content="ISSN 0003-1224">'), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('publisher');
    });

    it.each([
        ['Cloudflare challenge', CLOUDFLARE],
        ["Cloudflare's verification-successful wait", CLOUDFLARE_WAITING],
        ['DataDome', '<script src="https://ct.captcha-delivery.com/c.js"></script><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x"></iframe>'],
        ['PerimeterX', '<div id="px-captcha"></div>'],
        ['Imperva (alternate block)', '<iframe src="/_Incapsula_Resource?CWUDNSAI=31"></iframe>'],
        ['Imperva', '<iframe src="/_Incapsula_Resource?SWUDNSAI=31"></iframe>'],
        ['AWS WAF', '<script>window.gokuProps = { key: "x" };</script>'],
        ['Akamai', '<div id="sec-if-cpt-container"></div>'],
    ])('takes a %s page for a check, whatever its title or status', (_name, html) => {
        expect(isCheckPageHtml(html)).toBe(true);
        expect(libraryPageType(page(ARTICLE, html), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('check');
        expect(libraryPageType(page('https://off.example.org/x', html), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('check');
    });

    it.each([
        '<script src="/_Incapsula_Resource?SWJIYLWA=abc"></script>',
        '<script src="https://ct.captcha-delivery.com/c.js"></script>',
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
    ])('ignores ordinary detection scripts on publisher pages (%s)', (script) => {
        const html = '<h1>Article</h1>' + script;
        expect(isCheckPageHtml(html)).toBe(false);
        expect(libraryPageType(page(ARTICLE, html), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('publisher');
    });

    it("takes a password form on the publisher's site for its sign-in, and leaves other pages there unconfirmed", () => {
        const login = page('https://journals.sagepub.com/action/showLogin?redirectUri=%2Fdoi%2F10.1177', PASSWORD);
        expect(libraryPageType(login, 'sagepub.com', OPENATHENS_GATEWAY)).toBe('sign_in');
        expect(libraryPageType(page(ARTICLE, '<h1>Beyond extrapolation</h1>'), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('publisher');
    });

    it("takes a page of the publisher's that doesn't name the paper for its own before a university sign-in completed", () => {
        const picker = page('https://shibboleth.cambridge.org/CJOShibb2/index', '<h1>Authentication error</h1>');
        expect(libraryPageType(picker, 'cambridge.org', OPENATHENS_GATEWAY)).toBe('publisher');
        expect(libraryPageType(page('https://www.cambridge.org/core/login', PASSWORD), 'cambridge.org', OPENATHENS_GATEWAY))
            .toBe('sign_in');
    });

    it("takes a page off the publisher's domain for off-domain, a sign-in form there too", () => {
        expect(libraryPageType(page('https://library.example.edu/denied', '<p>No access</p>'), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('off_domain');
        expect(libraryPageType(page('https://id.example.com/login', PASSWORD), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('off_domain');
        expect(libraryPageType(page('https://wayfinder.openathens.net/login', PASSWORD), 'sagepub.com', OPENATHENS_GATEWAY)).toBe('off_domain');
    });

    it('cannot tell a page from the article without a publisher domain to compare with', () => {
        expect(libraryPageType(page(ARTICLE, '<h1>Something</h1>'), null, OPENATHENS_GATEWAY)).toBe('unknown');
        expect(libraryPageType(page(ARTICLE, PASSWORD), null, OPENATHENS_GATEWAY)).toBe('sign_in');
    });

    it("reads a proxied page as its publisher's", () => {
        const gateway = ezproxyGateway('ezproxy.example.edu');
        const proxied = 'https://journals-sagepub-com.ezproxy.example.edu/action/showLogin';
        expect(libraryPageType(page(proxied, PASSWORD), 'sagepub.com', gateway)).toBe('sign_in');
        expect(libraryPageType(page(proxied, '<h1>x</h1>'), 'sagepub.com', gateway)).toBe('publisher');
    });
});

describe('library page failure detail', () => {
    it.each([
        ['sign_in', 'sagepub.com', 'publisher_sign_in'],
        ['sign_in', null, 'page_unverified'],
        ['other_article', 'sagepub.com', 'other_article'],
        ['off_domain', 'sagepub.com', 'off_publisher'],
        ['publisher', 'cambridge.org', 'publisher_page'],
        ['unknown', null, 'page_unverified'],
    ] as const)('names a %s page (publisher %s) as %s', (type, targetBase, detail) => {
        expect(pageFailureDetail(type, targetBase)).toBe(detail);
    });
});

describe('library attempt ending', () => {
    it.each([
        ['publisher_sign_in', false],
        ['page_unverified', false],
        ['doi_lookup_failed', false],
        ['timed_out', false],
        ['page_not_loaded', false],
        ['other_article', true],
        ['off_publisher', true],
        ['publisher_page', true],
        ['not_article', true],
        ['no_pdf_link', true],
        ['pdf_link_refused', true],
    ] as const)('treats %s as final: %s', (detail, ended) => {
        expect(libraryAttemptEnded('no_pdf', detail as LibraryFailureDetail)).toBe(ended);
    });

    it('keeps the other outcomes as they were', () => {
        expect(libraryAttemptEnded('no_pdf')).toBe(true);
        expect(libraryAttemptEnded('needs_check', 'check_not_cleared')).toBe(false);
        expect(libraryAttemptEnded('needs_sign_in')).toBe(false);
        expect(libraryAttemptEnded('sign_in_failed')).toBe(true);
        expect(libraryAttemptEnded('daily_limit')).toBe(true);
    });
});

describe('library page record', () => {
    it('keeps the host and path only, never the query, fragment or path parameters', () => {
        const record = libraryPageRecord(
            'https://journals.sagepub.com/action/showLogin;jsessionid=ABC123?redirectUri=%2Fdoi%2Fx&idp=https%3A%2F%2Flibrary.harvard.edu#top',
            'sign_in', OPENATHENS_GATEWAY, 'sagepub.com',
        );
        expect(record).toEqual({ type: 'sign_in', host: 'journals.sagepub.com', path: '/action/showLogin' });
        expect(JSON.stringify(record)).not.toMatch(/harvard|jsessionid|ABC123/);
    });

    it("records a proxied page under its publisher's host, and no host or path for the library's own pages", () => {
        expect(libraryPageRecord('https://journals-sagepub-com.ezproxy.example.edu/doi/x?y=1', 'article', ezproxyGateway('ezproxy.example.edu'), 'sagepub.com'))
            .toEqual({ type: 'article', host: 'journals.sagepub.com', path: '/doi/x' });
        expect(libraryPageRecord('https://ezproxy.example.edu/login?url=x', 'library', ezproxyGateway('ezproxy.example.edu'), 'sagepub.com'))
            .toEqual({ type: 'library', host: null, path: null });
        expect(libraryPageRecord('https://login.openathens.net/auth/harvard.edu/o/1', 'library', OPENATHENS_GATEWAY, 'sagepub.com'))
            .toEqual({ type: 'library', host: null, path: null });
        expect(libraryPageRecord('about:blank', 'unknown', OPENATHENS_GATEWAY, null)).toEqual({ type: 'unknown', host: null, path: null });
    });

    it('caps a long path', () => {
        expect(libraryPageRecord(`https://example.org/${'a'.repeat(500)}`, 'unknown', OPENATHENS_GATEWAY, 'example.org').path).toHaveLength(200);
    });
});
