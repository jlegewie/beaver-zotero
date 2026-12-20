// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { pdfRecoverySite, recoverableImportSite } from '../../../src/services/pdfRecovery/sites';
import { libraryPdfLinks } from '../../../src/services/pdfRecovery/library/article';
import { OPENATHENS_GATEWAY } from '../../../src/services/pdfRecovery/library/chain';

const host = 'journals.sagepub.com';
const doi = '10.1177/00031224241292352';
const url = `https://${host}/doi/${doi}`;
const reader = `/doi/reader/${doi}`;
const link = pdfRecoverySite(host)!.pdfLink!;

it('offers SAGE for a challenged publisher-open article', () => {
    expect(recoverableImportSite({ oa_status: 'hybrid', blocked_host: host })?.name).toBe('SAGE');
    expect(recoverableImportSite({ oa_status: 'gold', publisher_host: host })).toBeUndefined();
    expect(recoverableImportSite({ oa_status: 'closed', blocked_host: host })).toBeUndefined();
    expect(recoverableImportSite({ oa_status: 'green', blocked_host: host })).toBeUndefined();
    expect(pdfRecoverySite('www.sagepub.com')).toBeUndefined();
});

it('uses the matching reader on the article and discards its query', () => {
    const html = `<a href="/doi/reader/10.1177/123">Related</a><a href="${reader}?src=button">Read</a>`;
    expect(link({ url, doi, html })).toBe(`https://${host}/doi/pdf/${doi}?download=true`);
});

it('matches an ISSN check digit X regardless of DOI casing', () => {
    const doi = '10.1177/0192513x241257235';
    const url = `https://${host}/doi/full/${doi.toUpperCase()}`;
    const html = `<a href="/doi/reader/${doi}">Read</a>`;
    expect(link({ url, doi, html })).toBe(`https://${host}/doi/pdf/${doi.toUpperCase()}?download=true`);
});

it.each([
    [url, '/doi/reader/10.1177/123'],
    [url, `https://other.example${reader}`],
    [url, `/login?next=${reader}`],
    [url + '1', reader],
    [url.replace(host, 'other.example'), reader],
    [url.replace('/doi/', '/login/'), reader],
])('rejects a mismatched article or reader (%s, %s)', (page, href) => {
    expect(link({ url: page, doi, html: `<a href="${href}">Read</a>` })).toBeNull();
});

it('keeps the institutional file ahead of the public reader', () => {
    const html = `<a href="${reader}">Reader</a><a href="/doi/pdfdirect/${doi}?download=1">PDF</a>`;
    expect(libraryPdfLinks({ url, doi, html }, OPENATHENS_GATEWAY)[0]).toBe(`https://${host}/doi/pdfdirect/${doi}?download=1`);
});
