// @vitest-environment jsdom

/**
 * Which imported papers the PDF recovery card offers, as the library has them
 * now: follows downloads that settle after the first render and the library's
 * current state, so labels built on it never go stale.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { paperPdfStates, type PdfRecoveryPaper } from '../../../react/host/zotero/components/pdfRecovery/pdfRecoveryCardModel';
import { ImportRowPdf } from '../../../react/host/zotero/components/importCard/ImportRowPdf';
import { useImportedPdfs } from '../../../react/host/zotero/components/importCard/useImportedPdfs';
import { usePdfHistory } from '../../../react/host/zotero/components/importCard/usePdfHistory';
import { rowPdfView } from '../../../react/host/zotero/components/importCard/importCardRows';
import { createLibraryAccess } from '../../../src/services/pdfRecovery/library/zotero';
import { LIBRARY_DAILY_LIMIT } from '../../../src/services/pdfRecovery/library/types';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    summaries: vi.fn(),
    taskListeners: [] as Array<(task: any) => void>,
    pdfKeys: new Set<string>(),
}));

// A reopened library gets its method from the account and confirmation from this device.
const library = { id: 'one', kind: 'saml', prefix: 'saml:idp.example.edu|urn:example:university', name: 'Example' };
const userId = 'user-1';
vi.mock('../../../src/utils/prefs', async (importOriginal) => {
    const prefs = await importOriginal<typeof import('../../../src/utils/prefs')>();
    return {
        ...prefs,
        getPref: (key: Parameters<typeof prefs.getPref>[0]) => key === 'libraryAccessConfirmation'
            ? JSON.stringify([userId, library.id, library.kind, library.prefix, library.name])
            : prefs.getPref(key),
    };
});

vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({ agentActionsService: { pdfFetchSummaries: mocks.summaries } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({
    getTasksForItem: () => [],
    subscribeToTasks: (listener: (task: any) => void) => {
        mocks.taskListeners.push(listener);
        return () => { mocks.taskListeners = mocks.taskListeners.filter((l) => l !== listener); };
    },
}));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => undefined }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { accountGenerationAtom: atom(1), searchableLibraryIdsAtom: atom([1, 2]) };
});
vi.mock('../../../src/utils/itemDisplayName', () => ({ getItemDisplayName: () => 'Kim 2025' }));
vi.mock('../../../react/runtime/navigation', () => ({ viewAttachment: vi.fn() }));

import { usePdfRecoveryCard, useRecoveryPapers, type PdfRecoveryCardData } from '../../../react/host/zotero/components/pdfRecovery/usePdfRecoveryCard';

let root: Root | null = null;
let container: HTMLElement;
let latest: PdfRecoveryPaper[] | null = null;
let blocked: Record<string, string> = {};
let searchable = [1, 2];
let promptDismissed = false;
let libraryAccess: any = null;
let job: any = null;
let filesEditable = true;
let card: PdfRecoveryCardData | null = null;

const item = (key: string) => ({
    key,
    deleted: false,
    isRegularItem: () => true,
    getAttachments: () => (mocks.pdfKeys.has(key) ? [key] : []),
    getBestAttachments: async () => mocks.pdfKeys.has(key) ? [await Zotero.Items.getAsync(key as any)] : [],
    getDisplayTitle: () => `Paper ${key}`,
    getField: (field: string) => field === 'DOI' ? '10.8123/unknown' : '',
    loadDataType: async () => {},
});

function importAction(key: string, libraryId: number, overrides: Record<string, any> = {}): AgentAction {
    return {
        id: `action-${key}`,
        action_type: 'import_item',
        status: 'applied',
        proposed_data: { source: { kind: 'identifier' }, oa_status: 'hybrid', publisher_host: null },
        result_data: { library_id: libraryId, zotero_key: key, attachment_status: 'failed', ...overrides },
    } as unknown as AgentAction;
}

function useRead(actions: AgentAction[]) {
    return useImportedPdfs(new Map(actions.map(action => [action.id, (action as any).result_data])), true);
}

const Harness: React.FC<{ actions: AgentAction[] }> = ({ actions }) => {
    latest = useRecoveryPapers(actions, useRead(actions));
    return null;
};

/** The import card's use: prospects for connecting a library included. */
const CardHarness: React.FC<{ actions: AgentAction[] }> = ({ actions }) => {
    card = usePdfRecoveryCard('run-1', useRecoveryPapers(actions, useRead(actions), { libraryProspects: true }));
    return null;
};

async function renderCard(actions: AgentAction[]) {
    await act(async () => { root!.render(React.createElement(CardHarness, { actions })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

async function render(actions: AgentAction[]) {
    await act(async () => { root!.render(React.createElement(Harness, { actions })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

/** A PDF download for `key` settles in the background task registry. */
async function fetchSettles(key: string) {
    await act(async () => {
        mocks.taskListeners.forEach((listener) => listener({ type: 'pdf_fetch', itemKey: key, status: 'completed' }));
        await new Promise((resolve) => setTimeout(resolve, 300));
    });
}

const offered = () => (latest ?? []).filter((paper) => paper.needsPdf).map((paper) => paper.itemKey);

beforeEach(() => {
    blocked = {};
    searchable = [1, 2];
    promptDismissed = false;
    card = null;
    libraryAccess = null;
    job = null;
    filesEditable = true;
    mocks.taskListeners = [];
    mocks.pdfKeys = new Set();
    latest = null;
    (globalThis as any).Zotero = {
        Attachments: { LINK_MODE_LINKED_URL: 3 },
        VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0' },
        openInViewer: () => null,
        Utilities: { cleanDOI: (doi: string) => doi },
        Beaver: {
            get libraryScopeInitialized() { return true; },
            get searchableLibraryIds() { return searchable; },
            account: {
                getGeneration: () => 1,
                subscribe(listener: (snapshot: unknown) => void) {
                    listener({
                        generation: 1, session: { user: { id: userId } },
                        data: { profile: { user_id: userId }, library_access: { revision: 1, libraries: [library] } },
                    });
                    return () => {};
                },
            },
            runtime: { publish: vi.fn() },
            pdfRecovery: {
                blockedHost: (libraryId: number, key: string) => blocked[`${libraryId}-${key}`],
                job: () => job,
                get library() { return libraryAccess; },
            },
        },
        Libraries: { userLibraryID: 1, get: () => ({ editable: true, filesEditable }) },
        Items: {
            getByLibraryAndKeyAsync: async (_libraryId: number, key: string) => item(key),
            loadDataTypes: async () => {},
            getAsync: async (key: string) => ({
                id: 33, fileExists: async () => true,
                isAttachment: () => true, attachmentContentType: key === 'EPUB2222' ? 'application/epub+zip' : 'application/pdf',
            }),
            get: () => false,
        },
        Notifier: { registerObserver: vi.fn(() => 'observer'), unregisterObserver: () => {} },
        Prefs: { get: (key: string) => (key.endsWith('.libraryAccessPromptDismissed') ? promptDismissed : undefined) },
    };
    container = document.createElement('div');
    root = createRoot(container);
});

afterEach(() => {
    vi.useRealTimers();
    act(() => root?.unmount());
    root = null;
});

describe('useRecoveryPapers', () => {
    it('picks up a paper whose download is found blocked after the first render', async () => {
        const actions = [importAction('AAAA1111', 1)];
        await render(actions);
        expect(latest).toBeNull();

        blocked['1-AAAA1111'] = 'www.sciencedirect.com';
        await fetchSettles('AAAA1111');
        expect(offered()).toEqual(['AAAA1111']);
    });

    it('offers only papers that still lack a PDF in a library Beaver may write', async () => {
        mocks.pdfKeys.add('BBBB2222');
        searchable = [1];
        await render([
            importAction('AAAA1111', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('BBBB2222', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('CCCC3333', 2, { blocked_host: 'www.sciencedirect.com' }),
        ]);
        // BBBB2222 has its PDF now; CCCC3333's library is excluded: never
        // offered, but still described for the import card.
        expect(offered()).toEqual(['AAAA1111']);
        expect(latest?.map((paper) => [paper.itemKey, paper.hasPdf])).toEqual([['AAAA1111', false], ['BBBB2222', true], ['CCCC3333', false]]);
    });

    it('offers a recovered EPUB again only once it is removed', async () => {
        const action = importAction('EPUB2222', 1, { blocked_host: 'www.sciencedirect.com' });
        mocks.pdfKeys.add('EPUB2222');
        await render([action]);
        expect(offered()).toEqual([]);
        expect(latest?.[0].hasPdf).toBe(true);
        mocks.pdfKeys.clear();
        await fetchSettles('EPUB2222');
        expect(offered()).toEqual(['EPUB2222']);
    });

    it('says which site each paper waits on', async () => {
        await render([
            importAction('AAAA1111', 1, { blocked_host: 'www.sciencedirect.com' }),
            importAction('BBBB2222', 1, { blocked_host: 'academic.oup.com' }),
        ]);
        expect(latest?.map((paper) => [paper.itemKey, paper.siteHost])).toEqual([
            ['AAAA1111', 'www.sciencedirect.com'],
            ['BBBB2222', 'academic.oup.com'],
        ]);
    });

    it("lists closed papers without a PDF as prospects for connecting a library, offering none of them", async () => {
        const closed = (key: string) => ({ ...importAction(key, 1), proposed_data: { source: { kind: 'identifier' }, oa_status: 'closed', publisher_host: null } }) as AgentAction;
        mocks.pdfKeys.add('BBBB2222');
        await renderCard([closed('AAAA1111'), closed('BBBB2222')]);
        // BBBB2222 has its PDF: one paper is left for a library to give.
        expect(card).toMatchObject({ cardKey: 'run-1', model: null, connectLibrary: 1 });

        // The in-stream card never sees prospects.
        await render([closed('AAAA1111')]);
        expect(latest).toBeNull();
    });

    it('drops the line once it was dismissed', async () => {
        promptDismissed = true;
        const closed = { ...importAction('AAAA1111', 1), proposed_data: { source: { kind: 'identifier' }, oa_status: 'closed', publisher_host: null } } as AgentAction;
        await renderCard([closed]);
        expect(card).toBeNull();
    });

    const snapshot = (overrides: Record<string, unknown>) => ({
        connected: true, name: 'Harvard Library', state: 'live', waiting: [], running: null, outcomes: {}, details: {},
        dailyLimitReached: false, activity: null, session: { total: 0, results: [], signedIn: false }, ...overrides,
    });
    const closedImport = (key: string) => ({ ...importAction(key, 1), proposed_data: { source: { kind: 'identifier' }, oa_status: 'closed', publisher_host: null } }) as AgentAction;

    it('keeps an explicit retry after reopening with a local B attempt, then opens a later attachment', async () => {
        const action = closedImport('AAAA1111');
        libraryAccess = { snapshot: () => snapshot({ name: 'B', configId: 'B' }) };
        mocks.summaries.mockResolvedValue({ summaries: [{
            action_id: action.id, library_ref: 'u', zotero_key: 'AAAA1111', saved_attachments: [],
            last_library_attempt: { library_config_id: 'A', outcome: 'no_pdf' },
        }] });
        const read = vi.fn().mockResolvedValueOnce(new Map([['1-AAAA1111', []]]))
            .mockResolvedValue(new Map([['1-AAAA1111', [{ attempts: [{ access_method: 'library', library_config_id: 'B', outcome: 'no_pdf' }] }]]]));
        Object.assign(Zotero.Beaver, { db: { pdfHistory: { read } } });
        const onFetch = vi.fn();
        function Row() {
            const imported = useRead([action]);
            const recovery = usePdfRecoveryCard('run-1', useRecoveryPapers([action], imported));
            const history = usePdfHistory([action as any], imported?.byItem, 'B');
            return React.createElement(ImportRowPdf, {
                view: rowPdfView({ library: imported?.byItem.get('1-AAAA1111'), history: history?.get(action.id),
                    recovery: paperPdfStates(recovery?.model ?? null).get('1-AAAA1111'), libraryName: 'B' }),
                vpn: false, needsSignIn: false, onFetch,
            });
        }
        await act(async () => root!.render(React.createElement(Row)));
        expect(container.textContent).toContain('Try B');
        await act(async () => root!.render(null));
        await act(async () => root!.render(React.createElement(Row)));
        expect(container.textContent).not.toContain('Try B');
        await act(async () => container.querySelector('button')!.click());
        expect(onFetch).toHaveBeenCalledOnce();

        const [observer] = vi.mocked(Zotero.Notifier.registerObserver).mock.calls.at(-1)!;
        mocks.pdfKeys.add('AAAA1111');
        await act(async () => {
            observer.notify('add', 'item', [33], { 33: { key: 'AAAA1111' } });
            await new Promise(resolve => setTimeout(resolve, 300));
        });
        expect(container.textContent).toBe('PDF savedOpen PDF');
    });

    it('keeps offering to connect a library after one was disconnected at its daily limit', async () => {
        libraryAccess = { snapshot: () => snapshot({ connected: false, name: null, state: 'unknown', dailyLimitReached: true }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card).toMatchObject({ connectLibrary: 1 });
    });

    it('shows a disabled saved link even when the discovery prompt was dismissed', async () => {
        promptDismissed = true;
        libraryAccess = { snapshot: () => snapshot({ connected: false, connectOutcome: 'not_enabled' }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card).toMatchObject({ linkDisabled: true, connectLibrary: 1, model: null });
    });

    it.each(['doi_lookup_failed', 'timed_out', 'load_stalled', 'page_not_loaded', 'pdf_link_no_answer', 'not_saved', 'publisher_sign_in', 'page_unverified'])('offers an explicit retry after %s', async (detail) => {
        libraryAccess = { snapshot: () => snapshot({ outcomes: { '1-AAAA1111': 'no_pdf' }, details: { '1-AAAA1111': detail } }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card?.model).toMatchObject({ button: 'retry', fetch: [{ itemKey: 'AAAA1111' }] });
        filesEditable = false;
        await render([closedImport('AAAA1111')]);
        expect(latest?.[0]?.needsPdf).toBe(false);
    });

    it('leaves a missing link to its row, without a tray line', async () => {
        libraryAccess = { snapshot: () => snapshot({ outcomes: { '1-AAAA1111': 'no_pdf' }, details: { '1-AAAA1111': 'no_pdf_link' } }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card?.model).toMatchObject({ state: 'done', rows: [{ paper: { itemKey: 'AAAA1111' } }] });
        expect(card?.model?.text).toBeUndefined();
        expect(card?.model?.fetch).toBeUndefined();
    });

    it.each(['other_article', 'off_publisher', 'publisher_page', 'not_article'])('ends the library offer after %s', async (detail) => {
        libraryAccess = { snapshot: () => snapshot({ outcomes: { '1-AAAA1111': 'no_pdf' }, details: { '1-AAAA1111': detail } }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card?.model?.button).toBeUndefined();
        expect(card?.model?.text).toBeUndefined();
        expect(card?.model?.rows[0]?.paper).toMatchObject({ itemKey: 'AAAA1111', needsPdf: false, library: { detail } });
    });

    it('withdraws the entire download offer on an inconclusive refresh until a recheck succeeds', async () => {
        libraryAccess = { snapshot: () => snapshot({}) };
        const actions = [closedImport('AAAA1111')];
        await renderCard(actions);
        expect(card?.model?.fetch).toHaveLength(1);
        const lookup = vi.spyOn(Zotero.Items, 'getByLibraryAndKeyAsync');
        lookup.mockResolvedValueOnce({ ...item('AAAA1111'), getBestAttachments: async () => { throw Error(); } } as any);
        await fetchSettles('AAAA1111');
        expect(card).toBeNull();
        await fetchSettles('AAAA1111');
        expect(card?.model?.fetch).toHaveLength(1);
    });

    it('retains the article link in a read-only library without offering another download', async () => {
        filesEditable = false;
        libraryAccess = { snapshot: () => snapshot({
            outcomes: { '1-AAAA1111': 'no_pdf' }, details: { '1-AAAA1111': 'no_pdf_link' },
        }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card?.model?.fetch).toBeUndefined();
        expect(paperPdfStates(card!.model).get('1-AAAA1111')?.state).toBe('library_ended');
    });

    it.each([
        ['library', 'failed', 'not_provided', 'library_ended'],
        // The free site failed, and the library was not asked in this job.
        ['www.sciencedirect.com', 'failed', 'not_provided', 'failed'],
        // Another try may still work.
        ['library', 'failed', 'timed_out', 'failed'],
        // Ruled out on import, but its free copy was never tried.
        [null, null, 'not_provided', 'blocked'],
    ])('opens the article of a free-copy paper only once its job ended at the library (%s, %s, %s)', async (siteHost, state, detail, expected) => {
        blocked['1-AAAA1111'] = 'www.sciencedirect.com';
        if (siteHost) job = { key: 'run-1', phase: 'done', items: [{ libraryId: 1, itemKey: 'AAAA1111', siteHost, state, inRun: true }] };
        libraryAccess = { snapshot: () => snapshot({ outcomes: { '1-AAAA1111': 'no_pdf' }, details: { '1-AAAA1111': detail } }) };
        await renderCard([importAction('AAAA1111', 1)]);
        const recovery = paperPdfStates(card!.model).get('1-AAAA1111');
        expect(recovery).toMatchObject({ state: expected, actionable: true });
        const view = rowPdfView({ recovery, library: { hasDoi: true } as any, libraryName: 'Harvard Library' });
        expect(view?.kind).toBe(expected === 'library_ended' ? 'article' : expected === 'failed' ? 'retry' : 'get');
        expect(!!card?.model?.fetch).toBe(expected !== 'library_ended');
    });

    it('keeps a queued library attempt out of both download controls even after an earlier failure', async () => {
        libraryAccess = { snapshot: () => snapshot({ waiting: ['1-AAAA1111'], outcomes: { '1-AAAA1111': 'no_pdf' } }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card?.model?.fetch).toBeUndefined();
        expect(paperPdfStates(card!.model).get('1-AAAA1111')?.state).toBe('library_waiting');
    });

    it('offers papers through a VPN instead of the line about connecting a library', async () => {
        libraryAccess = { snapshot: () => snapshot({ connected: false, kind: 'vpn', name: 'Example University', state: 'unknown' }) };
        await renderCard([closedImport('AAAA1111')]);
        expect(card).toMatchObject({ connectLibrary: 0, model: { state: 'offer', button: 'get' } });
        expect(card?.model?.fetch?.map((paper) => paper.itemKey)).toEqual(['AAAA1111']);
        // The in-stream card lists them too, without library outcomes.
        await render([closedImport('BBBB2222')]);
        expect(latest?.[0]).toMatchObject({ siteHost: 'library', needsPdf: true });
        expect(latest?.[0].library).toBeUndefined();
    });

    it('opens an untried DOI without a sign-in link from a reopened daily-limit row, even across midnight', async () => {
        vi.setSystemTime(new Date(2026, 11, 3, 12));
        const prefs: Record<string, unknown> = {
            libraryAccessLink: 'saml:idp.example.edu|urn:example:university',
            libraryAccessConfirmed: true,
            libraryAccessDaily: JSON.stringify({ date: '2026-12-03', count: LIBRARY_DAILY_LIMIT }),
        };
        const request = vi.fn().mockResolvedValue({
            status: 200, response: { values: [{ type: 'URL', data: { value: 'https://unsupported.example/article' } }] },
        });
        const launchURL = vi.fn();
        const set = vi.fn();
        Object.assign(Zotero, {
            Prefs: { get: (key: string) => prefs[key.split('.').pop()!], set },
            HTTP: { request }, launchURL,
        });
        libraryAccess = createLibraryAccess();
        await renderCard([closedImport('AAAA1111')]);
        const recovery = paperPdfStates(card!.model).get('1-AAAA1111');
        expect(recovery?.paper.library).toEqual({ outcome: 'daily_limit', waiting: false, detail: undefined });
        const onFetch = vi.fn();
        await act(async () => root!.render(React.createElement(ImportRowPdf, {
            view: rowPdfView({ recovery }), vpn: false, needsSignIn: false, onFetch,
        })));
        const button = container.querySelector('button')!;
        expect(button.textContent).toBe('Open article');
        await act(async () => button.click());
        expect(launchURL).toHaveBeenCalledExactlyOnceWith('https://doi.org/10.8123/unknown');
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Daily limit reached');

        vi.setSystemTime(new Date(2026, 11, 4, 12));
        await act(async () => button.click());
        expect(launchURL).toHaveBeenCalledTimes(2);
        expect(launchURL).toHaveBeenLastCalledWith('https://doi.org/10.8123/unknown');
        expect(request).toHaveBeenCalledExactlyOnceWith('GET', 'https://doi.org/api/handles/10.8123/unknown?type=URL', expect.anything());
        expect(onFetch).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalled();
    });

    it('marks only a paper Beaver could otherwise get as stopped by the daily limit', async () => {
        libraryAccess = { snapshot: () => snapshot({ dailyLimitReached: true }) };
        await render([closedImport('AAAA1111')]);
        expect(latest?.[0]).toMatchObject({ needsPdf: false, library: { outcome: 'daily_limit' } });

        // A group whose files Beaver may not write: no PDF tomorrow either.
        filesEditable = false;
        await render([closedImport('BBBB2222')]);
        expect(latest?.[0].library?.outcome).toBeUndefined();
    });
});

it('credits only the exact saved PDF on reopening and keeps Open PDF when attribution is unavailable', async () => {
    const action = importAction('AAAAAAAA', 1);
    const summary = {
        action_id: action.id, library_ref: 'u', zotero_key: 'AAAAAAAA',
        saved_attachments: [{ attachment_key: 'BBBBBBBB', access_method: 'library', library_name: 'Example University' }],
    };
    mocks.summaries.mockResolvedValue({ summaries: [summary, { ...summary, library_ref: 'g2' }] });
    function Row({ attachmentKey }: { attachmentKey: string }) {
        const pdf = { attachmentId: 33, attachmentKey, fetching: false };
        const names = usePdfHistory([action as any], new Map([['1-AAAAAAAA', pdf]]));
        return React.createElement(ImportRowPdf, {
            view: rowPdfView({ library: pdf, history: names?.get(action.id) }),
            vpn: false, needsSignIn: false, onFetch: vi.fn(),
        });
    }
    const renderRow = async (attachmentKey: string) => {
        await act(async () => root!.render(React.createElement(Row, { attachmentKey })));
        expect(container.textContent).toBe('PDF savedOpen PDF');
        return container.querySelector('[role="status"]')?.getAttribute('title');
    };
    expect(await renderRow('BBBBBBBB')).toBe('Beaver retrieved the PDF through Example University');
    expect(await renderRow('CCCCCCCC')).toBe('PDF saved');
    await act(async () => root!.render(null));
    expect(await renderRow('BBBBBBBB')).toBe('Beaver retrieved the PDF through Example University');
    mocks.summaries.mockResolvedValueOnce({ summaries: [{
        action_id: action.id, library_ref: 'u', zotero_key: 'AAAAAAAA', attachment_key: 'BBBBBBBB', library_name: 'Example',
    }] });
    await act(async () => root!.render(null));
    expect(await renderRow('BBBBBBBB')).toBe('PDF saved');
    mocks.summaries.mockRejectedValueOnce(new Error('older server'));
    await act(async () => root!.render(null));
    expect(await renderRow('BBBBBBBB')).toBe('PDF saved');
});
