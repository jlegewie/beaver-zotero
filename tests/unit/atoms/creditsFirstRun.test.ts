import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atom, createStore } from 'jotai';

const { send, allow, recent, active } = vi.hoisted(() => ({
    send: vi.fn(),
    allow: vi.fn(() => true),
    recent: vi.fn(),
    active: vi.fn(),
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/librarySignals', () => ({ getRecentItems: recent, getActiveItems: active }));
vi.mock('../../../src/utils/attachmentFiles', () => ({
    isPdfDocument: (file: { pdf: boolean }) => file.pdf,
    // PDFs and EPUBs, as the real helper returns them.
    filterDocumentAttachments: async (files: { pdf: boolean }[]) => files,
}));
vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilterAsync: (file: { available: boolean }) => file.available,
}));
vi.mock('../../../react/atoms/plusToolsGate', () => ({ allowActionStartAtom: atom(null, () => allow()) }));
vi.mock('../../../react/atoms/profile', () => ({
    profileWithPlanAtom: atom(null),
    isDeviceAuthorizedAtom: atom(true),
    allLibrariesExcludedAtom: atom(false),
    searchableLibraryIdsAtom: atom([1]),
}));
vi.mock('../../../react/atoms/featureCredits', () => ({ openFeatureCreditTasksAtom: atom([]) }));
vi.mock('../../../react/atoms/actions', () => ({ actionsAtom: atom([]), markActionUsedAtom: atom(null, () => {}) }));
vi.mock('../../../react/atoms/threads', () => ({ newThreadAtom: atom(null, () => true) }));
vi.mock('../../../react/atoms/agentRunAtoms', () => ({
    sendWSMessageAtom: atom(null, (_get, _set, ...args: unknown[]) => send(...args)),
}));
vi.mock('../../../react/atoms/messageComposition', () => ({
    canLeaveComposer: () => true,
    currentReaderAttachmentAtom: atom(null),
    currentMessageItemsAtom: atom([]),
}));
vi.mock('../../../react/atoms/models', () => ({}));
vi.mock('../../../react/atoms/ui', () => ({ isWebSearchAllowedAtom: atom(true), isWebSearchEnabledAtom: atom(false) }));
vi.mock('../../../react/atoms/zoteroContext', () => ({ libraryItemCountAtom: atom(0), SMALL_LIBRARY_THRESHOLD: 10 }));
vi.mock('@beaver/agent-core/transport/clients/accountService', () => ({
    accountService: { completeFirstRun: vi.fn() },
}));

import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { accountService } from '@beaver/agent-core/transport/clients/accountService';
import { firstRunPreviewAtom, isFirstRunVisibleAtom, markFirstRunCompleteAtom } from '../../../react/atoms/firstRun';
import { profileWithPlanAtom, searchableLibraryIdsAtom } from '../../../react/atoms/profile';
import { actionsAtom } from '../../../react/atoms/actions';
import { openFeatureCreditTasksAtom } from '../../../react/atoms/featureCredits';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { FEATURE_CREDIT_TASKS } from '../../../react/constants/featureCreditTasks';
import { getFollowupsForWhereToStart } from '../../../react/types/firstRunFollowups';
import { libraryItemCountAtom } from '../../../react/atoms/zoteroContext';
import { isWebSearchEnabledAtom } from '../../../react/atoms/ui';
import { currentMessageItemsAtom, currentReaderAttachmentAtom } from '../../../react/atoms/messageComposition';
import {
    canStartWhereToStartAtom, loadWhereToStartOptionsAtom, selectStartOptionAtom,
    sendFirstRunFollowupAtom, startSelectedOptionAtom, whereToStartOptionsAtom, whereToStartTopicAtom,
} from '../../../react/atoms/whereToStart';

describe('first run', () => {
    it('keeps a directly launched run visible until the user returns to an empty chat', () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, { has_authorized_free_access: true });
        store.set(activeRunAtom, { id: 'quick-prompt' } as never);
        expect(store.get(isFirstRunVisibleAtom)).toBe(false);
        store.set(activeRunAtom, null);
        expect(store.get(isFirstRunVisibleAtom)).toBe(true);
    });

    it('keeps the first choice when completion requests overlap', async () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, { has_authorized_free_access: true });
        const previous = Zotero.Beaver;
        try {
            (Zotero as any).Beaver = { account: { invalidateProfile: vi.fn() } };
            const start = store.set(markFirstRunCompleteAtom, 'where_to_start_start_project');
            await store.set(markFirstRunCompleteAtom, 'where_to_start_skip');
            await start;
            expect(accountService.completeFirstRun).toHaveBeenCalledExactlyOnceWith('where_to_start_start_project');
        } finally {
            (Zotero as any).Beaver = previous;
        }
    });

    it.each([false, true])('shows the same page with rewards enabled = %s until completion', (enabled) => {
        const store = createStore();
        const profile = { has_authorized_free_access: true, feature_credits: enabled ? { tasks: [{ key: 'annotate' }] } : null };
        store.set(profileWithPlanAtom as never, profile);
        expect(store.get(isFirstRunVisibleAtom)).toBe(true);
        store.set(profileWithPlanAtom as never, { ...profile, first_run_completed_at: '2026-12-01' });
        expect(store.get(isFirstRunVisibleAtom)).toBe(false);
        store.set(firstRunPreviewAtom, true);
        expect(store.get(isFirstRunVisibleAtom)).toBe(true);
    });

});

describe('starting points', () => {
    const pdf = { pdf: true, available: true, libraryID: 1 };
    const review = 'builtin-collection-literature-review';
    const find = 'builtin-find-papers';
    const signal = { has_supported_attachment: true, creators: ['Smith'], year: 2024, library_id: 1, zotero_key: 'paper' };
    let store: ReturnType<typeof createStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('Zotero', {
            Libraries: { userLibraryID: 1, get: (id: number) => ({ editable: id === 1 }) },
            Items: {
                loadDataTypes: vi.fn(),
                getByLibraryAndKeyAsync: vi.fn((_lib, key) => ({ getAttachments: () => key === 'paper' ? [pdf] : [] })),
            },
            Beaver: { account: { invalidateProfile: vi.fn() } },
        });
        send.mockResolvedValue(true);
        active.mockResolvedValue([]);
        recent.mockResolvedValue([]);
        store = createStore();
        store.set(actionsAtom, BUILTIN_ACTIONS);
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each([0, 9, 10])('offers the two topic skills at %i items without a PDF', async count => {
        store.set(libraryItemCountAtom, count);
        recent.mockResolvedValue([{ ...signal, zotero_key: 'image' }]);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(whereToStartOptionsAtom)?.map(option => option.title)).toEqual(
            count < 10 ? ['Find papers', 'Literature review'] : ['Find papers', 'Literature review', 'Organize'],
        );
        if (count < 10) expect(active).not.toHaveBeenCalled();
    });

    it('keeps an in-progress review when the library count arrives late', async () => {
        store.set(libraryItemCountAtom, null);
        await store.set(loadWhereToStartOptionsAtom);
        store.set(selectStartOptionAtom, review);
        store.set(whereToStartTopicAtom, 'urban shade');
        recent.mockResolvedValue([signal]);
        store.set(libraryItemCountAtom, 10);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(canStartWhereToStartAtom)).toBe(true);
        expect(store.get(whereToStartTopicAtom)).toBe('urban shade');
    });

    it('keeps the typed topic while the user compares options', async () => {
        store.set(libraryItemCountAtom, 10);
        store.set(currentReaderAttachmentAtom, { ...pdf, id: 1 } as never);
        await store.set(loadWhereToStartOptionsAtom);
        store.set(selectStartOptionAtom, find);
        store.set(whereToStartTopicAtom, 'urban shade');
        store.set(selectStartOptionAtom, 'builtin-color-code');
        // Another PDF takes the place of the chosen one, which drops the selection only.
        store.set(currentReaderAttachmentAtom, { ...pdf, id: 2 } as never);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(canStartWhereToStartAtom)).toBe(false);
        store.set(selectStartOptionAtom, find);
        expect(store.get(whereToStartTopicAtom)).toBe('urban shade');
        expect(store.get(canStartWhereToStartAtom)).toBe(true);
    });

    it('prefers the best PDF over an alphabetically earlier appendix', async () => {
        store.set(libraryItemCountAtom, 10);
        recent.mockResolvedValue([signal]);
        const main = { ...pdf, id: 2 };
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockResolvedValueOnce({
            getAttachments: () => [{ ...pdf, id: 1 }, main],
            getBestAttachment: async () => main,
        } as never);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(whereToStartOptionsAtom)?.[1]?.attachmentItem).toBe(main);
    });

    it('does not offer to annotate a paper that only has an EPUB', async () => {
        store.set(libraryItemCountAtom, 10);
        recent.mockResolvedValue([signal]);
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockResolvedValueOnce({
            getAttachments: () => [{ ...pdf, pdf: false }],
        } as never);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(whereToStartOptionsAtom)?.map(option => option.title))
            .toEqual(['Find papers', 'Literature review', 'Organize']);
    });

    it('leaves the launcher open when an unrewarded search lacks Plus Tools', async () => {
        await store.set(loadWhereToStartOptionsAtom);
        store.set(selectStartOptionAtom, find);
        store.set(whereToStartTopicAtom, 'urban shade');
        allow.mockReturnValueOnce(false);
        await store.set(startSelectedOptionAtom);
        expect(accountService.completeFirstRun).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });

    it('requires a new selection if a different PDF replaces the chosen one', async () => {
        store.set(libraryItemCountAtom, 10);
        store.set(currentReaderAttachmentAtom, { ...pdf, id: 1 } as never);
        await store.set(loadWhereToStartOptionsAtom);
        store.set(selectStartOptionAtom, 'builtin-color-code');
        expect(store.get(canStartWhereToStartAtom)).toBe(true);
        store.set(currentReaderAttachmentAtom, { ...pdf, id: 2 } as never);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(canStartWhereToStartAtom)).toBe(false);
        await store.set(startSelectedOptionAtom);
        expect(send).not.toHaveBeenCalled();
    });

    it('does not offer annotation in a read-only library', async () => {
        store.set(libraryItemCountAtom, 10);
        store.set(searchableLibraryIdsAtom as never, [2]);
        store.set(currentReaderAttachmentAtom, { ...pdf, libraryID: 2 } as never);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(whereToStartOptionsAtom)?.[1]?.actionId).toBe(review);
        expect(active).not.toHaveBeenCalled();
    });

    it('prefers an accessible PDF over a non-PDF, an excluded reader and a review', async () => {
        store.set(libraryItemCountAtom, 10);
        store.set(currentReaderAttachmentAtom, { ...pdf, libraryID: 2 } as never);
        active.mockResolvedValue([{ ...signal, kinds: ['read'], zotero_key: 'image' }]);
        recent.mockResolvedValue([signal]);
        await store.set(loadWhereToStartOptionsAtom);
        expect(store.get(whereToStartOptionsAtom)?.map(option => option.title))
            .toEqual(['Find papers', 'Annotate Smith 2024', 'Organize']);
        store.set(selectStartOptionAtom, 'builtin-color-code');
        await store.set(startSelectedOptionAtom);
        expect(store.get(currentMessageItemsAtom)).toEqual([pdf]);
    });

    it.each([
        [find, 'start_project', 'where_to_start_discover'],
        [review, 'literature_review', 'where_to_start_literature_review'],
        ['builtin-color-code', 'annotate', 'where_to_start_color_code'],
        ['builtin-tidy-up', 'organize', 'where_to_start_tidy_up'],
    ])('starts %s with the current skill and only an eligible reward', async (actionId, key, completion) => {
        store.set(libraryItemCountAtom, 10);
        store.set(profileWithPlanAtom as never, { has_authorized_free_access: true });
        if (actionId === 'builtin-color-code') recent.mockResolvedValue([signal]);
        await store.set(loadWhereToStartOptionsAtom);
        const action = BUILTIN_ACTIONS.find(a => a.id === actionId)!;
        const definition = FEATURE_CREDIT_TASKS.find(task => task.key === key)!;
        for (const locked of [undefined, true, false]) {
            store.set(openFeatureCreditTasksAtom as never, locked === undefined ? [] : [{ definition, locked }]);
            store.set(selectStartOptionAtom, actionId);
            const topic = actionId === find || actionId === review;
            expect(store.get(canStartWhereToStartAtom)).toBe(!topic);
            if (topic) store.set(whereToStartTopicAtom, 'urban shade');
            await store.set(startSelectedOptionAtom);
            expect(accountService.completeFirstRun).toHaveBeenCalledWith(completion);
            const [message, options] = send.mock.calls.at(-1)!;
            expect(message).toBe('/' + action.name + (topic ? ' urban shade' : ''));
            expect(options.actions[0]).toMatchObject({ action_id: actionId, prompt: action.text });
            expect(options.origin).toMatchObject({ kind: 'where_to_start', action_id: actionId });
            expect(options.featureTask).toBe(locked === false ? key : undefined);
            // As on home, the skill chooses its tools.
            expect(store.get(isWebSearchEnabledAtom)).toBe(false);
        }
    });

    it('sends the actual review skill without a second credit or unrelated composer selection', async () => {
        const origin = { kind: 'where_to_start' as const, action_id: find, topic_label: 'urban shade' };
        const [save, write] = getFollowupsForWhereToStart(find);
        await store.set(sendFirstRunFollowupAtom, origin, write);
        const [message, options] = send.mock.calls[0];
        expect(message).toBe('/literature-review ' + write.prompt);
        expect(options.actions[0]).toMatchObject({
            action_id: review, prompt: BUILTIN_ACTIONS.find(action => action.id === review)!.text, target_type: 'global',
        });
        expect(options.origin).toEqual({
            kind: 'first_run_followup', card_kind: 'discover_research', followup_id: write.id, topic_label: 'urban shade',
        });
        expect(options.fromComposer).toBe(false);
        expect(options.featureTask).toBeUndefined();
        await store.set(sendFirstRunFollowupAtom, origin, save);
        expect(send.mock.calls[1][0]).toBe(save.prompt);
        expect(send.mock.calls[1][1].actions).toEqual([]);
    });

    it('respects Plus Tools access before finding papers after a review', async () => {
        const origin = { kind: 'where_to_start' as const, action_id: review };
        const [search] = getFollowupsForWhereToStart(review);
        allow.mockReturnValueOnce(false);
        expect(await store.set(sendFirstRunFollowupAtom, origin, search)).toBe(false);
        expect(send).not.toHaveBeenCalled();
        await store.set(sendFirstRunFollowupAtom, origin, search);
        expect(send.mock.calls[0][1].origin.card_kind).toBe('literature_review');
        expect(send.mock.calls[0][1].actions[0].action_id).toBe(find);
    });
});
