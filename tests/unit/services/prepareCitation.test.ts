import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    isPrepareCitationParams, isPreparedCitation,
    type WSPrepareCitationRequest,
} from '@beaver/agent-core/protocol/prepareCitation';
import { buildZoteroInstanceWire } from '../../../src/services/zoteroInstanceWire';
import { handlePrepareCitationRequest } from '../../../src/services/agentDataProvider/handlePrepareCitationRequest';

const makeRequest = (): WSPrepareCitationRequest => ({
    event: 'prepare_citation_request', request_id: 'req', account_id: 'account',
    params: {
        local_user_key: 'aBc12345', library_ref: 'u', zotero_key: 'WORK2222', work_key: 'WORK2222',
        style_id: 'http://www.zotero.org/styles/apa', locale: 'en-US',
    },
});

function fixture() {
    const req = makeRequest();
    const snapshot = {
        generation: 1, session: { user: { id: 'account' } }, data: { profile: { user_id: 'account' } }, scopeReady: true,
    };
    const work = {
        id: 21, key: req.params.work_key, libraryID: 1, deleted: false,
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
        clusters: [{ html: '(A &amp; B, 2024)', rtf: '(A & B, 2024)' }],
        itemData: { 21: { id: 21, type: 'book', abstract: 'sensitive', note: 'private' } },
    };
    const format = vi.fn(() => formatted);
    const beaver = {
        data: { env: 'development' }, account: { getGeneration: () => snapshot.generation, getSnapshot: () => snapshot },
        libraryScopeInitialized: true, searchableLibraryIds: [1], libraryRevocations: 0,
        citationService: { formatCitationSequence: format },
    };
    const user = { key: req.params.local_user_key, id: 0, enabled: true };
    const host = {
        Beaver: beaver, Libraries: { userLibraryID: 1 },
        Groups: { getLibraryIDFromGroupID: () => 5, getGroupIDFromLibraryID: () => 123 },
        Users: { getLocalUserKey: () => user.key, getCurrentUserID: () => user.id },
        Prefs: { get: () => user.enabled }, Styles: { get: () => ({}) },
        Items: { getByLibraryAndKeyAsync: get, getByLibraryAndKey: lookup },
        URI: {
            getCurrentUserURI: () => 'http://zotero.org/users/local/' + user.key,
            getItemURI: () => 'http://zotero.org/' + (work.libraryID === 1 ? 'users/local/' + user.key : 'groups/123') + '/items/' + work.key,
        },
    };
    vi.stubGlobal('Zotero', host);
    return { req, host, work, pdf, snapshot, user, beaver, get, format, formatted };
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

describe('connected library citation preparation', () => {
    it('accepts astral characters in prepared citation text but rejects lone surrogates', async () => {
        f.formatted.clusters[0] = { html: '(Rain 🌧)', rtf: '(Rain 🌧)' };
        const data = await prepare();
        expect(data.plain_citation).toBe('(Rain 🌧)');
        f.formatted.clusters[0] = { html: '(Rain \ud800)', rtf: '(Rain \ud800)' };
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
    });

    it('flattens Zotero title formatting only in the fallback and still rejects foreign markup', async () => {
        const title = 'Study of <i>Drosophila</i> and <span class="nocase">CO<sub>2</sub></span> at p < 0.05';
        const metadata = Object.assign(f.formatted.itemData[21], { title, 'title-short': '<b>Study</b>' });
        const data = await prepare();
        expect(data.field_code).toContain('Study of Drosophila and CO2 at p < 0.05');
        expect(data.field_code).toContain('"title-short":"Study"');
        expect(metadata.title).toBe(title);
        metadata.title = '<w:instrText>instruction</w:instrText>';
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
    });

    it('renders one linked item, without guessing a page or exporting private notes', async () => {
        Object.assign(f.formatted.itemData[21], {
            author: [{ family: 'Writer' }], issued: { 'date-parts': [[2024]] },
            custom: { note: 'sensitive' }, unrelatedMetadata: 'private',
        });
        const data = await prepare();
        expect(data.field_code).toContain('Writer');
        expect(data.field_code).toContain('date-parts');
        expect(data.plain_citation).toBe('(A & B, 2024)');
        expect(data.field_code).not.toMatch(/sensitive|private|locator/);
        expect(data.uri).toBe('http://zotero.org/users/local/aBc12345/items/WORK2222');
    });

    it('keeps the canonical personal URI after unlink without relaxing installation checks', async () => {
        f.user.id = 42;
        f.host.URI.getCurrentUserURI = () => 'http://zotero.org/users/42';
        f.host.URI.getItemURI = () => f.host.URI.getCurrentUserURI() + '/items/' + f.work.key;
        const instance = buildZoteroInstanceWire([]);
        expect(instance).toMatchObject({ user_id: '42', sync_enabled: false });
        expect((await prepare()).uri).toBe('http://zotero.org/users/' + instance.user_id + '/items/WORK2222');
        f.user.key = 'aBc99999';
        expect(await handlePrepareCitationRequest(f.req)).toMatchObject({ error_code: 'access_denied' });
    });

    it('checks a group PDF against the expected parent and formats the confirmed page only', async () => {
        Object.assign(f.req.params, { library_ref: 'g123', zotero_key: f.pdf.key, locator: 'iv' });
        f.beaver.searchableLibraryIds = [5];
        f.pdf.libraryID = f.work.libraryID = 5;
        const data = await prepare();
        expect(data.uri).toBe('http://zotero.org/groups/123/items/WORK2222');
        expect(f.format).toHaveBeenCalledWith({
            styleId: f.req.params.style_id, locale: 'en-US', embeddedItems: {},
            clusters: [{ items: [{ id: 21, label: 'page', locator: 'iv' }], noteIndex: 0 }],
        });
    });

    it.each([
        { library_ref: '1' }, { library_ref: 'g0' }, { library_id: 1 }, { style_id: 'apa' }, { locale: 'fr-FR' },
        { zotero_key: 'short' }, { work_key: null }, { locator: null }, { locator: '1–2' }, { locator: '1'.repeat(17) },
    ])('refuses invalid or ambiguous inputs before lookup (%j)', async patch => {
        Object.assign(f.req.params, patch);
        expect(isPrepareCitationParams(f.req.params)).toBe(false);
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
        f.req.params.zotero_key = f.pdf.key;
        f.work.loadAllData.mockImplementationOnce(async () => change());
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
        expect(f.format).not.toHaveBeenCalled();
    });

    it('rejects a mismatched parent before loading its metadata', async () => {
        f.req.params.zotero_key = f.pdf.key;
        f.pdf.parentItemID++;
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
        expect(f.work.loadAllData).not.toHaveBeenCalled();
    });

    it('refuses style or locale fallback and oversized results', async () => {
        for (const patch of [{ styleId: 'other' }, { locale: 'fr-FR' }, { styleClass: 'note' }]) {
            f.format.mockReturnValueOnce({ ...f.formatted, ...patch });
            expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
        }
        f.formatted.clusters[0].html = 'é'.repeat(1025);
        expect(await handlePrepareCitationRequest(f.req)).not.toHaveProperty('data');
    });

    it('rejects extra instructions and inconsistent field identities, notes, IDs and text', async () => {
        const data = await prepare();
        const code = data.field_code;
        for (const invalid of [
            code.replace('"type":"book"', '"type":"book","custom":{"note":"x"}'),
            code.replace('"type":"book"', '"type":"book","author":[{"private":"x"}]'),
            code.replace('"type":"book"', '"type":"book","issued":{"raw":{"note":"x"}}'),
            code.trim(), code + ' ADDIN ', code.replace('ADDIN', 'DDE'), code.replace('CSL_CITATION', 'OTHER'),
            code.replace('{"citationID"', '{"extra":true,"citationID"'),
            code.replace('{"citationID"', '{"citationID":"abcdefgh","citationID"'),
            code.replace(data.citation_id, 'different'), code.replace('"id":21', '"id":22'),
            code.replace('"itemData":{"id":21', '"itemData":{"id":22'), code.replace(data.uri, data.uri + 'X'),
            code.replace('"noteIndex":0', '"noteIndex":1'), code.replace('"plainCitation":"', '"plainCitation":"x'),
            code.replace('"id":21', '"locator":"2","id":21'), code.replace('book', 'é'.repeat(17000)),
        ]) {
            expect(isPreparedCitation({ ...data, field_code: invalid }, f.req.params)).toBe(false);
        }
    });
});
