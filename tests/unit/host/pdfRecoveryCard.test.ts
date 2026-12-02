import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({ getTasksForItem: () => [], subscribeToTasks: () => () => {} }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => undefined }));

import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { PdfRecoveryJobSnapshot } from '../../../src/services/pdfRecovery/service';
import {
    pdfRecoveryCardModel,
    type PdfRecoveryPaper,
} from '../../../react/host/zotero/components/pdfRecovery/pdfRecoveryCardModel';
import { recoveryCandidates } from '../../../react/host/zotero/components/pdfRecovery/usePdfRecoveryCard';

const SD = 'www.sciencedirect.com';

const paper = (itemKey: string, needsPdf = true, siteHost = SD): PdfRecoveryPaper => ({
    libraryId: 1,
    itemKey,
    siteHost,
    title: `Paper ${itemKey}`,
    meta: 'Kim et al. 2025 · Energy Reports',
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
        expect(model).toMatchObject({
            state: 'offer',
            headline: '2 PDFs not downloaded',
            condition: 'ScienceDirect blocked the downloads',
            button: 'get',
        });
        expect(model.warning).toBeUndefined();
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B']);
        expect(pdfRecoveryCardModel([paper('A')], null)!.headline).toBe('1 PDF not downloaded');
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

    it('waits for the check without text buttons', () => {
        const checking = { host: SD, name: 'ScienceDirect', index: 1, count: 1 };
        const model = pdfRecoveryCardModel([paper('A')], job('checking', ['waiting'], { checking }))!;
        expect(model).toMatchObject({
            state: 'checking',
            headline: 'Opening ScienceDirect',
            condition: 'Complete the check if it asks',
        });
        expect(model.button).toBeUndefined();
    });

    it('names every site a paper is waiting on, and which check comes when', () => {
        const papers = [paper('A'), paper('W', true, 'onlinelibrary.wiley.com'), paper('S', true, 'papers.ssrn.com')];
        expect(pdfRecoveryCardModel(papers.slice(0, 2), null)!.condition).toBe('ScienceDirect and Wiley blocked the downloads');
        expect(pdfRecoveryCardModel(papers.slice(1, 2), null)!.condition).toBe('Wiley blocked the download');
        expect(pdfRecoveryCardModel(papers, null)!.condition).toBe('3 sites blocked the downloads');
        const checking = { host: 'papers.ssrn.com', name: 'SSRN', index: 2, count: 3 };
        expect(pdfRecoveryCardModel(papers, job('checking', ['added', 'waiting', 'waiting'], { checking }))!.headline)
            .toBe('Opening SSRN (2 of 3)');
        // A site only the window gets PDFs from: the window downloads them.
        const downloads = { host: 'onlinelibrary.wiley.com', name: 'Wiley', index: 1, count: 1, downloads: true };
        expect(pdfRecoveryCardModel(papers, job('checking', ['waiting', 'downloading', 'waiting'], { checking: downloads }))!)
            .toMatchObject({ state: 'checking', headline: 'Downloading from Wiley', condition: 'Complete the check if it asks' });
        expect(pdfRecoveryCardModel([], job('done', ['failed', 'failed'], {}, [SD, 'onlinelibrary.wiley.com']))!.warning)
            .toBe("ScienceDirect and Wiley didn't provide them");
        // The receipt names every site; only the offer's one line shortens them.
        expect(pdfRecoveryCardModel([], job('done', ['failed', 'failed', 'failed'], {}, [SD, 'onlinelibrary.wiley.com', 'papers.ssrn.com']))!.warning)
            .toBe("ScienceDirect, Wiley and SSRN didn't provide them");
    });

    it('after an unfinished check, says only the sites still to check need one', () => {
        const hosts = [SD, 'onlinelibrary.wiley.com', 'papers.ssrn.com'];
        const interrupted = job('interrupted', ['waiting', 'failed', 'added'], {}, hosts);
        const papers = [paper('A'), paper('B', true, hosts[1]), paper('C', false, hosts[2])];
        const model = pdfRecoveryCardModel(papers, interrupted)!;
        // The paper that failed for another reason is counted on line 2, and tried again from its row.
        expect(model).toMatchObject({ state: 'offer', condition: 'ScienceDirect blocked the download', warning: '1 failed' });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B']);
    });

    it('offers a paper that needs its PDF only since the job finished, instead of the receipt', () => {
        const finished = job('done', ['added']);
        expect(pdfRecoveryCardModel([paper('A', false)], finished)!.state).toBe('done');
        const model = pdfRecoveryCardModel([paper('A', false), paper('N', true, 'papers.ssrn.com')], finished)!;
        expect(model).toMatchObject({ state: 'offer', condition: 'SSRN blocked the download' });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['N']);
    });

    it("names only the sites whose check an offered paper still waits on, and offers the failed ones again", () => {
        // ScienceDirect's paper failed for another reason; SSRN's is new since the job.
        const model = pdfRecoveryCardModel([paper('A'), paper('N', true, 'papers.ssrn.com')], job('done', ['failed']))!;
        expect(model).toMatchObject({ state: 'offer', headline: '1 PDF not downloaded', condition: 'SSRN blocked the download', warning: '1 failed' });
        // Get PDF fetches only the paper waiting on a check; the failed one is tried again from its row.
        expect(model.fetch?.map((paper) => paper.itemKey)).toEqual(['N']);
        expect(model.rows.map((row) => [row.paper.itemKey, !!row.retry])).toEqual([['N', false], ['A', true]]);
        // A failed paper attached by hand since is no longer counted or offered again.
        const attached = pdfRecoveryCardModel([{ ...paper('A', false), hasPdf: true }, paper('N', true, 'papers.ssrn.com')], job('done', ['failed']))!;
        expect(attached.warning).toBeUndefined();
        expect(attached.rows.map((row) => row.paper.itemKey)).toEqual(['N']);
        // A failed paper in a library excluded since: no PDF, but not offered or counted either.
        const excluded = pdfRecoveryCardModel([{ ...paper('A', false), hasPdf: false }, paper('N', true, 'papers.ssrn.com')], job('done', ['failed']))!;
        expect(excluded.warning).toBeUndefined();
        expect(excluded.rows.map((row) => row.paper.itemKey)).toEqual(['N']);
        // The paper left waiting got its PDF elsewhere meanwhile: its site is no longer named.
        const interrupted = job('interrupted', ['waiting', 'failed'], {}, [SD, 'onlinelibrary.wiley.com']);
        const after = pdfRecoveryCardModel([paper('A', false), paper('B', true, 'onlinelibrary.wiley.com'), paper('N', true, 'papers.ssrn.com')], interrupted)!;
        expect(after.condition).toBe('SSRN blocked the download');
    });

    it("counts only the papers this run fetches, and keeps listing a paper still waiting on a check", () => {
        const items = job('downloading', ['added', 'failed', 'downloading']).items;
        items[0].inRun = false;
        items[1].inRun = false;
        const model = pdfRecoveryCardModel(
            [paper('A', false), paper('B'), paper('C'), paper('W', true, 'onlinelibrary.wiley.com')],
            { ...job('downloading', []), items },
        )!;
        expect(model).toMatchObject({ headline: 'Downloading 1 PDF', condition: '0 of 1 added', progress: { done: 0, total: 1 } });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B', 'C', 'W']);
    });

    it('shows each paper while downloading, unfolded', () => {
        const model = pdfRecoveryCardModel([paper('A'), paper('B'), paper('C')], job('downloading', ['added', 'downloading', 'waiting']))!;
        expect(model).toMatchObject({
            state: 'downloading',
            headline: 'Downloading 3 PDFs',
            condition: '1 of 3 added',
            progress: { done: 1, total: 3 },
        });
        expect(model.rows.map((row) => row.condition)).toEqual(['PDF added', 'Downloading', 'Up next']);
        // No row's own Try again while a job runs.
        expect(pdfRecoveryCardModel([], job('downloading', ['failed', 'downloading']))!.rows[0].retry).toBe(false);
    });

    it('is a receipt once done, and offers Try again for the papers that failed', () => {
        const done = pdfRecoveryCardModel([], job('done', ['added', 'added']))!;
        expect(done).toMatchObject({ state: 'done', headline: '2 PDFs added', condition: 'Attached to their items' });
        expect(done.button).toBeUndefined();
        expect(done.warning).toBeUndefined();
        expect(pdfRecoveryCardModel([], job('done', ['added']))!)
            .toMatchObject({ headline: '1 PDF added', condition: 'Attached to its item' });
        // Some added: the failed paper's Try again is its own, in the unfolded list.
        const partial = pdfRecoveryCardModel([paper('A', false), { ...paper('B'), pageUrl: 'https://doi.org/10.1/b' }, paper('C', false)], job('done', ['added', 'failed', 'added']))!;
        expect(partial).toMatchObject({ headline: '2 of 3 PDFs added', warning: '1 failed' });
        expect(partial.button).toBeUndefined();
        expect(partial.rows[1]).toMatchObject({ warning: 'Download failed · open in browser', retry: true });
        // All failed: Try again is the card's button, for every paper.
        const allFailed = pdfRecoveryCardModel([paper('A'), paper('B')], job('done', ['failed', 'failed']))!;
        expect(allFailed).toMatchObject({ button: 'retry', fetch: [{ itemKey: 'A' }, { itemKey: 'B' }] });
        expect(allFailed.rows.some((row) => row.retry)).toBe(false);
        // A paper the card can no longer get (its library excluded, or attached since) is not tried again.
        expect(pdfRecoveryCardModel([paper('A', false), paper('B')], job('done', ['failed', 'failed']))!.fetch?.map((p) => p.itemKey)).toEqual(['B']);
        expect(pdfRecoveryCardModel([paper('A', false)], job('done', ['failed']))!.button).toBeUndefined();
        expect(pdfRecoveryCardModel([paper('A', false), paper('B', false)], job('done', ['added', 'failed']))!.rows[1].retry).toBe(false);
        expect(pdfRecoveryCardModel([], job('done', ['failed']))!)
            .toMatchObject({ headline: 'PDF not downloaded', warning: "ScienceDirect didn't provide it" });
        expect(pdfRecoveryCardModel([], job('done', ['failed', 'failed']))!)
            .toMatchObject({ headline: 'PDFs not downloaded', warning: "ScienceDirect didn't provide them" });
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
        expect(result).toEqual([{ libraryRef: 'u', libraryId: 1, itemKey: 'KEY1', siteHost: 'www.sciencedirect.com' }]);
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

    it('is empty for an answer without such imports', () => {
        expect(recoveryCandidates([importAction({ proposed_data: { oa_status: 'closed' } })])).toEqual([]);
        expect(recoveryCandidates([])).toEqual([]);
    });
});
