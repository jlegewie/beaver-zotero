// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reportFailedConnect, testLibraryAccess } from '../../../src/services/pdfRecovery/libraryTest';
import { matchTestPaper, testCases, testTrace } from '../../../src/services/pdfRecovery/libraryTestReport';

const mocks = vi.hoisted(() => ({
    enabled: true, post: vi.fn(), publicFile: vi.fn(), cleanup: vi.fn(), extract: vi.fn(), visit: vi.fn(),
}));
vi.mock('../../../src/utils/prefs', () => ({ getPref: () => mocks.enabled }));
vi.mock('@beaver/agent-core/transport/clients/accountService', () => ({ accountService: { post: mocks.post } }));
vi.mock('../../../src/beaver-extract', () => ({ BeaverExtractor: class { extract = mocks.extract; } }));
vi.mock('../../../src/services/pdfAttachmentFetch', () => ({
    downloadAttachmentFile: mocks.publicFile, discardDownloadedFile: mocks.cleanup,
}));
vi.mock('../../../src/services/pdfRecovery/library/attempt', () => ({ runLibraryAttempt: mocks.visit }));
vi.mock('../../../src/services/pdfRecovery/siteBrowserSource', () => ({ windowSiteBrowser: () => ({}) }));

function setup() {
    const user = { id: 'qa' };
    const profile = { user_id: user.id, has_authorized_free_access: true };
    const account = { getGeneration: () => 1, getSnapshot: () => ({ data: { profile }, session: { user } }), subscribe: vi.fn() };
    (Zotero as any).Beaver = { account, pluginVersion: '0.33.0' };
    let dismiss = () => {};
    const selection = {
        present: vi.fn(async (end: () => void) => { dismiss = end; return document; }),
        close: () => dismiss(), clearPage: vi.fn(),
    };
    const browser = new AbortController();
    const win = { keepOpen: vi.fn(), signal: browser.signal, browser: async () => ({}), close: () => browser.abort(), endedBy: () => 'beaver' };
    let remaining = 20;
    const library = {
        selection, standard: { blocksSearch: () => false }, connected: () => true, name: () => 'Test University',
        kind: () => 'saml', connectionVersion: 1, remainingToday: () => remaining, dailyLimitReached: () => remaining <= 0,
        state: () => 'unknown', signInLink: () => 'https://example.invalid', signInHere: vi.fn(),
        openWindow: () => ({ window: win }), closeWindow: win.close, useSelectionPanel: (f: () => void) => f(),
        attemptHere: vi.fn(async (_ref, options, visit) => {
            --remaining;
            return visit({ ...options, onStep: vi.fn() });
        }),
    };
    const recovery = { runSelection: (f: () => void) => f() };
    return { selection, library, account, profile, win, run: () => testLibraryAccess(recovery as any, library as any) };
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.enabled = true;
    mocks.post.mockResolvedValue({ accepted: true });
    mocks.visit.mockImplementation(async (_, opt) => {
        opt.onStep('sign_in', { host: 'login.private.invalid' });
        opt.onResponse('private.invalid', 303);
        opt.onResponse('www.aeaweb.org', 200);
        opt.onMenuLink('pubs.aeaweb.org');
        return { status: 'pdf', bytes: new Uint8Array([1, 2]), host: 'www.aeaweb.org', url: 'https://private.invalid/path' };
    });
    mocks.extract.mockResolvedValue({ mode: 'markdown', document: { pages: [{ markdown: 'Confidential text ' + testCases[0].doi }] } });
    mocks.publicFile.mockResolvedValue(null);
    document.body.innerHTML = '<div id="pdf-selection"></div>';
});

describe('prepared publisher test', () => {
    it('does not start with the preference off, an unconnected library, or an unfinished account', async () => {
        const { run, library, profile } = setup();
        mocks.enabled = false;
        await run();
        mocks.enabled = true;
        profile.has_authorized_free_access = false;
        await run();
        profile.has_authorized_free_access = true;
        library.kind = () => 'vpn';
        await run();
        library.kind = () => 'saml';
        library.connected = () => false;
        await run();
        expect(library.selection.present).not.toHaveBeenCalled();
        expect(mocks.post).not.toHaveBeenCalled();
    });

    it('reports only the fixed cases and safe milestones, distinguishing a file from a match', async () => {
        const { run, library } = setup();
        await run();
        expect(library.attemptHere).toHaveBeenCalledTimes(14);
        expect(mocks.publicFile).toHaveBeenCalledTimes(6);
        expect(mocks.cleanup).toHaveBeenCalledTimes(6);
        expect(mocks.post).toHaveBeenCalledOnce();
        const [url, body, opts] = mocks.post.mock.calls[0];
        expect(url).toBe('/api/v1/account/library-access-test');
        expect(body).toMatchObject({ state: 'completed', method: 'saml', remaining_start: 20, remaining_end: 6 });
        expect(body.results.map((x: any) => x.case_id)).toEqual([
            'EL1', 'WI1', 'SP1', 'TF1', 'OX2', 'SG1', 'NT1', 'IE1', 'AE1', 'SP2', 'OX1', 'TF2', 'EL2', 'SGO2',
            'MDO1', 'FRO1', 'SPO1', 'IEO1', 'FRO2', 'ELO1',
        ]);
        expect(new Set(testCases.map(paper => paper.doi)).size).toBe(20);
        expect(new Set(testCases.map(paper => paper.publisher)).size).toBe(11);
        expect(body.results[0]).toMatchObject({ verification: 'doi', bytes: 2, outcome: 'pdf' });
        expect(body.results[1].verification).toBe('unverified');
        expect(body.results[0].steps).toMatchObject([
            { step: 'sign_in' }, { step: 'response', host: 'www.aeaweb.org', http_status: 200 }, { step: 'menu', host: 'pubs.aeaweb.org' },
        ]);
        expect(JSON.stringify(body)).not.toMatch(/private|https:|Confidential|Uint8Array|itemKey|libraryId/);
        expect(opts).toMatchObject({ singleAttempt: true, expectedAccountId: 'qa', privateErrors: true });
        expect(document.body.textContent).toContain('20 of 20 checked · 1 matching PDF');
        expect(document.body.textContent).toContain('Report accepted');
        expect(document.body.textContent).not.toMatch(/saved|Show in Zotero|Review retries/);
    });

    it.each(['signed_in', 'publisher_down', 'timed_out', 'not_enabled'])('uses the OpenAthens sign-in result (%s)', async outcome => {
        const { run, library, win } = setup();
        library.kind = () => 'openathens';
        const continues = outcome === 'signed_in' || outcome === 'publisher_down';
        library.signInHere.mockResolvedValue({ outcome, window: outcome === 'signed_in' ? { window: win } : null });
        await run();
        expect(library.signInHere).toHaveBeenCalledOnce();
        expect(mocks.visit).toHaveBeenCalledTimes(continues ? 14 : 0);
        const report = mocks.post.mock.calls[0][1];
        expect(report.state).toBe(continues ? 'completed' : 'stopped');
        expect(report.results[0].steps[0].step).toBe('sign_in');
        if (!continues) expect(document.body.textContent).toContain('0 of 20 checked');
    });

    it('records a browser deadline before the first paper as a skipped check', async () => {
        const { run, win } = setup();
        win.endedBy = () => 'timeout';
        win.browser = async () => { win.close(); return {}; };
        await run();
        expect(mocks.visit).not.toHaveBeenCalled();
        expect(mocks.post.mock.calls[0][1].results).toMatchObject([{ outcome: 'skipped', reason: 'timeout' }]);
        expect(document.body.textContent).toContain('0 of 20 checked');
    });

    it.each(['timeout', 'beaver'])('reports a timeout only when the browser deadline expired (%s)', async end => {
        const { run, win } = setup();
        win.endedBy = () => end;
        mocks.visit.mockImplementationOnce(async () => { win.close(); return { status: 'cancelled' }; });
        await run();
        expect(mocks.post.mock.calls[0][1].results[0].reason).toBe(end === 'timeout' ? 'timeout' : 'unavailable');
    });

    it('stops after a rate limit, preserves failed page classification and never includes page paths', async () => {
        const { run } = setup();
        mocks.visit.mockResolvedValue({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_refused',
            page: { type: 'article', path: '/private' }, host: 'link.springer.com', httpStatus: 429 });
        await run();
        expect(mocks.visit).toHaveBeenCalledOnce();
        const body = mocks.post.mock.calls[0][1];
        expect(body.state).toBe('stopped');
        expect(body.results[0]).toMatchObject({ page_type: 'article', http_status: 429, detail: 'pdf_link_refused' });
        expect(JSON.stringify(body)).not.toContain('/private');
        expect(mocks.publicFile).not.toHaveBeenCalled();
    });

    it('sends a partial report on Stop and keeps dismissal private', async () => {
        const { run, win } = setup();
        mocks.visit.mockImplementationOnce(async () => { document.querySelector('button')!.click(); return { status: 'cancelled' }; });
        await run();
        expect(win.signal.aborted).toBe(true);
        expect(document.body.textContent).toContain('0 of 20 checked');
        expect(mocks.post.mock.calls[0][1]).toMatchObject({ state: 'stopped', results: [{ outcome: 'cancelled', reason: 'stopped' }] });
        const fresh = setup();
        mocks.visit.mockImplementationOnce(async () => { fresh.selection.close(); return { status: 'cancelled' }; });
        await fresh.run();
        expect(mocks.post).toHaveBeenCalledOnce();
    });

    it('stops dispatch on account switch during auth, and does not claim a receipt', async () => {
        const { run, profile } = setup();
        mocks.post.mockImplementation(async (_path, _body, opts) => {
            profile.user_id = 'other';
            opts.assertDispatch();
            return { accepted: true };
        });
        await run();
        expect(document.body.textContent).toContain('could not confirm');
        expect(mocks.post).toHaveBeenCalledOnce();
    });

    it('skips institutional cases after exhaustion and still runs all public controls', async () => {
        const { run, library } = setup();
        library.dailyLimitReached = () => library.attemptHere.mock.calls.length >= 2;
        await run();
        expect(library.attemptHere).toHaveBeenCalledTimes(2);
        expect(mocks.post.mock.calls[0][1].results[2]).toMatchObject({ outcome: 'skipped', reason: 'daily_limit' });
        expect(mocks.publicFile).toHaveBeenCalledTimes(6);
    });

    it('dismisses results on account change and releases the listener', async () => {
        const { run, account, profile } = setup();
        const unsubscribe = vi.fn();
        account.subscribe.mockReturnValue(unsubscribe);
        await run();
        expect(unsubscribe).not.toHaveBeenCalled();
        account.subscribe.mock.calls[0][0]({
            session: { user: { id: 'other' } }, data: { profile: { ...profile, user_id: 'other' } },
        });
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('explains a busy browser without sending an empty report', async () => {
        const { run, library } = setup();
        library.useSelectionPanel = () => {};
        await run();
        expect(document.body.textContent).toContain('Library window busy');
        expect(mocks.post).not.toHaveBeenCalled();
    });

    it('lets Stop leave the browser queue before the previous task ends', async () => {
        const { run, library } = setup();
        library.useSelectionPanel = () => new Promise<void>(() => document.querySelector('button')!.click());
        await run();
        expect(document.body.textContent).toContain('No report sent');
        expect(mocks.post).not.toHaveBeenCalled();
    });

    it('does not call an interrupted match unreadable', async () => {
        const { run } = setup();
        mocks.extract.mockImplementationOnce(() => { document.querySelector('button')!.click(); throw Error(); });
        await run();
        const result = mocks.post.mock.calls[0][1].results[0];
        expect(result.outcome).toBe('cancelled');
        expect(result.verification).toBeUndefined();
    });

    it('bounds traces and requires a full DOI or title outside the references', () => {
        const c = testCases[0];
        const trace = testTrace(c);
        for (let i = 0; i < 60; i++) trace.record('check');
        expect(trace.result.steps).toHaveLength(32);
        expect(trace.result.truncated).toBe(true);
        expect(matchTestPaper(c, c.doi + '99')).toBe('unverified');
        for (const heading of ['References', '## 7. References', '**References**', 'References and Notes']) {
            expect(matchTestPaper(c, 'A different paper\n' + heading + '\n[1] ' + c.doi)).toBe('unverified');
        }
        expect(matchTestPaper(c, 'Retraction 10.2222/other\n' + c.title)).toBe('unverified');
        expect(matchTestPaper(c, c.title.replaceAll(' ', '\n'))).toBe('title');
    });
});

describe('failed Connect report', () => {
    const trials = [{ publisher: 'springer', outcome: 'refused', phase: 'idp', elapsed_ms: 2100, http_status: 400 },
        { publisher: 'elsevier', outcome: 'closed', phase: 'before', elapsed_ms: 10, http_status: 0 }];
    const failed = () => {
        const { library, account } = setup();
        return { account, library: Object.assign(library, { failedConnect: () => ({ outcome: 'refused', trials }) as any }) };
    };

    it('sends the outcome of each publisher and returns the reference', async () => {
        const reference = await reportFailedConnect(failed().library as any);
        expect(mocks.post).toHaveBeenCalledOnce();
        const [url, body, opts] = mocks.post.mock.calls[0];
        expect(url).toBe('/api/v1/account/library-connect-report');
        expect(JSON.parse(JSON.stringify(body))).toEqual({
            version: 1, run_id: expect.any(String), plugin_version: '0.33.0', zotero_major: expect.toSatisfy((v: unknown) => v === null || typeof v === 'number'),
            platform: expect.any(String), method: 'saml', institution: 'Test University', outcome: 'refused',
            trials: [trials[0], { publisher: 'elsevier', outcome: 'closed', phase: 'before', elapsed_ms: 10 }],
        });
        expect(body.run_id.slice(0, 8)).toBe(reference);
        expect(opts).toMatchObject({ singleAttempt: true, expectedAccountId: 'qa', privateErrors: true });
    });

    it('gives no reference when Beaver did not accept it', async () => {
        mocks.post.mockRejectedValue(new Error('404'));
        expect(await reportFailedConnect(failed().library as any)).toBeNull();
    });

    it('sends nothing with the preference off or without a failed Connect', async () => {
        const { library } = failed();
        mocks.enabled = false;
        await reportFailedConnect(library as any);
        mocks.enabled = true;
        library.failedConnect = () => null;
        await reportFailedConnect(library as any);
        expect(mocks.post).not.toHaveBeenCalled();
    });
});
