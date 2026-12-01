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

const paper = (itemKey: string, needsPdf = true): PdfRecoveryPaper => ({
    libraryId: 1,
    itemKey,
    title: `Paper ${itemKey}`,
    meta: 'Kim et al. 2025 · Energy Reports',
    needsPdf,
});

const job = (phase: PdfRecoveryJobSnapshot['phase'], states: string[], extra: Partial<PdfRecoveryJobSnapshot> = {}): PdfRecoveryJobSnapshot => ({
    key: 'run-1',
    site: { host: 'www.sciencedirect.com', name: 'ScienceDirect' },
    phase,
    items: states.map((state, index) => ({ libraryId: 1, itemKey: String.fromCharCode(65 + index), state: state as any })),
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
        const model = pdfRecoveryCardModel('ScienceDirect', [paper('A'), paper('B'), paper('C', false)], null)!;
        expect(model).toMatchObject({
            state: 'offer',
            headline: '2 PDFs not downloaded',
            condition: 'ScienceDirect needs a quick human check',
            button: 'get',
        });
        expect(model.rows.map((row) => row.paper.itemKey)).toEqual(['A', 'B']);
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A')], null)!.headline).toBe('1 PDF not downloaded');
    });

    it('shows nothing when no paper needs a PDF and no job ran', () => {
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A', false)], null)).toBeNull();
        expect(pdfRecoveryCardModel('ScienceDirect', [], null)).toBeNull();
    });

    it('offers again, with the reason, after an unfinished check', () => {
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A')], job('interrupted', ['waiting'], { interruption: 'check_timeout' }))!)
            .toMatchObject({ state: 'offer', message: 'The check timed out. Get PDF to try again.' });
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A'), paper('B')], job('interrupted', ['waiting', 'waiting'], { interruption: 'check_timeout' }))!.message)
            .toBe('The check timed out. Get PDFs to try again.');
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A')], job('interrupted', ['waiting'], { interruption: 'check_closed' }))!.message)
            .toBe('The window was closed before the check finished.');
        expect(pdfRecoveryCardModel('ScienceDirect', [paper('A')], job('cancelled', ['waiting']))!.message).toBeUndefined();
    });

    it('waits for the check without text buttons', () => {
        const model = pdfRecoveryCardModel('ScienceDirect', [paper('A')], job('checking', ['waiting']))!;
        expect(model).toMatchObject({
            state: 'checking',
            headline: "Confirm you're human",
            condition: 'In the ScienceDirect window',
        });
        expect(model.button).toBeUndefined();
    });

    it('shows each paper while downloading, unfolded', () => {
        const model = pdfRecoveryCardModel('ScienceDirect', [paper('A'), paper('B'), paper('C')], job('downloading', ['added', 'downloading', 'waiting']))!;
        expect(model).toMatchObject({
            state: 'downloading',
            headline: 'Downloading 3 PDFs',
            condition: '1 of 3 added',
            progress: { done: 1, total: 3 },
        });
        expect(model.rows.map((row) => row.condition)).toEqual(['PDF added', 'Downloading', 'Up next']);
    });

    it('is a receipt once done, and offers Try again for the papers that failed', () => {
        const done = pdfRecoveryCardModel('ScienceDirect', [], job('done', ['added', 'added']))!;
        expect(done).toMatchObject({ state: 'done', headline: '2 PDFs added', condition: 'Attached to their items' });
        expect(done.button).toBeUndefined();
        expect(done.warning).toBeUndefined();
        expect(pdfRecoveryCardModel('ScienceDirect', [], job('done', ['added']))!)
            .toMatchObject({ headline: '1 PDF added', condition: 'Attached to its item' });
        const partial = pdfRecoveryCardModel('ScienceDirect', [paper('A'), { ...paper('B'), pageUrl: 'https://doi.org/10.1/b' }], job('done', ['added', 'failed', 'added']))!;
        expect(partial).toMatchObject({ headline: '2 of 3 PDFs added', warning: '1 failed', button: 'retry' });
        expect(partial.rows[1].warning).toBe('Download failed · open in browser');
        expect(pdfRecoveryCardModel('ScienceDirect', [], job('done', ['failed']))!)
            .toMatchObject({ headline: 'PDF not downloaded', warning: "ScienceDirect didn't provide it" });
        expect(pdfRecoveryCardModel('ScienceDirect', [], job('done', ['failed', 'failed']))!)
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
        expect(result?.site.host).toBe('www.sciencedirect.com');
        expect(result?.items).toEqual([{ libraryRef: 'u', libraryId: 1, itemKey: 'KEY1' }]);
    });

    it("takes the site the download ran into when OpenAlex names none", () => {
        const result = recoveryCandidates([
            importAction({ proposed_data: { oa_status: 'hybrid', publisher_host: null }, result_data: { blocked_host: 'www.sciencedirect.com' } }),
            importAction({ id: 'unknown', proposed_data: { oa_status: 'hybrid', publisher_host: null }, result_data: { zotero_key: 'K2' } }),
        ]);
        expect(result?.site.host).toBe('www.sciencedirect.com');
        expect(result?.items.map((item) => item.itemKey)).toEqual(['KEY1']);
    });

    it("takes the site this session's download ran into before the thread reloads with it", () => {
        const blockedThisSession = vi.fn((libraryId: number, itemKey: string) => (
            libraryId === 1 && itemKey === 'KEY1' ? 'www.sciencedirect.com' : undefined
        ));
        const result = recoveryCandidates([
            importAction({ proposed_data: { oa_status: 'hybrid', publisher_host: null, library_ref: null } }),
        ], blockedThisSession);
        expect(result?.site.host).toBe('www.sciencedirect.com');
        expect(blockedThisSession).toHaveBeenCalledWith(1, 'KEY1');
    });

    it('is null for an answer without such imports', () => {
        expect(recoveryCandidates([importAction({ proposed_data: { oa_status: 'closed' } })])).toBeNull();
        expect(recoveryCandidates([])).toBeNull();
    });
});
