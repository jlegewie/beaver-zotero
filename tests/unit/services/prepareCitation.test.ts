// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    citationItemData, isCitationStyleId, isCitationLocale, isPrepareCitationParams, isPreparedCitation,
    type PrepareCitationParams, type WSPrepareCitationRequest,
} from '@beaver/agent-core/protocol/prepareCitation';
import { buildZoteroInstanceWire } from '../../../src/services/zoteroInstanceWire';
import { handlePrepareCitationRequest } from '../../../src/services/agentDataProvider/handlePrepareCitationRequest';

const EMBEDDED = { type: 'book', title: 'Winter shade', author: [{ family: 'Brook' }], issued: { 'date-parts': [[2023]] } };
type Mutable = { -readonly [K in keyof PrepareCitationParams]: any };

const makeRequest = () => ({
    event: 'prepare_citation_request', request_id: 'req', account_id: 'account',
    params: {
        local_user_key: 'aBc12345', style_id: 'http://www.zotero.org/styles/apa', locale: 'en-US', abbreviate: false,
        works: [{ itemData: EMBEDDED }, { library_ref: 'u', zotero_key: 'WORK2222', work_key: 'WORK2222' }],
        clusters: [
            { items: [{ work: 0, locator: '7', label: 'page' }], note_index: 0 },
            { items: [{ work: 0 }, { work: 1, prefix: 'see ', 'suppress-author': true }], note_index: 0 },
        ],
        targets: [1],
    } as Mutable,
}) as WSPrepareCitationRequest & { params: Mutable };

function fixture() {
    const req = makeRequest();
    const snapshot = {
        generation: 1, session: { user: { id: 'account' } }, data: { profile: { user_id: 'account' } }, scopeReady: true,
    };
    const work = {
        id: 21, key: 'WORK2222', libraryID: 1, deleted: false,
        isRegularItem: () => true, loadAllData: vi.fn(async () => {}),
    };
    const pdf = {
        id: 22, key: 'FILE2222', libraryID: 1, deleted: false, parentItemID: 21,
        isRegularItem: () => false, isPDFAttachment: () => true,
    };
    const lookup = (_id: number, key: string) => key === work.key ? work : key === pdf.key ? pdf : false;
    const get = vi.fn(async (id: number, key: string) => lookup(id, key));
    const formatted = {
        styleId: req.params.style_id as string, locale: 'en-US', styleClass: 'in-text',
        clusters: [{ html: 'unused', rtf: 'unused' }, { html: '(A &amp; B, <i>2024</i>)', rtf: '(A & B, {\\i{}2024})' }],
        itemData: { 21: { id: 21, type: 'book', abstract: 'sensitive', note: 'private' } } as Record<string, any>,
    };
    const format = vi.fn((_request: any) => formatted);
    const beaver = {
        data: { env: 'development' }, account: { getGeneration: () => snapshot.generation, getSnapshot: () => snapshot },
        libraryScopeInitialized: true, searchableLibraryIds: [1], libraryRevocations: 0,
        citationService: { formatCitationSequence: format },
    };
    const user = { key: req.params.local_user_key, id: 0, enabled: true };
    const style = {
        styleID: req.params.style_id, class: 'in-text', locale: '', source: '',
        getXML: () => '<style><citation><layout><text variable="title"/></layout></citation></style>',
    };
    const host = {
        Beaver: beaver, Libraries: { userLibraryID: 1 },
        Groups: { getLibraryIDFromGroupID: () => 5, getGroupIDFromLibraryID: () => 123 },
        Users: { getLocalUserKey: () => user.key, getCurrentUserID: () => user.id },
        Prefs: { get: () => user.enabled }, Styles: {
            init: vi.fn(async () => {}),
            get: vi.fn((_id: string): unknown => style),
            locales: { 'en-US': 'English', 'fr-FR': 'French', 'sr-Cyrl-RS': 'Serbian' },
            primaryDialects: { fr: 'fr-FR' },
        },
        Items: { getByLibraryAndKeyAsync: get, getByLibraryAndKey: lookup },
        URI: {
            getCurrentUserURI: () => 'http://zotero.org/users/local/' + user.key,
            getItemURI: () => 'http://zotero.org/' + (work.libraryID === 1 ? 'users/local/' + user.key : 'groups/123') + '/items/' + work.key,
        },
    };
    vi.stubGlobal('Zotero', host);
    return { req, host, style, work, pdf, snapshot, user, beaver, get, format, formatted };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => { vi.unstubAllGlobals(); });

async function prepare() {
    const result = await handlePrepareCitationRequest(f.req);
    if (!('data' in result)) throw new Error(result.error_code);
    expect(isPreparedCitation(result.data, f.req.params)).toBe(true);
    return result.data;
}
const viaPdf = () => { f.req.params.works[1].zotero_key = f.pdf.key; };

describe('connected library citation preparation', () => {
    it('formats the whole sequence and returns only the requested label and the library work', async () => {
        const data = await prepare();
        expect(f.format).toHaveBeenCalledWith({
            styleId: f.req.params.style_id, locale: 'en-US', automaticJournalAbbreviations: false, plainLinks: true,
            bibliography: false,
            clusters: [
                { items: [{ id: 'embedded-0', locator: '7', label: 'page' }], noteIndex: 0 },
                { items: [{ id: 'embedded-0' }, { id: 21, prefix: 'see ', suppressAuthor: true }], noteIndex: 0 },
            ],
            embeddedItems: { 'embedded-0': EMBEDDED },
        });
        expect(data).toEqual({
            style_id: f.req.params.style_id, locale: 'en-US', style_class: 'in-text',
            citations: [{
                target: 1, plain: '(A & B, 2024)', rtf: '(A & B, {\\i{}2024})',
                segments: [{ text: '(A & B, ', formats: [] }, { text: '2024', formats: ['i'] }, { text: ')', formats: [] }],
            }],
            works: [{ work: 1, uri: 'http://zotero.org/users/local/aBc12345/items/WORK2222', itemData: { type: 'book' } }],
        });
    });

    it('checks exact wire syntax without normalizing identifiers or locales', () => {
        const base = 'https://www.zotero.org/styles/';
        for (const slug of ['x', 'APA_6.0-v2', 'a'.repeat(200)]) expect(isCitationStyleId(base + slug)).toBe(true);
        for (const slug of ['', '.', '..', 'a?b', 'a/b', ' spaces', 'a#b', 'a%2fb', 'é', 'a'.repeat(201), 'x\n']) {
            expect(isCitationStyleId(base + slug)).toBe(false);
        }
        for (const value of [null, 2, ['fr'], 'http://zotero.org/styles/x', 'https://www.zotero.org.invalid/styles/x']) {
            expect(isCitationStyleId(value)).toBe(false);
        }
        for (const value of ['', 'en', 'fr-FR', 'bal-PK', 'sr-Cyrl-RS', 'sr-Latn']) expect(isCitationLocale(value)).toBe(true);
        for (const value of [null, ['fr'], 'fr-fr', 'FR', 'fr_FR', 'EN-us', 'abcde', 'sr-cyrl-RS', 'fr\n']) {
            expect(isCitationLocale(value)).toBe(false);
        }
    });

    it.each(['', 'fr', 'fr-FR', 'sr-Cyrl-RS'])('preserves locale %j on a fixed dependent style', async locale => {
        const styleID = 'https://www.zotero.org/styles/Custom_v2.0';
        const parent = { ...f.style, class: 'note', locale: 'fr-FR' };
        f.host.Styles.get.mockImplementation(id => id === styleID ? { styleID, source: parent.styleID, locale: 'en-US' } : parent);
        Object.assign(f.req.params, { style_id: styleID, locale });
        Object.assign(f.formatted, { styleId: styleID, styleClass: 'note', locale });
        expect(await prepare()).toMatchObject({ style_id: styleID, style_class: 'note', locale });
        expect(f.format).toHaveBeenCalledWith(expect.objectContaining({ styleId: styleID, locale }));
    });

    it('waits for the style cache on the first request after startup', async () => {
        let ready = false;
        f.host.Styles.init.mockImplementationOnce(async () => {
            await Promise.resolve();
            ready = true;
        });
        f.host.Styles.get.mockImplementation(() => {
            if (!ready) throw new Error('Styles not yet loaded');
            return f.style;
        });
        await prepare();
        expect(f.host.Styles.init).toHaveBeenCalledOnce();
    });

    it('returns a controlled error when loading styles fails', async () => {
        f.host.Styles.init.mockRejectedValueOnce(new Error('private'));
        expect(await handlePrepareCitationRequest(f.req)).toEqual({
            type: 'prepare_citation', request_id: 'req', error: 'Citation unavailable.', error_code: 'style_unavailable',
        });
        expect(f.host.Styles.get).not.toHaveBeenCalled();
        expect(f.format).not.toHaveBeenCalled();
    });

    it('rechecks access and loaded works after waiting for styles', async () => {
        f.host.Styles.init.mockImplementationOnce(async () => { f.snapshot.generation++; });
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'access_denied' });
        f.host.Styles.init.mockImplementationOnce(async () => { f.work.deleted = true; });
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'work_not_found' });
        expect(f.format).not.toHaveBeenCalled();
    });

    it('refuses unknown document and fixed languages', async () => {
        for (const fixed of [true, false]) {
            f.style.locale = fixed ? 'zz-ZZ' : '';
            f.req.params.locale = fixed ? '' : 'fr-XX';
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'locale_unavailable' });
        }
        expect(f.format).not.toHaveBeenCalled();
    });

    it('refuses renamed styles, absent or renamed parents, cycles and invalid classes before formatting', async () => {
        const source = 'http://www.zotero.org/styles/parent';
        for (const [style, parent] of [
            [{ ...f.style, styleID: source }, null], [{ ...f.style, source }, false],
            [{ ...f.style, source }, f.style], [{ ...f.style, source }, { ...f.style, styleID: source, source }],
            [{ ...f.style, class: 'unknown' }, null],
        ]) {
            f.host.Styles.get.mockImplementation(id => id === source ? parent : style);
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'style_unavailable' });
        }
        expect(f.format).not.toHaveBeenCalled();
    });

    it('rejects private fields reached through citation macros but permits unused bibliography text', async () => {
        const xml = (variable: string) => `<style xmlns="http://purl.org/net/xbiblio/csl">
            <macro name="one"><text macro="two"/></macro><macro name="two"><if variable="${variable}"/></macro>
            <citation><layout><text macro="one"/></layout></citation>
            <bibliography><layout><text variable="note"/></layout></bibliography></style>`;
        for (const field of ['title abstract', 'note', 'keyword', 'id']) {
            f.style.getXML = () => xml(field);
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
        expect(f.format).not.toHaveBeenCalled();
        f.style.getXML = () => xml('author title citation-label');
        await prepare();
    });

    it('checks bibliography sort keys only when they can affect a citation number or year suffix', async () => {
        const xml = (field: string, options = '') => `<style>
            <citation ${options}><layout><text variable="${field}"/></layout></citation>
            <bibliography><sort><key variable="source"/></sort></bibliography></style>`;
        f.style.getXML = () => xml('author');
        await prepare();
        for (const style of [xml('citation-number'), xml('issued', 'disambiguate-add-year-suffix="true"')]) {
            f.style.getXML = () => style;
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
    });

    it('keeps a formatter failure and its private details out of the response', async () => {
        f.format.mockImplementationOnce(() => { throw new Error('private'); });
        expect(await handlePrepareCitationRequest(f.req)).toEqual({
            type: 'prepare_citation', request_id: 'req', error: 'Citation unavailable.', error_code: 'citation_unavailable',
        });
    });

    it('never looks up a work that is known only from the document', async () => {
        f.req.params.works = [{ itemData: EMBEDDED }];
        f.req.params.clusters[1].items = [{ work: 0 }];
        expect((await prepare()).works).toEqual([]);
        expect(f.get).not.toHaveBeenCalled();
    });

    it('keeps the order of an unsorted citation, note numbers and the abbreviation setting of the document', async () => {
        Object.assign(f.req.params, { style_id: 'http://www.zotero.org/styles/chicago-notes-bibliography', abbreviate: true });
        Object.assign(f.style, { styleID: f.req.params.style_id, class: 'note' });
        Object.assign(f.formatted, { styleId: f.req.params.style_id, styleClass: 'note' });
        Object.assign(f.req.params.clusters[1], { note_index: 4, unsorted: true });
        expect((await prepare()).style_class).toBe('note');
        expect(f.format.mock.calls[0][0]).toMatchObject({
            automaticJournalAbbreviations: true, clusters: [{ noteIndex: 0 }, { noteIndex: 4, unsorted: true }],
        });
    });

    it('accepts astral characters in labels but rejects lone surrogates and styling Word would lose', async () => {
        f.formatted.clusters[1] = { html: '(Rain 🌧)', rtf: '(Rain 🌧)' };
        expect((await prepare()).citations[0].plain).toBe('(Rain 🌧)');
        for (const html of ['<span style="font-variant:small-caps;">Rain</span>', '<a href="x">Rain</a>', 'a<br/>b', '<u>Rain</u>', '',
            '<span style="color:red;">Rain</span>', '<sc>Rain</sc>', '<div>Rain</div>']) {
            f.formatted.clusters[1] = { html, rtf: 'Rain' };
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
        for (const html of ['(Rain \ud800)', 'é'.repeat(8001)]) {
            f.formatted.clusters[1] = { html, rtf: html };
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'citation_unavailable' });
        }
    });

    it('keeps small caps on titles only, with original case, nested resets and other emphasis', async () => {
        const html = '<span style="font-variant:small-caps;">La<span style="font-variant:normal;">ke</span>'
            + '<b><i><sub>2</sub></i></b></span>, 42';
        const rtf = '{\\scaps La{\\scaps0{}ke}{\\b{}{\\i{}\\sub 2\\nosupersub{}}}}, 42';
        f.formatted.clusters[1] = { html, rtf };
        expect((await prepare()).citations[0]).toEqual({
            target: 1, plain: 'Lake2, 42', rtf, segments: [
                { text: 'La', formats: ['smallCaps'] },
                { text: 'ke', formats: [] },
                { text: '2', formats: ['b', 'i', 'sub', 'smallCaps'] },
                { text: ', 42', formats: [] },
            ],
        });
        for (const other of [rtf.replace('scaps0{}', 'scaps '), rtf.replace('scaps ', 'caps '), rtf.replace('La', 'LA')]) {
            f.formatted.clusters[1] = { html, rtf: other };
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
    });

    it('rejects RTF-only small caps and active links even on a small-caps title', async () => {
        const rtf = '{\\scaps Rain}';
        for (const html of ['Rain', '<span style="font-variant:small-caps;"><a href="x">Rain</a></span>']) {
            f.formatted.clusters[1] = { html, rtf };
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
    });

    it('checks nested emphasis, superscript, escapes, Unicode and format resets against the RTF', async () => {
        const html = '<i>A<span style="font-style:normal;">B</span>C</i> <sup>1</sup>é{}';
        const rtf = '{\\i{}A{\\i0{}B}C} \\super 1\\nosupersub{}\\uc0\\u233{}\\{\\}';
        f.formatted.clusters[1] = { html, rtf };
        expect((await prepare()).citations[0].plain).toBe('ABC 1é{}');
        for (const other of [rtf.replace('super', 'sub'), rtf.replace('B', 'D'), rtf + '}', rtf.slice(1), '{\\ul{}A}', '']) {
            f.formatted.clusters[1] = { html, rtf: other };
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'unsupported_format' });
        }
    });

    it('copies what a style can print about a work, and nothing else', () => {
        const source = {
            id: 21, type: 'book', title: 'Study of <i>Drosophila</i> and <span class="nocase">CO<sub>2</sub></span> at p < 0.05',
            volume: 3, publisher: ' ', note: 'private', custom: { note: 'x' }, author: [{ family: 'Writer', private: 'x' }, {}],
            issued: { 'date-parts': [[2024]], season: 'Summer', circa: true, private: 'x' }, 'original-date': { 'date-parts': [['1910']] }, URL: 'https://example.org/x',
            shortTitle: 'Study', abstract: 'private', keyword: 'private', director: [{ family: 'Marsh' }],
        };
        expect(citationItemData(source)).toEqual({
            type: 'book', title: source.title, 'title-short': 'Study', volume: '3', URL: 'https://example.org/x',
            author: [{ family: 'Writer' }], director: [{ family: 'Marsh' }],
            issued: { 'date-parts': [[2024]], season: 'Summer', circa: true }, 'original-date': { 'date-parts': [['1910']] },
        });
    });

    it('reads printed details from the lines of a note as citeproc does', () => {
        const read = (note: string) => citationItemData({ type: 'book', title: 'Dunes', note });
        expect(read('\ndirector: Marsh || Ida\ndirector: Reed Films\noriginal-date: 1910\ntitle: Other\nsecret: x\ntranslator: \nMy remark: private\ngenre: Essay')).toEqual({
            type: 'book', title: 'Dunes', director: [{ family: 'Marsh', given: 'Ida' }, { literal: 'Reed Films' }], 'original-date': { raw: '1910' },
        });
        expect(read('My remark {:type: report}{:number: 7}')).toEqual({ type: 'report', title: 'Dunes', number: '7' });
        expect(read('See {:genre: Essay\nURL: https://private.example/x}')).toEqual({ type: 'book', title: 'Dunes' });
        expect(read('private\nmore private\ngenre: Essay')).toEqual({ type: 'book', title: 'Dunes' });
    });

    it('keeps the canonical personal URI after unlink without relaxing installation checks', async () => {
        f.user.id = 42;
        f.host.URI.getCurrentUserURI = () => 'http://zotero.org/users/42';
        f.host.URI.getItemURI = () => f.host.URI.getCurrentUserURI() + '/items/' + f.work.key;
        const instance = buildZoteroInstanceWire([]);
        expect(instance).toMatchObject({ user_id: '42', sync_enabled: false });
        expect((await prepare()).works[0].uri).toBe('http://zotero.org/users/' + instance.user_id + '/items/WORK2222');
        f.user.key = 'aBc99999';
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'access_denied' });
    });

    it('checks a group PDF against the expected parent', async () => {
        f.req.params.works[1] = { library_ref: 'g123', zotero_key: f.pdf.key, work_key: f.work.key };
        f.beaver.searchableLibraryIds = [5];
        f.pdf.libraryID = f.work.libraryID = 5;
        expect((await prepare()).works[0].uri).toBe('http://zotero.org/groups/123/items/WORK2222');
    });

    it.each<[string, (p: Mutable) => void]>([
        ['library reference', p => { p.works[1].library_ref = 'g0'; }],
        ['style', p => { p.style_id = 'http://www.zotero.org/styles/../nature'; }],
        ['inherited style name', p => { p.style_id = 'constructor'; }],
        ['locale', p => { p.locale = 'fr_FR'; }],
        ['key', p => { p.works[1].work_key = 'short'; }],
        ['repeated work', p => { p.works.push({ library_ref: 'u', zotero_key: 'FILE2222', work_key: 'WORK2222' }); }],
        ['unknown metadata', p => { p.works[0] = { itemData: { type: 'book', abstract: 'x' } }; }],
        ['processor ID', p => { p.works[0] = { itemData: { type: 'book', id: 3 } }; }],
        ['work outside the list', p => { p.clusters[0].items[0].work = 2; }],
        ['label without locator', p => { p.clusters[1].items[0].label = 'page'; }],
        ['control character', p => { p.clusters[0].items[0].locator = '7\u0001'; }],
        ['author-only', p => { p.clusters[0].items[0]['author-only'] = true; }],
        ['empty cluster', p => { p.clusters[0].items = []; }],
        ['no target', p => { p.targets = []; }],
        ['repeated target', p => { p.targets = [1, 1]; }],
        ['target outside the list', p => { p.targets = [2]; }],
        ['size', p => { p.works[0].itemData.title = 'x'.repeat(8000); p.works = Array(90).fill(p.works[0]); }],
    ])('refuses an invalid %s before any lookup', async (_, change) => {
        const params = JSON.parse(JSON.stringify(f.req.params));
        change(params);
        f.req.params = params;
        expect(isPrepareCitationParams(params)).toBe(false);
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'invalid_params' });
        expect(f.get).not.toHaveBeenCalled();
    });

    it.each([
        ['scope', () => { f.beaver.searchableLibraryIds = []; }],
        ['account', () => { f.snapshot.session.user.id = 'other'; }],
        ['profile', () => { f.snapshot.data.profile.user_id = 'other'; }],
        ['installation', () => { f.user.key = 'aBc99999'; }],
        ['opt-in', () => { f.user.enabled = false; }],
    ] as const)('fails closed before lookup and on loss of %s while reading', async (_, revoke) => {
        f.get.mockImplementationOnce(async () => { revoke(); return f.work; });
        for (let i = 0; i < 2; i++) {
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'access_denied' });
        }
        expect(f.get).toHaveBeenCalledTimes(1);
        expect(f.format).not.toHaveBeenCalled();
    });

    it.each([
        ['scope revoked then restored', () => { f.beaver.libraryRevocations++; }],
        ['same user, new session', () => { f.snapshot.generation++; }],
        ['sync identity changed', () => { f.user.id++; }],
        ['work trashed', () => { f.work.deleted = true; }],
        ['work erased', () => { f.host.Items.getByLibraryAndKey = () => false; }],
        ['PDF trashed', () => { f.pdf.deleted = true; }],
        ['PDF reparented', () => { f.pdf.parentItemID++; }],
        ['foreign library', () => { f.work.libraryID++; }],
    ] as const)('discards a stale lookup when %s', async (_, change) => {
        viaPdf();
        f.work.loadAllData.mockImplementationOnce(async () => change());
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
        expect(f.format).not.toHaveBeenCalled();
    });

    it('rejects a mismatched parent before loading its metadata', async () => {
        viaPdf();
        f.pdf.parentItemID++;
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'work_not_found' });
        expect(f.work.loadAllData).not.toHaveBeenCalled();
    });

    it('names a missing style and refuses any other style, locale or class', async () => {
        f.format.mockReturnValueOnce({ ...f.formatted, styleId: 'other' });
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'style_unavailable' });
        for (const patch of [{ locale: 'fr-FR' }, { styleClass: 'note' }]) {
            f.format.mockReturnValueOnce({ ...f.formatted, ...patch });
            expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'citation_unavailable' });
        }
        f.format.mockClear();
        f.host.Styles.get.mockReturnValue(false);
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'style_unavailable' });
        expect(f.format).not.toHaveBeenCalled();
    });

    it('rejects a reply with other targets, works, text or fields', async () => {
        const data = await prepare();
        const change = (edit: (copy: any) => void) => {
            const copy = JSON.parse(JSON.stringify(data));
            edit(copy);
            return isPreparedCitation(copy, f.req.params);
        };
        expect(change(() => {})).toBe(true);
        for (const edit of [
            (d: any) => { d.field_code = 'ADDIN'; }, (d: any) => { d.citations[0].target = 0; },
            (d: any) => { d.citations = []; }, (d: any) => { d.citations[0].segments.pop(); },
            (d: any) => { d.citations[0].segments[0].formats = ['small-caps']; },
            (d: any) => { d.citations[0].segments[0].formats = ['smallCaps', 'smallCaps']; },
            (d: any) => { d.citations[0].segments[0].formats = ['sup', 'sub']; },
            (d: any) => { d.works[0].work = 0; }, (d: any) => { d.works = []; },
            (d: any) => { d.works[0].uri += 'X'; }, (d: any) => { d.works[0].uri = 'http://zotero.org/users/local/aBc99999/items/WORK2222'; },
            (d: any) => { d.works[0].itemData.id = 21; }, (d: any) => { d.works[0].itemData.note = 'x'; },
            (d: any) => { d.style_class = 'numeric'; }, (d: any) => { d.locale = 'fr-FR'; }, (d: any) => { d.style_id = 'other'; },
        ]) expect(change(edit)).toBe(false);
    });
});
