import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({ getTasksForItem: () => [], subscribeToTasks: () => () => {} }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => undefined }));

import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { PdfRecoveryJobSnapshot } from '../../../src/services/pdfRecovery/service';
import {
    importCardLine,
    paperPdfStates,
    pdfRecoveryCardModel,
    VPN_FULL_TUNNEL_HINT,
    VPN_HINT,
    type PdfRecoveryPaper,
} from '../../../react/host/zotero/components/pdfRecovery/pdfRecoveryCardModel';
import { recoveryCandidates } from '../../../react/host/zotero/components/pdfRecovery/usePdfRecoveryCard';

const SD = 'www.sciencedirect.com';

const paper = (itemKey: string, needsPdf = true, siteHost = SD): PdfRecoveryPaper => ({
    libraryId: 1,
    itemKey,
    siteHost,
    needsPdf,
    hasPdf: !needsPdf,
});

const job = (
    phase: PdfRecoveryJobSnapshot['phase'],
    states: string[],
    extra: Partial<PdfRecoveryJobSnapshot> = {},
    hosts: string[] = [],
): PdfRecoveryJobSnapshot => ({
    key: 'run-1',
    phase,
    items: states.map((state, index) => ({ libraryId: 1, itemKey: String.fromCharCode(65 + index), siteHost: hosts[index] ?? SD, state: state as any, inRun: true })),
    ...extra,
});

function importAction(overrides: Record<string, any> = {}): AgentAction {
    return {
        id: overrides.id ?? 'action-1',
        action_type: 'import_item',
        status: overrides.status ?? 'applied',
        proposed_data: {
            source: { kind: 'identifier' },
            oa_status: 'gold',
            publisher_host: 'www.sciencedirect.com',
            library_ref: 'u',
            ...overrides.proposed_data,
        },
        result_data: overrides.result_data === null ? undefined : {
            library_id: 1,
            zotero_key: 'KEY1',
            attachment_status: 'failed',
            ...overrides.result_data,
        },
    } as unknown as AgentAction;
}

describe('pdfRecoveryCardModel', () => {
    it('offers the papers that still need a PDF', () => {
        const model = pdfRecoveryCardModel([paper('A'), paper('B'), paper('C', false)], null)!;
        expect(model).toMatchObject({ state: 'offer', text: 'ScienceDirect blocked 2 PDFs', button: 'get' });
        expect(model.fetch?.map((p) => p.itemKey)).toEqual(['A', 'B']);
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B']);
        expect(pdfRecoveryCardModel([paper('A')], null)!.text).toBe('ScienceDirect blocked 1 PDF');
    });

    it('shows nothing when no paper needs a PDF and no job ran', () => {
        expect(pdfRecoveryCardModel([paper('A', false)], null)).toBeNull();
        expect(pdfRecoveryCardModel([], null)).toBeNull();
    });

    it('offers again after an unfinished or cancelled check, as before it', () => {
        for (const phase of ['interrupted', 'cancelled'] as const) {
            expect(pdfRecoveryCardModel([paper('A')], job(phase, ['waiting']))!)
                .toEqual(pdfRecoveryCardModel([paper('A')], null));
        }
    });

    it('says which site it opens while the check runs, with no button', () => {
        const checking = { host: SD, name: 'ScienceDirect', index: 1, count: 1 };
        const model = pdfRecoveryCardModel([paper('A')], job('checking', ['waiting'], { checking }))!;
        expect(model).toMatchObject({ state: 'checking', text: 'Opening ScienceDirect…' });
        expect(model.button).toBeUndefined();
        expect(pdfRecoveryCardModel([paper('A')], job('checking', ['waiting']))!.text).toBe('Opening the site…');
    });

    it('names every site a paper is waiting on, and which check comes when', () => {
        const papers = [paper('A'), paper('W', true, 'onlinelibrary.wiley.com'), paper('S', true, 'papers.ssrn.com')];
        expect(pdfRecoveryCardModel(papers.slice(0, 2), null)!.text).toBe('ScienceDirect and Wiley blocked 2 PDFs');
        expect(pdfRecoveryCardModel(papers.slice(1, 2), null)!.text).toBe('Wiley blocked 1 PDF');
        expect(pdfRecoveryCardModel(papers, null)!.text).toBe('3 sites blocked 3 PDFs');
        const checking = { host: 'papers.ssrn.com', name: 'SSRN', index: 2, count: 3 };
        expect(pdfRecoveryCardModel(papers, job('checking', ['added', 'waiting', 'waiting'], { checking }))!.text)
            .toBe('Opening SSRN (2 of 3)…');
        // A site only the window gets PDFs from: the window downloads them.
        const downloads = { host: 'onlinelibrary.wiley.com', name: 'Wiley', index: 1, count: 1, downloads: true };
        expect(pdfRecoveryCardModel(papers, job('checking', ['waiting', 'downloading', 'waiting'], { checking: downloads }))!)
            .toMatchObject({ state: 'checking', text: 'Finding PDFs from Wiley…' });
    });

    it('after an unfinished check, offers the papers still to check and the failed ones together', () => {
        const hosts = [SD, 'onlinelibrary.wiley.com', 'papers.ssrn.com'];
        const interrupted = job('interrupted', ['waiting', 'failed', 'added'], {}, hosts);
        const papers = [paper('A'), paper('B', true, hosts[1]), paper('C', false, hosts[2])];
        const model = pdfRecoveryCardModel(papers, interrupted)!;
        expect(model).toMatchObject({ state: 'offer', text: 'ScienceDirect blocked 1 PDF · no PDF for 1', button: 'get' });
        expect(model.fetch?.map((p) => p.itemKey)).toEqual(['A', 'B']);
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B']);
    });

    it('shows a paper a stopped job left waiting as it is now, not as waiting', () => {
        // A got its PDF by hand after the job stopped; B's download failed and can be tried again.
        const model = pdfRecoveryCardModel([paper('A', false), paper('B')], job('interrupted', ['waiting', 'failed']))!;
        expect(model.state).toBe('done');
        const states = paperPdfStates(model);
        expect(states.has('1-A')).toBe(false);
        expect(states.get('1-B')).toMatchObject({ state: 'failed', actionable: true });
    });

    it('names the site a paper left waiting had moved on to', () => {
        const interrupted = job('interrupted', ['waiting'], {}, ['papers.ssrn.com']);
        expect(pdfRecoveryCardModel([paper('A', true, 'www.thelancet.com')], interrupted)!.text).toBe('SSRN blocked 1 PDF');
    });

    it('offers a removed PDF again only after a new attachment read confirms it is gone', () => {
        const finished = job('done', ['added']);
        finished.items[0].addedAt = 20;
        const missing = { ...paper('A'), actionId: 'import-a' };
        expect(pdfRecoveryCardModel([{ ...missing, checkedAt: 10 }], finished)?.state).toBe('done');
        expect(pdfRecoveryCardModel([{ ...missing, checkedAt: 20 }], finished)?.state).toBe('done');
        const current = { ...missing, checkedAt: 30 };
        expect(pdfRecoveryCardModel([current], finished)).toMatchObject({ state: 'offer', fetch: [current] });
        expect(pdfRecoveryCardModel([{ ...current, needsPdf: false }], finished)?.state).toBe('done');
    });

    it('offers a paper that needs its PDF only since the job finished, instead of the receipt', () => {
        const finished = job('done', ['added']);
        expect(pdfRecoveryCardModel([paper('A', false)], finished)!.state).toBe('done');
        const model = pdfRecoveryCardModel([paper('A', false), paper('N', true, 'papers.ssrn.com')], finished)!;
        expect(model).toMatchObject({ state: 'offer', text: 'SSRN blocked 1 PDF' });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['N']);
    });

    it('names only the sites whose check an offered paper still waits on', () => {
        // ScienceDirect's paper failed for another reason; SSRN's is new since the job.
        const model = pdfRecoveryCardModel([paper('A'), paper('N', true, 'papers.ssrn.com')], job('done', ['failed']))!;
        expect(model).toMatchObject({ state: 'offer', text: 'SSRN blocked 1 PDF · no PDF for 1' });
        expect(model.fetch?.map((p) => p.itemKey)).toEqual(['N', 'A']);
        expect(model.rows.map((row) => [row.paper.itemKey, !!row.retry])).toEqual([['N', false], ['A', true]]);
        // A failed paper attached by hand since is no longer counted or offered again.
        const attached = pdfRecoveryCardModel([{ ...paper('A', false), hasPdf: true }, paper('N', true, 'papers.ssrn.com')], job('done', ['failed']))!;
        expect(attached.text).toBe('SSRN blocked 1 PDF');
        expect(attached.rows.map((row) => row.paper.itemKey)).toEqual(['N']);
        // The paper left waiting got its PDF elsewhere meanwhile: its site is no longer named.
        const interrupted = job('interrupted', ['waiting', 'failed'], {}, [SD, 'onlinelibrary.wiley.com']);
        const after = pdfRecoveryCardModel([paper('A', false), paper('B', true, 'onlinelibrary.wiley.com'), paper('N', true, 'papers.ssrn.com')], interrupted)!;
        expect(after.text).toBe('SSRN blocked 1 PDF · no PDF for 1');
    });

    it('counts only the papers this run fetches, and keeps listing a paper still waiting on a check', () => {
        const items = job('downloading', ['added', 'failed', 'downloading']).items;
        items[0].inRun = false;
        items[1].inRun = false;
        const model = pdfRecoveryCardModel(
            [paper('A', false), paper('B'), paper('C'), paper('W', true, 'onlinelibrary.wiley.com')],
            { ...job('downloading', []), items },
        )!;
        expect(model).toMatchObject({ text: 'Finding PDFs (0 of 1 checked)', progress: { done: 0, total: 1 } });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B', 'C', 'W']);
    });

    it('gives each paper its PDF state while downloading, and no row its own button', () => {
        const model = pdfRecoveryCardModel([paper('A'), paper('B'), paper('C')], job('downloading', ['added', 'downloading', 'waiting']))!;
        expect(model).toMatchObject({ state: 'downloading', text: 'Finding PDFs (1 of 3 checked)', progress: { done: 1, total: 3 } });
        expect([...paperPdfStates(model).values()].map((state) => state.state)).toEqual(['added', 'downloading', 'waiting']);
        const failing = pdfRecoveryCardModel([paper('A')], job('downloading', ['failed', 'downloading']))!;
        expect(paperPdfStates(failing).get('1-A')).toMatchObject({ state: 'failed', actionable: false });
    });

    it('reports nothing once every PDF arrived, and offers Try again for the papers that failed', () => {
        const done = pdfRecoveryCardModel([], job('done', ['added', 'added']))!;
        expect(done).toMatchObject({ state: 'done' });
        expect(done.text).toBeUndefined();
        expect(done.button).toBeUndefined();
        // Some added: the tray says how many did not, and tries them again; so does each row.
        const partial = pdfRecoveryCardModel([paper('A', false), paper('B'), paper('C', false)], job('done', ['added', 'failed', 'added']))!;
        expect(partial).toMatchObject({ text: 'No PDF for 1 paper', button: 'retry', fetch: [{ itemKey: 'B' }] });
        expect(paperPdfStates(partial).get('1-B')).toMatchObject({ state: 'failed', actionable: true });
        const allFailed = pdfRecoveryCardModel([paper('A'), paper('B')], job('done', ['failed', 'failed']))!;
        expect(allFailed).toMatchObject({ text: 'No PDF for 2 papers', button: 'retry', fetch: [{ itemKey: 'A' }, { itemKey: 'B' }] });
        // A paper the card can no longer get (its library excluded, or attached since) is not tried again.
        expect(pdfRecoveryCardModel([paper('A', false), paper('B')], job('done', ['failed', 'failed']))!.fetch?.map((p) => p.itemKey)).toEqual(['B']);
        expect(pdfRecoveryCardModel([{ ...paper('A', false), hasPdf: false }], job('done', ['failed']))!.button).toBeUndefined();
        expect(pdfRecoveryCardModel([], job('done', ['failed']))!).toMatchObject({ text: 'No PDF for 1 paper' });
    });

    it('stops counting a paper as missing once it has its PDF, attached by hand after the job', () => {
        const fixed = pdfRecoveryCardModel([paper('A', false), paper('B')], job('done', ['failed', 'failed']))!;
        expect(fixed).toMatchObject({ state: 'done', text: 'No PDF for 1 paper', button: 'retry' });
        const allFixed = pdfRecoveryCardModel([paper('A', false), paper('B', false)], job('done', ['failed', 'failed']))!;
        expect(allFixed).toMatchObject({ state: 'done' });
        expect(allFixed.text).toBeUndefined();
        expect(allFixed.button).toBeUndefined();
    });
});

describe('the line under a collapsed import card', () => {
    it('offers the sites first, and the library prompt once their job has ended', () => {
        const offer = pdfRecoveryCardModel([paper('A')], null);
        expect(importCardLine(offer, 2)).toBe('tray');
        expect(importCardLine(offer, 2, true)).toBe('connect');
        const running = pdfRecoveryCardModel([paper('A')], job('downloading', ['downloading']));
        expect(importCardLine(running, 2)).toBe('tray');
        expect(importCardLine(running, 2, true)).toBe('tray');
        // A site PDF failed: the prompt takes the line; the row keeps its own Try again.
        const failed = pdfRecoveryCardModel([paper('A')], job('done', ['failed']));
        expect(importCardLine(failed, 2)).toBe('connect');
        expect(paperPdfStates(failed).get('1-A')).toMatchObject({ state: 'failed', actionable: true });
        // Every site PDF arrived: the receipt says nothing, so the prompt shows.
        expect(importCardLine(pdfRecoveryCardModel([paper('A', false)], job('done', ['added'])), 2)).toBe('connect');
        expect(importCardLine(null, 2)).toBe('connect');
    });

    it('keeps the tray without papers for a library', () => {
        expect(importCardLine(pdfRecoveryCardModel([paper('A')], job('done', ['failed'])), 0)).toBe('tray');
        expect(importCardLine(pdfRecoveryCardModel([paper('A', false)], job('done', ['added'])), 0)).toBeNull();
        expect(importCardLine(null, 0)).toBeNull();
    });
});

describe('the PDF state of an import card row', () => {
    it('offers a blocked paper its own Get PDF, and leaves papers with nothing to report out', () => {
        const states = paperPdfStates(pdfRecoveryCardModel([paper('A'), paper('B', false)], null));
        expect([...states.entries()].map(([key, state]) => [key, state.state, state.actionable])).toEqual([['1-A', 'blocked', true]]);
        expect(paperPdfStates(null).size).toBe(0);
    });

    it('offers no Get PDF on a row while a job runs', () => {
        const checking = { host: SD, name: 'ScienceDirect', index: 1, count: 1 };
        const model = pdfRecoveryCardModel([paper('A'), paper('W', true, 'onlinelibrary.wiley.com')], job('checking', ['waiting'], { checking }));
        expect(paperPdfStates(model).get('1-W')).toMatchObject({ state: 'blocked', actionable: false });
    });
});

describe('recoveryCandidates', () => {
    it('takes applied open-access imports on a tested site', () => {
        const result = recoveryCandidates([
            importAction(),
            importAction({ id: 'green', proposed_data: { oa_status: 'green' }, result_data: { zotero_key: 'K2' } }),
            importAction({ id: 'other', proposed_data: { publisher_host: 'www.cell.com' }, result_data: { zotero_key: 'K3' } }),
            importAction({ id: 'pending', status: 'pending', result_data: { zotero_key: 'K4' } }),
            importAction({ id: 'none', result_data: null }),
        ]);
        expect(result).toEqual([{ actionId: 'action-1', libraryRef: 'u', libraryId: 1, itemKey: 'KEY1', publisherHost: 'www.sciencedirect.com', siteHost: 'www.sciencedirect.com' }]);
    });

    it("takes each import's site, in the answer's order", () => {
        const result = recoveryCandidates([
            importAction({ id: 'wiley', proposed_data: { oa_status: 'hybrid', publisher_host: null }, result_data: { zotero_key: 'W1', blocked_host: 'onlinelibrary.wiley.com' } }),
            importAction({ id: 'sd' }),
            importAction({ id: 'ssrn', proposed_data: { oa_status: 'green', publisher_host: null }, result_data: { zotero_key: 'S1', blocked_host: 'papers.ssrn.com' } }),
            importAction({ id: 'wiley2', proposed_data: { oa_status: 'gold', publisher_host: 'agupubs.onlinelibrary.wiley.com' }, result_data: { zotero_key: 'W2', blocked_host: 'onlinelibrary.wiley.com' } }),
            // Failed at Wiley, but not on its check.
            importAction({ id: 'wiley3', proposed_data: { oa_status: 'gold', publisher_host: 'onlinelibrary.wiley.com' }, result_data: { zotero_key: 'W3' } }),
        ]);
        expect(result.map((candidate) => [candidate.itemKey, candidate.siteHost])).toEqual([
            ['W1', 'onlinelibrary.wiley.com'],
            ['KEY1', 'www.sciencedirect.com'],
            ['S1', 'papers.ssrn.com'],
            ['W2', 'onlinelibrary.wiley.com'],
        ]);
    });

    it("takes the site the download ran into when OpenAlex names none", () => {
        const result = recoveryCandidates([
            importAction({ proposed_data: { oa_status: 'hybrid', publisher_host: null }, result_data: { blocked_host: 'www.sciencedirect.com' } }),
            importAction({ id: 'unknown', proposed_data: { oa_status: 'hybrid', publisher_host: null }, result_data: { zotero_key: 'K2' } }),
        ]);
        expect(result.map((candidate) => [candidate.itemKey, candidate.siteHost])).toEqual([['KEY1', 'www.sciencedirect.com']]);
    });

    it("takes the site this session's download ran into before the thread reloads with it", () => {
        const blockedThisSession = vi.fn((libraryId: number, itemKey: string) => (
            libraryId === 1 && itemKey === 'KEY1' ? 'www.sciencedirect.com' : undefined
        ));
        const result = recoveryCandidates([
            importAction({ proposed_data: { oa_status: 'hybrid', publisher_host: null, library_ref: null } }),
        ], blockedThisSession);
        expect(result[0]?.siteHost).toBe('www.sciencedirect.com');
        expect(blockedThisSession).toHaveBeenCalledWith(1, 'KEY1');
    });

    it("tries the publisher's site first and the repository's copy, with its page and version, after it", () => {
        const pdf_candidates = [
            { page_url: 'https://doi.org/10.1016/s2542-5196(25)00025-7', version: 'publishedVersion' },
            { page_url: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' },
        ];
        const result = recoveryCandidates([
            importAction({ proposed_data: { oa_status: 'gold', publisher_host: null, pdf_candidates }, result_data: { blocked_host: 'www.thelancet.com' } }),
            // An import recorded before The Lancet was a recovery site: SSRN alone.
            importAction({ id: 'old', proposed_data: { oa_status: 'gold', publisher_host: null, pdf_candidates }, result_data: { zotero_key: 'K2', blocked_host: 'papers.ssrn.com' } }),
            // ScienceDirect's page is the item's own DOI link.
            importAction({ id: 'sd', proposed_data: { pdf_candidates }, result_data: { zotero_key: 'K3' } }),
        ]);
        const ssrn = { siteHost: 'papers.ssrn.com', pageUrl: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' };
        expect(result).toEqual([
            { actionId: 'action-1', libraryRef: 'u', libraryId: 1, itemKey: 'KEY1', publisherHost: null, siteHost: 'www.thelancet.com', fallbacks: [ssrn] },
            { actionId: 'old', libraryRef: 'u', libraryId: 1, itemKey: 'K2', publisherHost: null, ...ssrn },
            { actionId: 'sd', libraryRef: 'u', libraryId: 1, itemKey: 'K3', publisherHost: 'www.sciencedirect.com', siteHost: 'www.sciencedirect.com', fallbacks: [ssrn] },
        ]);
    });

    it('is empty for an answer without such imports', () => {
        expect(recoveryCandidates([importAction({ proposed_data: { oa_status: 'closed' } })])).toEqual([]);
        expect(recoveryCandidates([])).toEqual([]);
    });
});

describe("the card's library papers", () => {
    const libPaper = (itemKey: string, library: PdfRecoveryPaper['library'] = { waiting: false }, needsPdf = true): PdfRecoveryPaper => ({
        ...paper(itemKey, needsPdf, 'library'),
        hasPdf: false,
        library,
    });
    const live = { name: 'Harvard Library', state: 'live' as const };
    const signedOut = { name: 'Harvard Library', state: 'needs_sign_in' as const };

    it('offers the papers through the library, with a sign-in when it needs one', () => {
        expect(pdfRecoveryCardModel([libPaper('A'), libPaper('B')], null, live)).toMatchObject({
            state: 'offer', text: 'Try Harvard Library for 2 papers', button: 'get',
        });
        expect(pdfRecoveryCardModel([libPaper('A')], null, signedOut)).toMatchObject({
            state: 'offer', text: 'Try Harvard Library for 1 paper · Sign-in needed', button: 'get',
        });
        expect(pdfRecoveryCardModel([libPaper('A')], null, { ...live, state: 'unknown' })).toMatchObject({ button: 'get' });
    });

    it('offers another DOI lookup after restart and still flags a batch that includes a sign-in', () => {
        const saved = { ...live, state: 'unknown' as const };
        const retry = libPaper('A', { waiting: false, outcome: 'no_pdf', detail: 'doi_lookup_failed' });
        expect(pdfRecoveryCardModel([retry], null, saved)).toMatchObject({ button: 'retry' });
        expect(pdfRecoveryCardModel([retry], job('done', ['failed'], {}, ['library']), saved)).toMatchObject({ button: 'retry' });
        const signIn = libPaper('B', { waiting: false, outcome: 'needs_sign_in' });
        expect(pdfRecoveryCardModel([retry, signIn], null, saved)).toMatchObject({ button: 'get' });
    });

    it('asks for a publisher sign-in even when another publisher is live', () => {
        const papers = [libPaper('A', { waiting: false, outcome: 'needs_sign_in' })];
        expect(pdfRecoveryCardModel(papers, null, live)).toMatchObject({ button: 'get' });
        expect(pdfRecoveryCardModel(papers, job('done', ['failed'], {}, ['library']), live)).toMatchObject({ button: 'retry' });
    });

    it('offers sites and the library together with one Get button', () => {
        expect(pdfRecoveryCardModel([paper('S'), libPaper('A')], null, signedOut)).toMatchObject({
            state: 'offer', text: 'ScienceDirect blocked 1 PDF · 1 through Harvard Library', button: 'get',
        });
    });

    it('labels the full batch when a site retry accompanies a library sign-in', () => {
        const interrupted = job('interrupted', ['waiting', 'failed'], {}, ['library', SD]);
        const model = pdfRecoveryCardModel([libPaper('A'), paper('B')], interrupted, signedOut);
        expect(model).toMatchObject({ text: 'Try Harvard Library for 1 paper · no PDF for 1', button: 'get' });
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['A', 'B']);
    });

    it('says so when the sign-in timed out', () => {
        const timedOut = job('interrupted', ['waiting'], { signInTimedOut: true }, ['library']);
        expect(pdfRecoveryCardModel([libPaper('A')], timedOut, signedOut)).toMatchObject({ text: 'Sign-in timed out', button: 'retry' });
    });

    it('asks the user to sign in in the window, then counts downloads through the library', () => {
        const checking = { host: 'library', name: 'Harvard Library', index: 1, count: 1, signIn: true };
        expect(pdfRecoveryCardModel([libPaper('A')], job('checking', ['waiting'], { checking }, ['library']), signedOut))
            .toMatchObject({ state: 'checking', text: 'Sign in if prompted. Beaver will then look for the PDFs.' });
        expect(pdfRecoveryCardModel([libPaper('A'), libPaper('B')], job('downloading', ['added', 'downloading'], {}, ['library', 'library']), live))
            .toMatchObject({ state: 'downloading', text: 'Finding PDFs through Harvard Library (1 of 2 checked)' });
    });

    it('counts the papers the library window downloads', () => {
        const checking = { host: 'library', name: 'Harvard Library', index: 1, count: 1, downloads: true };
        const papers = [libPaper('A'), libPaper('B'), libPaper('C')];
        expect(pdfRecoveryCardModel(papers, job('checking', ['added', 'failed', 'downloading'], { checking }, ['library', 'library', 'library']), live))
            .toMatchObject({ state: 'checking', text: 'Finding PDFs through Harvard Library (2 of 3 checked)', progress: { done: 2, total: 3 } });
    });

    it('keeps all selected papers in the count when a mixed job moves to the institution', () => {
        const checking = { host: 'library', name: 'Harvard Library', index: 2, count: 2, downloads: true };
        const mixed = job('checking', ['added', 'added', 'downloading'], { checking }, ['onlinelibrary.wiley.com', 'library', 'library']);
        expect(pdfRecoveryCardModel([paper('A', true, 'onlinelibrary.wiley.com'), libPaper('B'), libPaper('C')], mixed, live))
            .toMatchObject({ state: 'checking', text: 'Finding PDFs through Harvard Library (2 of 3 checked)', progress: { done: 2, total: 3 } });
    });

    const limitNotice = 'To protect your access, Beaver paused library PDF downloads after 40 attempts today. Open articles in your browser or retry tomorrow.';

    it("says when Beaver's daily limit for the library kept papers from being tried", () => {
        const limited = libPaper('L', { outcome: 'daily_limit', waiting: false }, false);
        expect(pdfRecoveryCardModel([limited], null, live)).toMatchObject({
            state: 'done', text: limitNotice,
        });
        expect(paperPdfStates(pdfRecoveryCardModel([limited], null, live)).get('1-L')).toMatchObject({ state: 'library_ended' });
        // A batch reached the limit partway: the refused paper is the job's, and the tray still says why.
        const added = libPaper('A', { outcome: 'added', waiting: false }, false);
        const partway = pdfRecoveryCardModel([{ ...added, hasPdf: true }, limited], job('done', ['added', 'failed'], {}, ['library', 'library']), live);
        expect(partway).toMatchObject({ state: 'done', text: limitNotice });
        expect(partway!.button).toBeUndefined();
    });

    it('says why on the rows of an interrupted library job once the daily limit is reached', () => {
        // The user closed the sign-in window; other imports then reached the limit.
        const limited = (key: string) => libPaper(key, { outcome: 'daily_limit', waiting: false }, false);
        const model = pdfRecoveryCardModel([limited('A'), limited('B')], job('interrupted', ['waiting', 'waiting'], {}, ['library', 'library']), signedOut)!;
        expect(model).toMatchObject({ state: 'done', text: limitNotice });
        expect(paperPdfStates(model).get('1-A')).toMatchObject({ state: 'library_ended', actionable: true });
        expect(paperPdfStates(model).get('1-B')).toMatchObject({ state: 'library_ended', actionable: true });
    });

    it.each(['failed','waiting'] as const)('keeps the %s paper stopped by the limit when a site still offers PDFs', (state) => {
        // The job had both: the library's window was refused A at the limit; B still waits on its site's check.
        const limited = libPaper('A', { outcome: 'daily_limit', waiting: false }, false);
        const model = pdfRecoveryCardModel([limited, paper('B')], job('interrupted', [state, 'waiting'], {}, ['library', SD]), live)!;
        expect(model).toMatchObject({ state: 'offer', limitNotice, text: 'ScienceDirect blocked 1 PDF', button: 'get' });
        expect(model.fetch?.map((p) => p.itemKey)).toEqual(['B']);
        expect(paperPdfStates(model).get('1-A')).toMatchObject({ state: 'library_ended' });
    });

    it("shows a paper waiting for the library's turn, and one the library gave nothing, on its row", () => {
        const waiting = libPaper('W', { waiting: true }, false);
        const ended = libPaper('E', { outcome: 'no_pdf', waiting: false }, false);
        const model = pdfRecoveryCardModel([waiting, ended], null, live);
        expect(model).toMatchObject({ state: 'done' });
        const states = paperPdfStates(model);
        expect(states.get('1-W')).toMatchObject({ state: 'library_waiting', actionable: false });
        expect(states.get('1-E')).toMatchObject({ state: 'library_ended', actionable: true });
    });

    it('keeps a disabled library out of retries, including completed jobs', () => {
        expect(pdfRecoveryCardModel([], job('done', ['failed'], {}, ['library']), signedOut)).toBeNull();
    });

    it('keeps the site retry available without implying that every paper needs library sign-in', () => {
        const model = pdfRecoveryCardModel([libPaper('A'), paper('B')], job('done', ['failed', 'failed'], {}, ['library', SD]), signedOut);
        expect(model?.button).toBe('retry');
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['A', 'B']);
    });

    it('only retries eligible papers when the library reaches its limit', () => {
        const limited = libPaper('A', { outcome: 'daily_limit', waiting: false }, false);
        const other = paper('B');
        const model = pdfRecoveryCardModel([limited, other], job('done', ['failed', 'failed'], {}, ['library', SD]), live);
        expect(model).toMatchObject({ limitNotice, text: 'Retry other sites now.', button: 'retry', fetch: [other] });
    });

    it('takes a failed import with no recovery site through a connected library only', () => {
        const closed = importAction({ proposed_data: { oa_status: 'closed', publisher_host: 'www.nature.com' } });
        expect(recoveryCandidates([closed])).toEqual([]);
        expect(recoveryCandidates([closed], () => undefined, true)).toEqual([
            { actionId: 'action-1', libraryRef: 'u', libraryId: 1, itemKey: 'KEY1', publisherHost: 'www.nature.com', siteHost: 'library', fallbacks: undefined },
        ]);
        // A paper a recovery site can give goes to its site.
        expect(recoveryCandidates([importAction()], () => undefined, true).map((c) => c.siteHost)).toEqual([SD]);
    });
});

describe("the card's papers through a VPN", () => {
    const vpnPaper = (itemKey: string, needsPdf = true): PdfRecoveryPaper => ({ ...paper(itemKey, needsPdf, 'library'), hasPdf: !needsPdf });
    const vpn = { name: 'Humboldt-Universität zu Berlin', state: 'unknown' as const, vpn: true };

    it('asks the user to connect the VPN before getting PDFs', () => {
        const model = pdfRecoveryCardModel([vpnPaper('A'), vpnPaper('B')], null, vpn);
        expect(model).toMatchObject({ state: 'offer', text: VPN_HINT, button: 'get' });
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['A', 'B']);
        // Never a sign-in, and no library name in the line.
        expect(model?.text).not.toContain('Humboldt');
    });

    it('offers sites and VPN papers together with one Get button', () => {
        expect(pdfRecoveryCardModel([paper('S'), vpnPaper('A')], null, vpn)).toMatchObject({
            state: 'offer', text: 'ScienceDirect blocked 1 PDF · for 1, connect to your VPN first', button: 'get',
        });
    });

    it('keeps the VPN instruction when the only library paper is a retry', () => {
        const earlier = job('done', ['failed', 'failed'], {}, ['library', SD]);
        const model = pdfRecoveryCardModel([vpnPaper('A'), paper('B'), paper('C')], earlier, vpn);
        expect(model?.text).toBe(`ScienceDirect blocked 1 PDF · no PDF for 2. ${VPN_HINT}`);
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['C', 'A', 'B']);
    });

    it("keeps a failed site paper out of the VPN's Get PDFs", () => {
        const earlier = job('done', ['failed'], {}, [SD]);
        const model = pdfRecoveryCardModel([paper('A'), vpnPaper('B')], earlier, vpn);
        expect(model).toMatchObject({ state: 'offer', text: VPN_HINT, button: 'get' });
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['B']);
    });

    it('counts a retry without naming the library', () => {
        expect(pdfRecoveryCardModel([vpnPaper('A'), vpnPaper('B')], job('downloading', ['added', 'downloading'], {}, ['library', 'library']), vpn))
            .toMatchObject({ state: 'downloading', text: 'Finding PDFs (1 of 2 checked)' });
    });

    it('points to the full-tunnel option after a retry that got no PDF, with Try again', () => {
        const model = pdfRecoveryCardModel([vpnPaper('A'), vpnPaper('B', false)], job('done', ['failed', 'added'], {}, ['library', 'library']), vpn);
        expect(model).toMatchObject({ state: 'done', text: VPN_FULL_TUNNEL_HINT, button: 'retry' });
        expect(model?.fetch?.map((entry) => entry.itemKey)).toEqual(['A']);
    });

    it('leaves the VPN hint off a receipt that also has a site paper', () => {
        const mixed = job('done', ['failed', 'failed'], {}, [SD, 'library']);
        expect(pdfRecoveryCardModel([paper('A'), vpnPaper('B')], mixed, vpn)).toMatchObject({ state: 'done', text: 'No PDF for 2 papers', button: 'retry' });
    });

    it('says nothing once every retried paper has its PDF', () => {
        expect(pdfRecoveryCardModel([vpnPaper('A', false)], job('done', ['added'], {}, ['library']), vpn)).toMatchObject({ state: 'done' });
        expect(pdfRecoveryCardModel([vpnPaper('A', false)], job('done', ['added'], {}, ['library']), vpn)?.text).toBeUndefined();
    });
});
