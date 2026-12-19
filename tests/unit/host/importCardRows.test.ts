import { describe, expect, it } from 'vitest';
import type { AgentAction, ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import {
    buildImportActions,
    countImports,
    importCardHeading,
    importStatus,
    rowPdfView,
} from '../../../react/host/zotero/components/importCard/importCardRows';

let counter = 0;
const imp = (overrides: Record<string, any> = {}): ItemCreatingAgentAction => ({
    id: `a${++counter}`,
    run_id: 'run-1',
    toolcall_id: 'citations',
    action_type: 'import_item',
    status: 'pending',
    proposed_data: { source: { kind: 'external', input: `W${counter}`, external_id: `W${counter}` } },
    ...overrides,
}) as ItemCreatingAgentAction;

const options = (counts: Record<string, number> = {}) => ({
    references: {},
    citationCount: (action: ItemCreatingAgentAction) => counts[action.id] ?? 0,
});

const heading = (actions: ItemCreatingAgentAction[], extra: Parameters<typeof importCardHeading>[1] = {}) =>
    importCardHeading(countImports(actions), extra);

it('counts a citation matched to an existing item only once, including after acknowledgement', () => {
    const cited = imp();
    const matches = new Map([[cited.id, { library_id: 1, zotero_key: 'KEY' }]]);
    expect(countImports([cited], matches)).toMatchObject({ pending: 0, inLibrary: 1, imported: 0 });
    expect(countImports([{ ...cited, status: 'applied' }], matches)).toMatchObject({ inLibrary: 0, imported: 1 });
});

describe('importStatus', () => {
    it('tells an item already in the library, an unconfirmed one and a failed undo from a failed import', () => {
        expect(importStatus(imp({ status: 'error', error_details: { error_code: 'already_in_library' } }))).toBe('in_library');
        expect(importStatus(imp({ status: 'error', error_details: { outcome: 'unconfirmed' } }))).toBe('unconfirmed');
        expect(importStatus(imp({ status: 'error', result_data: { zotero_key: 'K' } }))).toBe('imported');
        expect(importStatus(imp({ status: 'error' }))).toBe('failed');
        expect(importStatus(imp({ status: 'undone' }))).toBe('skipped');
    });
});

describe('buildImportActions', () => {
    it("joins every run's imports, cited or from create_items, and nothing else", () => {
        const cited = imp();
        const created = imp({ run_id: 'run-2', toolcall_id: 'call-1', status: 'applied' });
        const note = { id: 'n', run_id: 'run-2', toolcall_id: 'call-2', action_type: 'create_note', status: 'applied' } as AgentAction;
        const ids = buildImportActions([[cited], [created, note]], options()).map((action) => action.id);
        expect(ids.sort()).toEqual([cited.id, created.id].sort());
    });

    it('puts what is left to decide first, then imported items, then skipped ones, each by citation count', () => {
        const skipped = imp({ status: 'rejected' });
        const imported = imp({ status: 'applied' });
        const failed = imp({ status: 'error' });
        const low = imp();
        const high = imp();
        const ids = buildImportActions([[skipped, imported, failed, low, high]], options({ [high.id]: 50, [low.id]: 3 }))
            .map((action) => action.id);
        expect(ids).toEqual([high.id, low.id, failed.id, imported.id, skipped.id]);
    });

    it('leaves a create_items call waiting for approval in the stream to the stream', () => {
        const live = imp({ toolcall_id: 'call-1' });
        const sibling = imp({ toolcall_id: 'call-1' });
        const cited = imp();
        const ids = buildImportActions([[live, sibling, cited]], { ...options(), liveApprovalActionIds: new Set([live.id]) })
            .map((action) => action.id);
        expect(ids).toEqual([cited.id]);
    });

    it('keeps an import without a tool call unless a live approval names it', () => {
        const kept = imp({ toolcall_id: undefined });
        const live = imp({ toolcall_id: undefined });
        const ids = buildImportActions([[kept, live]], { ...options(), liveApprovalActionIds: new Set([live.id]) })
            .map((action) => action.id);
        expect(ids).toEqual([kept.id]);
    });

    it('keeps skipped imports listed, to import after all', () => {
        const actions = buildImportActions([[imp({ toolcall_id: 'call-1', status: 'rejected' }), imp({ status: 'undone' })]], options());
        expect(actions).toHaveLength(2);
        expect(heading(actions)).toEqual({ headline: '2 items skipped' });
    });

    it('merges a web page into the cited paper it shows, but keeps a page a tool call imports', () => {
        const references = {
            W1: { source_id: 'W1', title: 'Paper', identifiers: { doi: '10.1/x' } },
            'web-ABCDEFGHIJ': { source_id: 'web-ABCDEFGHIJ', title: 'Page', identifiers: { doi: '10.1/x' } },
        } as any;
        const paper = imp({ proposed_data: { source: { kind: 'external', input: 'W1', external_id: 'W1' } } });
        const citedPage = imp({ proposed_data: { source: { kind: 'external', input: 'web-ABCDEFGHIJ', external_id: 'web-ABCDEFGHIJ' } } });
        const toolPage = imp({ toolcall_id: 'call-1', proposed_data: { source: { kind: 'external', input: 'web-ABCDEFGHIJ', external_id: 'web-ABCDEFGHIJ' } } });
        const ids = buildImportActions([[paper, citedPage, toolPage]], { ...options(), references }).map((action) => action.id);
        expect(ids.sort()).toEqual([paper.id, toolPage.id].sort());
    });
});

describe('importCardHeading', () => {
    it('offers what the answer cited or Beaver suggested', () => {
        expect(heading([imp(), imp()])).toEqual({ headline: '2 items to import', condition: 'Cited in this answer' });
        expect(heading([imp({ toolcall_id: 'call-1' })])).toEqual({ headline: '1 item to import', condition: 'Suggested by Beaver' });
        expect(heading([imp(), imp({ toolcall_id: 'call-1' }), imp({ status: 'rejected' })]))
            .toEqual({ headline: '2 items to import', condition: 'Not in your library yet' });
    });

    it('counts every row once some are imported, and says whether the imported ones have PDFs', () => {
        const actions = [imp({ status: 'applied' }), imp({ status: 'applied' }), imp({ status: 'applied' }), imp(), imp(), imp(), imp(), imp({ status: 'rejected' })];
        expect(heading(actions)).toEqual({ headline: '3 of 8 items imported' });
        expect(heading(actions, { pdfs: { items: 3, withPdf: 3, fetching: false } }))
            .toEqual({ headline: '3 of 8 items imported', condition: 'All with PDFs' });
        // One imported item is gone from the library (trashed): the other two have PDFs.
        expect(heading(actions, { pdfs: { items: 2, withPdf: 2, fetching: false } }).condition).toBe('2 of 3 with PDFs');
    });

    it('reports one problem, as a warning', () => {
        expect(heading([imp({ status: 'error' }), imp({ status: 'error' })]))
            .toEqual({ headline: '2 items to import', warning: 'Import failed' });
        expect(heading([imp({ status: 'applied' }), imp({ status: 'error' })]))
            .toEqual({ headline: '1 of 2 items imported', warning: '1 failed' });
        expect(heading([imp(), imp({ status: 'error' })]))
            .toEqual({ headline: '2 items to import', condition: 'Cited in this answer', warning: '1 failed' });
        const unconfirmed = imp({ status: 'error', error_details: { outcome: 'unconfirmed' } });
        expect(heading([imp({ status: 'applied' }), imp({ status: 'error' }), unconfirmed]))
            .toEqual({ headline: '1 of 3 items imported', warning: '1 failed' });
    });

    it('says an import was not confirmed, without a separate caption', () => {
        const unconfirmed = () => imp({ status: 'error', error_details: { outcome: 'unconfirmed' } });
        expect(heading([imp({ status: 'applied' }), unconfirmed()]))
            .toEqual({ headline: '1 of 2 items imported', warning: '1 not confirmed' });
        expect(heading([unconfirmed()])).toEqual({ headline: '1 item not confirmed', condition: 'Check it in Zotero' });
        expect(heading([unconfirmed(), unconfirmed()])).toEqual({ headline: '2 items not confirmed', condition: 'Check them in Zotero' });
    });

    it('says whether the imported items have their PDFs once nothing is left to decide, and nothing else', () => {
        const there = imp({ status: 'error', error_details: { error_code: 'already_in_library' } });
        const actions = [imp({ status: 'applied' }), there, imp({ status: 'rejected' })];
        expect(heading(actions, { pdfs: { items: 2, withPdf: 2, fetching: false } }))
            .toEqual({ headline: '2 items in Zotero', condition: 'All with PDFs' });
        expect(heading(actions, { pdfs: { items: 2, withPdf: 1, fetching: false } }).condition).toBe('1 of 2 with PDFs');
        expect(heading(actions, { pdfs: { items: 2, withPdf: 0, fetching: true } }).condition).toBe('Getting PDFs…');
        expect(heading(actions)).toEqual({ headline: '2 items in Zotero' });
    });

    it('names items that were all already in the library, and skipped ones', () => {
        const there = imp({ status: 'error', error_details: { error_code: 'already_in_library' } });
        expect(heading([there, imp({ status: 'rejected' })])).toEqual({ headline: 'Already in your library', condition: '1 item' });
        expect(heading([imp({ status: 'rejected' }), imp({ status: 'undone' })])).toEqual({ headline: '2 items skipped' });
    });

    it('says how far an import from the card has got', () => {
        expect(heading([imp({ status: 'applied' }), imp(), imp()], { importing: 2 }))
            .toEqual({ headline: 'Importing 2 items…', condition: '1 of 3 imported' });
        expect(heading([imp(), imp()], { importing: 2 })).toEqual({ headline: 'Importing 2 items…' });
    });
});

describe('rowPdfView', () => {
    const paper = { libraryId: 1, itemKey: 'K', siteHost: 'papers.ssrn.com', needsPdf: true, hasPdf: false };

    it('follows a blocked paper through its recovery', () => {
        expect(rowPdfView({ recovery: { paper, state: 'blocked', actionable: true } })).toEqual({ kind: 'get', paper });
        expect(rowPdfView({ recovery: { paper, state: 'waiting', actionable: false } })).toEqual({ kind: 'status', label: 'Waiting…' });
        expect(rowPdfView({ recovery: { paper, state: 'downloading', actionable: false } }))
            .toEqual({ kind: 'status', label: 'Getting PDF…', busy: true });
        expect(rowPdfView({ recovery: { paper, state: 'added', actionable: false }, library: { fetching: false } }))
            .toEqual({ kind: 'status', label: 'Getting PDF…', busy: true });
        expect(rowPdfView({ recovery: { paper, state: 'failed', actionable: true }, library: { fetching: false } }))
            .toEqual({ kind: 'retry', paper });
    });

    it('shows the library PDF once a paper has one, and no PDF while it cannot act', () => {
        expect(rowPdfView({ recovery: { paper, state: 'added', actionable: false }, library: { attachmentId: 7, fetching: false } }))
            .toEqual({ kind: 'open', attachmentId: 7 });
        expect(rowPdfView({ recovery: { paper, state: 'blocked', actionable: false }, library: { fetching: false } }))
            .toEqual({ kind: 'status', label: 'No PDF' });
        expect(rowPdfView({ library: { fetching: true } })).toEqual({ kind: 'status', label: 'Getting PDF…', busy: true });
    });

    it('links a work not imported to its open-access PDF, and shows nothing without one', () => {
        expect(rowPdfView({ onlineUrl: 'https://example.org/a.pdf' })).toEqual({ kind: 'online', url: 'https://example.org/a.pdf' });
        expect(rowPdfView({ onlineUrl: null })).toBeNull();
    });

    it("follows a library paper: its turn, a click through the library, and the article when it gave nothing", () => {
        const viaLibrary = { ...paper, siteHost: 'library', library: { waiting: false } };
        expect(rowPdfView({ recovery: { paper: viaLibrary, state: 'library_waiting', actionable: false }, libraryName: 'Harvard Library' }))
            .toEqual({ kind: 'status', label: 'Waiting for library…' });
        expect(rowPdfView({ recovery: { paper: viaLibrary, state: 'blocked', actionable: true }, libraryName: 'Harvard Library' }))
            .toEqual({ kind: 'get', paper: viaLibrary, tooltip: 'Get the PDF through Harvard Library' });
        expect(rowPdfView({ recovery: { paper: viaLibrary, state: 'library_ended', actionable: true }, libraryName: 'Harvard Library' }))
            .toEqual({ kind: 'article', paper: viaLibrary, route: 'library', label: "Couldn't get the PDF through Harvard Library" });
        const limited = { ...viaLibrary, library: { outcome: 'daily_limit' as const, waiting: false } };
        expect(rowPdfView({ recovery: { paper: limited, state: 'library_ended', actionable: true }, libraryName: 'Harvard Library' }))
            .toEqual({ kind: 'article', paper: limited, route: 'library', label: 'Beaver reached today’s PDF request limit for Harvard Library' });
    });

    it('says why the library gave a paper no PDF, as its window did', () => {
        const ended = (library: object) => ({ ...paper, siteHost: 'library', library: { waiting: false, ...library } });
        const label = (library: object) => (rowPdfView({
            recovery: { paper: ended(library), state: 'library_ended', actionable: true },
            libraryName: 'Harvard Library',
        }) as { label: string }).label;
        expect(label({ outcome: 'no_pdf', detail: 'pdf_link_refused' })).toBe("The publisher didn't send a PDF");
        expect(label({ outcome: 'no_pdf', detail: 'check_on_pdf_link' })).toBe("Stopped at the publisher's check");
        expect(label({ outcome: 'sign_in_failed' })).toBe('The sign-in to Harvard Library went round in a loop');
        expect(label({ outcome: 'no_pdf', detail: 'load_stalled' })).toBe('The link through Harvard Library never started loading');
        expect(label({ outcome: 'no_pdf', detail: 'page_not_loaded' })).toBe("The article page couldn't be read");
        // An attempt that doesn't say why names the library.
        expect(label({ outcome: 'no_pdf' })).toBe("Couldn't get the PDF through Harvard Library");
    });

    it('keeps the online copy for an imported item whose PDF was not saved', () => {
        expect(rowPdfView({ library: { fetching: false }, onlineUrl: 'https://example.org/a.pdf' }))
            .toEqual({ kind: 'online', url: 'https://example.org/a.pdf' });
        expect(rowPdfView({ library: { attachmentId: 7, fetching: false }, onlineUrl: 'https://example.org/a.pdf' }))
            .toEqual({ kind: 'open', attachmentId: 7 });
    });
});
