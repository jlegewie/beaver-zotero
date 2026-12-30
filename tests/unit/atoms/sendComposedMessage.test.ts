import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

// =============================================================================
// Module Mocks (must be before imports of the module under test)
// =============================================================================

// The full agentRunAtoms module drags in the WS layer; replace the send atom
// with a spy so tests assert on the exact (message, options) payload.
vi.mock('../../../react/atoms/agentRunAtoms', async () => {
    const { atom } = await import('jotai');
    const composition = await import('../../../react/atoms/messageComposition');
    const { searchableLibraryIdsAtom } = await import('../../../react/atoms/profile');
    const { itemValidationResultsAtom } = await import('../../../react/atoms/itemValidation');
    const sendWSMessageMock = vi.fn();
    return {
        // The send goes on at every step.
        assertSendGoesOn: () => {},
        // A sent message is accepted, as the engine accepts it.
        sendWSMessageAtom: atom(null, (_get, _set, message: string, options?: { ticket?: { accepted: boolean } }) => {
            sendWSMessageMock(message, options);
            if (options?.ticket) options.ticket.accepted = true;
        }),
        // The ticket reads what the composer holds when the message is sent.
        captureSend: (get: any) => ({
            navigation: 0,
            accepted: false,
            inputs: {
                items: get(composition.currentMessageItemsAtom),
                validationResults: get(itemValidationResultsAtom),
                externalFiles: get(composition.currentMessageExternalFilesAtom),
                readerAttachment: get(composition.currentReaderAttachmentAtom),
                collections: get(composition.currentMessageCollectionsAtom),
                views: get(composition.currentMessageViewsAtom),
                searchableLibraryIds: get(searchableLibraryIdsAtom),
            },
        }),
        sendFromTicket: async (_get: unknown, _set: unknown, ticket: { accepted: boolean }, send: () => Promise<unknown>) => {
            await send();
            return ticket.accepted;
        },
        withThreadWriter: (set: unknown, operation: (set: unknown, sessionSet: unknown) => Promise<unknown>) => operation(set, set),
        parkResumeForMessage: async () => true,
        __sendWSMessageMock: sendWSMessageMock,
    };
});

// messageComposition transitively imports reader utils / popup UI; provide the
// atoms actions.ts uses. The add-items atom mirrors the real one closely enough
// for the staging assertions (append, dedupe by key).
vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    const currentMessageItemsAtom = atom<any[]>([]);
    const currentMessageExternalFilesAtom = atom<any[]>([]);
    const currentMessageViewsAtom = atom<any[]>([]);
    const currentReaderAttachmentAtom = atom<any>(null);
    const currentMessageCollectionsAtom = atom<any[]>([]);
    const addCollectionsToCurrentMessageAtom = atom(null, (get, set, collections: any[]) => {
        const current = get(currentMessageCollectionsAtom);
        const added = collections.filter((c) => !current.some((a: any) => a.library_id === c.library_id && a.zotero_key === c.zotero_key));
        if (added.length > 0) set(currentMessageCollectionsAtom, [...current, ...added]);
    });
    const addViewsToCurrentMessageAtom = atom(null, (get, set, views: any[]) => {
        set(currentMessageViewsAtom, [...get(currentMessageViewsAtom), ...views]);
    });
    const addItemsToCurrentMessageItemsAtom = atom(null, (get, set, items: any[]) => {
        const current = get(currentMessageItemsAtom);
        const added = items.filter((i) => !current.some((c: any) => c.key === i.key));
        if (added.length > 0) set(currentMessageItemsAtom, [...current, ...added]);
    });
    const attachCommandTargetsMock = vi.fn();
    return {
        currentMessageItemsAtom,
        currentMessageExternalFilesAtom,
        currentMessageCollectionsAtom,
        currentMessageViewsAtom,
        currentReaderAttachmentAtom,
        addCollectionsToCurrentMessageAtom,
        addViewsToCurrentMessageAtom,
        pendingPillInsertsAtom: atom<unknown[]>([]),
        currentMessageContentAtom: atom(''),
        currentMessagePillsAtom: atom<any[]>([]),
        composerResetTokenAtom: atom(0),
        addItemsToCurrentMessageItemsAtom,
        // Attaches like the real one; its ownership bookkeeping is covered in
        // clearComposer.test.ts. Records what it was asked to replace.
        attachCommandTargetsAtom: atom(null, (_get, set, payload: any) => {
            attachCommandTargetsMock(payload);
            if (payload.items.length > 0) set(addItemsToCurrentMessageItemsAtom, payload.items);
            if (payload.collections.length > 0) set(addCollectionsToCurrentMessageAtom, payload.collections);
            if (payload.views.length > 0) set(addViewsToCurrentMessageAtom, payload.views);
        }),
        __attachCommandTargetsMock: attachCommandTargetsMock,
    };
});

vi.mock('../../../react/atoms/zoteroContext', async () => {
    const { atom } = await import('jotai');
    return { zoteroContextAtom: atom({}) };
});

vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom } = await import('jotai');
    const addPopupMessageMock = vi.fn();
    return {
        addPopupMessageAtom: atom(null, (_get, _set, message: unknown) => addPopupMessageMock(message)),
        __addPopupMessageMock: addPopupMessageMock,
    };
});

vi.mock('../../../react/atoms/itemValidation', async () => {
    const { atom } = await import('jotai');
    return {
        itemValidationResultsAtom: atom(new Map()),
        isRejectedItemValidation: vi.fn(() => false),
    };
});

// Target binding is synchronous (staging) and prompt-variable resolution is
// not (send); both are stubbed so tests drive them independently.
vi.mock('../../../react/utils/promptVariables', () => ({
    EMPTY_VARIABLE_HINTS: {},
    resolveTargetContext: vi.fn(() => ({
        items: [],
        collections: [],
        views: [],
        itemsExcluded: false,
        collectionsExcluded: false,
    })),
    resolvePromptVariables: vi.fn(async (text: string) => ({
        text: `resolved:${text}`,
        items: [],
        collections: [],
        views: [],
        emptyItemVariables: [],
    })),
}));

// actionVisibility pulls in sourceUtils → supabaseClient; actions.ts only
// needs `computeActionGroups` from it.
vi.mock('../../../react/utils/actionVisibility', () => ({
    computeActionGroups: vi.fn(() => []),
}));

// converters pulls in src serializers → supabase-backed services; actions.ts
// only needs `toValidatedMessageAttachment` from it.
vi.mock('../../../react/types/attachments/converters', () => ({
    toValidatedMessageAttachment: vi.fn(async () => null),
}));

vi.mock('../../../react/types/actionStorage', () => ({
    getMergedActions: vi.fn(() => []),
    getActionCustomizations: vi.fn(() => ({ version: 1, overrides: {}, custom: [] })),
    saveActionCustomizations: vi.fn(),
    saveActionLastUsed: vi.fn(),
    isBuiltinAction: vi.fn((id: string) => id.startsWith('builtin-')),
}));

// actions.ts imports searchableLibraryIdsAtom from ./profile; mock it to make
// the test items' library (1) searchable so the exclusion gate passes.
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        searchableLibraryIdsAtom: atom<number[]>([1]),
    };
});

// Portable library refs resolve to this device's libraries: 'u' → 1, 'g42' → 2.
vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveLibraryRef: (ref: { library_ref?: string; library_id?: number }) =>
        ref.library_ref === 'u' ? 1 : ref.library_ref === 'g42' ? 2 : ref.library_id ?? null,
}));

// =============================================================================
// Imports (after mocks)
// =============================================================================

import {
    actionsAtom,
    buildEditedPromptActionsAtom,
    resolveActionForStagingAtom,
    resolvePillsToPromptActionsAtom,
    sendComposedMessageAtom,
    stageActionPillAtom,
} from '../../../react/atoms/actions';
import {
    currentMessageCollectionsAtom,
    currentMessageExternalFilesAtom,
    currentMessageItemsAtom,
    currentMessagePillsAtom,
    currentMessageViewsAtom,
    currentReaderAttachmentAtom,
    composerResetTokenAtom,
    pendingPillInsertsAtom,
} from '../../../react/atoms/messageComposition';
import { activeFeatureTaskAtom } from '../../../react/atoms/featureCreditRuns';
import { resolvePromptVariables, resolveTargetContext } from '../../../react/utils/promptVariables';
import { toValidatedMessageAttachment } from '../../../react/types/attachments/converters';
import type { Action } from '@beaver/agent-core/types/actions';

const sendWSMessageMock = (await import('../../../react/atoms/agentRunAtoms') as any).__sendWSMessageMock as ReturnType<typeof vi.fn>;
const addPopupMessageMock = (await import('../../../react/utils/popupMessageUtils') as any).__addPopupMessageMock as ReturnType<typeof vi.fn>;
const { isRejectedItemValidation } = await import('../../../react/atoms/itemValidation') as any;
const attachCommandTargetsMock = (await import('../../../react/atoms/messageComposition') as any).__attachCommandTargetsMock as ReturnType<typeof vi.fn>;

const summarizeAction: Action = {
    id: 'custom-1',
    title: 'Summarize',
    text: 'Summarize the selected papers.',
    targets: ['items'],
    category: 'research',
};

const critiqueAction: Action = {
    id: 'custom-2',
    title: 'Critique',
    text: 'Critique it.',
    targets: ['items'],
    category: 'research',
};

function makeStore(actions: Action[] = [summarizeAction]) {
    const store = createStore();
    store.set(actionsAtom, actions);
    return store;
}

/** Attach an item to the message, as an item action's staging does. */
function attachItem(store: ReturnType<typeof createStore>) {
    store.set(currentMessageItemsAtom, [{ libraryID: 1, key: 'ITEM0001' } as any]);
}

/** Stage an action the way a launcher surface does, returning its pill. */
function stage(
    store: ReturnType<typeof createStore>,
    payload: Parameters<typeof resolveActionForStagingAtom['write']>[2],
) {
    return store.set(resolveActionForStagingAtom, payload);
}

/** What the next staging call binds its target type to. */
function nextTargets(context: Partial<{
    items: any[];
    collections: any[];
    views: any[];
    itemsExcluded: boolean;
    collectionsExcluded: boolean;
}>) {
    vi.mocked(resolveTargetContext).mockReturnValueOnce({
        items: [],
        collections: [],
        views: [],
        itemsExcluded: false,
        collectionsExcluded: false,
        ...context,
    } as any);
}

beforeEach(() => {
    vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('resolveActionForStagingAtom', () => {
    it('returns a pill for the action', () => {
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'items' })).toMatchObject({
            commandName: 'summarize',
            actionId: 'custom-1',
            targetType: 'items',
            title: 'Summarize',
        });
    });

    it('attaches the targets the action binds to', () => {
        const item = { libraryID: 1, key: 'ABC' };
        nextTargets({ items: [item] });
        const store = makeStore();
        stage(store, { actionId: 'custom-1', targetType: 'items' });
        expect(store.get(currentMessageItemsAtom)).toEqual([item]);
    });

    it('leaves the action prompt alone until the message is sent', () => {
        const store = makeStore();
        stage(store, { actionId: 'custom-1', targetType: 'items' });
        expect(resolvePromptVariables).not.toHaveBeenCalled();
    });

    it('merges bound collections with the ones already on the message', () => {
        const a = { library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null };
        const b = { library_id: 1, zotero_key: 'COLLB', name: 'B', parent_key: null };
        nextTargets({ collections: [a, b] });
        const store = makeStore();
        store.set(currentMessageCollectionsAtom, [a]);
        stage(store, { actionId: 'custom-1', targetType: 'collection' });
        // A was already attached; B must still reach the model.
        expect(store.get(currentMessageCollectionsAtom)).toEqual([a, b]);
    });

    it('leaves the composer alone when the caller keeps its own attachments', () => {
        const item = { libraryID: 1, key: 'ABC' };
        const collection = { library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null };
        nextTargets({ items: [item], collections: [collection] });
        const store = makeStore();
        expect(stage(store, {
            actionId: 'custom-1', targetType: 'items', attachToComposer: false,
        })).toBeTruthy();
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(store.get(currentMessageCollectionsAtom)).toEqual([]);
    });

    it('binds the context override instead of the live Zotero state', () => {
        const store = makeStore();
        const override = { items: [{ libraryID: 1, key: 'ABC' } as any], collections: [] };
        stage(store, { actionId: 'custom-1', targetType: 'items', contextOverride: override });
        expect(resolveTargetContext).toHaveBeenCalledWith('items', override);
    });

    it('stages nothing when the bound items are all in an excluded library', () => {
        nextTargets({ itemsExcluded: true });
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'items' })).toBeNull();
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('stages nothing when the bound collections are all in an excluded library', () => {
        nextTargets({ collectionsExcluded: true });
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'collection' })).toBeNull();
        expect(store.get(currentMessageCollectionsAtom)).toEqual([]);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('stages nothing when a bound item is rejected by validation', () => {
        nextTargets({ items: [{ libraryID: 1, key: 'ABC' }] });
        vi.mocked(isRejectedItemValidation).mockReturnValueOnce(true);
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'items' })).toBeNull();
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('tells the user how many selected items the action left out', () => {
        const items = [{ libraryID: 1, key: 'A' }, { libraryID: 1, key: 'B' }];
        nextTargets({ items });
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'items', contextOverride: { items, collections: [] } as any, selectionCap: { kept: 2, total: 57 } }))
            .not.toBeNull();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({
            type: 'info',
            title: 'Only 2 of 57 selected items attached',
            text: 'Summarize runs on at most 2 of the 57 selected items.',
        }));
    });

    it('suggests a collection when the action runs on one', () => {
        nextTargets({ items: [{ libraryID: 1, key: 'A' }] });
        const store = makeStore([{ ...summarizeAction, targets: ['items', 'collection'] }]);
        stage(store, { actionId: 'custom-1', targetType: 'items', selectionCap: { kept: 50, total: 57 } });
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({
            text: expect.stringContaining('put them in a collection'),
        }));
    });

    it('stays quiet when the selection fit', () => {
        nextTargets({ items: [{ libraryID: 1, key: 'A' }] });
        const store = makeStore();
        stage(store, { actionId: 'custom-1', targetType: 'items' });
        expect(addPopupMessageMock).not.toHaveBeenCalled();
    });

    it('leaves out the items Beaver cannot use and stages the rest', () => {
        const good = { libraryID: 1, key: 'GOOD0001' };
        const big = { libraryID: 1, key: 'BIG00001' };
        nextTargets({ items: [good, big] });
        vi.mocked(isRejectedItemValidation).mockImplementation((item: any) => item.key === 'BIG00001');
        const store = makeStore();
        expect(stage(store, { actionId: 'custom-1', targetType: 'items' })).not.toBeNull();
        vi.mocked(isRejectedItemValidation).mockImplementation(() => false);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', title: '1 item left out' }));
        expect(addPopupMessageMock).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Action skipped' }));
    });

    it('uses the fallback title when the action definition is unavailable', () => {
        const store = makeStore([]);
        expect(stage(store, { actionId: 'missing', fallbackTitle: 'My Skill' }))
            .toMatchObject({ commandName: 'my-skill', title: 'My Skill' });
    });
});

describe('sendComposedMessageAtom', () => {
    it('keeps pill tokens verbatim in content and sends structured actions', async () => {
        const store = makeStore();
        attachItem(store);
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        const ok = await store.set(sendComposedMessageAtom, {
            baseText: '/summarize and focus on methods ',
            pills: [{ ...pill, offset: 0 }],
            hasUserText: true,
        });
        expect(ok).toBe(true);
        const [message, options] = sendWSMessageMock.mock.calls[0];
        expect(message).toBe('/summarize and focus on methods');
        expect(options.hasUserText).toBe(true);
        expect(options.actions).toEqual([{
            command: 'summarize',
            action_id: 'custom-1',
            title: 'Summarize',
            prompt: 'resolved:Summarize the selected papers.',
            target_type: 'items',
            category: 'research',
        }]);
    });

    it('does not re-bind the action targets at send', async () => {
        const store = makeStore();
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        // Passing no target type is what keeps the send from re-reading the
        // Zotero selection; only the prompt text is resolved.
        expect(resolvePromptVariables).toHaveBeenCalledWith('Summarize the selected papers.', undefined);
    });

    it('sends the attachments the user is left with', async () => {
        const kept = { libraryID: 1, key: 'KEEP' };
        const removed = { libraryID: 1, key: 'DROP' };
        nextTargets({ items: [kept, removed] });
        const store = makeStore();
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        // The user removes one of the bound targets before sending.
        store.set(currentMessageItemsAtom, [kept]);
        await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        expect(store.get(currentMessageItemsAtom)).toEqual([kept]);
    });

    it('attaches the items a {{variable}} prompt resolves to', async () => {
        // Prompt variables still resolve on the way out, and the items they
        // name are merged in as they always have been.
        const item = { libraryID: 1, key: 'ABC' };
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [item], collections: [], views: [], emptyItemVariables: [],
        } as any);
        const store = makeStore();
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        // Sent with the message; the message box is left as it was.
        expect(sendWSMessageMock.mock.calls[0][1].ticket.inputs.items).toEqual([item]);
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
    });

    it('aborts without sending when a variable resolves to no items', async () => {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [], collections: [], views: [], emptyItemVariables: ['selected_items'],
        } as any);
        const store = makeStore();
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        const ok = await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        expect(ok).toBe(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    });

    it('aborts without sending when a variable resolves to an excluded item', async () => {
        // Library 2 is not in the searchable set ([1]).
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [{ libraryID: 2, key: 'XYZ' }], collections: [], views: [], emptyItemVariables: [],
        } as any);
        const store = makeStore();
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        const ok = await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        expect(ok).toBe(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('sends a {{variable}} action without the items Beaver cannot use', async () => {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [{ libraryID: 1, key: 'GOOD0001' }, { libraryID: 1, key: 'BIG00001' }],
            collections: [], views: [], emptyItemVariables: [],
        } as any);
        vi.mocked(isRejectedItemValidation).mockImplementation((item: any) => item.key === 'BIG00001');
        const store = makeStore();
        const pill = { commandName: 'summarize', actionId: 'custom-1', targetType: 'items' as const };
        const ok = await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill] });
        vi.mocked(isRejectedItemValidation).mockImplementation(() => false);
        expect(ok).toBe(true);
        expect(sendWSMessageMock.mock.calls[0][1].ticket.inputs.items.map((i: any) => i.key)).toEqual(['GOOD0001']);
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ title: '1 item left out' }));
    });

    it('prefers the pill title snapshot over the current action title', async () => {
        const store = makeStore([{ ...summarizeAction, title: 'Renamed Later' }]);
        attachItem(store);
        await store.set(sendComposedMessageAtom, {
            baseText: '/summarize',
            pills: [{ commandName: 'summarize', actionId: 'custom-1', title: 'Summarize' }],
        });
        expect(sendWSMessageMock.mock.calls[0][1].actions[0].title).toBe('Summarize');
    });

    it('sends prompt: null when the action was deleted after staging', async () => {
        const store = makeStore([]);
        const ok = await store.set(sendComposedMessageAtom, {
            baseText: '/gone please',
            pills: [{ commandName: 'gone', actionId: 'deleted-id', title: 'Gone' }],
        });
        expect(ok).toBe(true);
        const [message, options] = sendWSMessageMock.mock.calls[0];
        expect(message).toBe('/gone please');
        expect(options.actions).toEqual([{
            command: 'gone',
            action_id: 'deleted-id',
            title: 'Gone',
            prompt: null,
            target_type: undefined,
        }]);
    });

    it('dedupes repeated pills of the same command', async () => {
        const store = makeStore();
        attachItem(store);
        const pill = stage(store, { actionId: 'custom-1', targetType: 'items' })!;
        await store.set(sendComposedMessageAtom, {
            baseText: '/summarize then /summarize',
            pills: [pill, pill],
        });
        expect(sendWSMessageMock.mock.calls[0][1].actions).toHaveLength(1);
        expect(resolvePromptVariables).toHaveBeenCalledTimes(1);
    });
});

describe('sending from a feature-credit setup card', () => {
    const colorCode: Action = { id: 'builtin-color-code', name: 'color-code', title: 'Color-code this paper', text: 'Color-code.', targets: ['attachment'] };
    const pill = (action: Action) => ({ commandName: action.name!, actionId: action.id, title: action.title });

    it.each([null, 'annotate'])('tracks the home button with setup %s', async (setup) => {
        const store = makeStore([colorCode]);
        attachItem(store);
        store.set(activeFeatureTaskAtom, setup);
        await store.set(sendComposedMessageAtom, {
            baseText: '/color-code', pills: [{ ...pill(colorCode), fromHome: true }],
        });
        const options = sendWSMessageMock.mock.calls[0][1];
        expect(options.origin).toEqual({ kind: 'home_action', action_id: colorCode.id });
        expect(options.featureTask).toBe(setup ?? undefined);
    });

    it('names the task when the message runs the task action', async () => {
        const store = makeStore([colorCode, summarizeAction]);
        attachItem(store);
        store.set(activeFeatureTaskAtom, 'annotate');
        await store.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        expect(sendWSMessageMock.mock.calls[0][1]).not.toHaveProperty('origin');
        expect(sendWSMessageMock.mock.calls[0][1].featureTask).toBe('annotate');
    });

    it('names no task for another action, or without a setup card', async () => {
        const store = makeStore([colorCode, summarizeAction]);
        attachItem(store);
        store.set(activeFeatureTaskAtom, 'annotate');
        await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [pill({ ...summarizeAction, name: 'summarize' })] });
        expect(sendWSMessageMock.mock.calls[0][1]).not.toHaveProperty('featureTask');

        store.set(activeFeatureTaskAtom, null);
        await store.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        expect(sendWSMessageMock.mock.calls[1][1]).not.toHaveProperty('featureTask');
    });

    it('runs the annotate task on the PDF open in the reader, which its setup card accepts', async () => {
        const store = makeStore([colorCode]);
        store.set(currentReaderAttachmentAtom, { id: 9, key: 'READER01', libraryID: 1 } as unknown as Zotero.Item);
        store.set(activeFeatureTaskAtom, 'annotate');
        await store.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        expect(sendWSMessageMock).toHaveBeenCalledTimes(1);
        expect(sendWSMessageMock.mock.calls[0][1].featureTask).toBe('annotate');

        // Without a setup card the open file does not count as a target.
        const plain = makeStore([colorCode]);
        plain.set(currentReaderAttachmentAtom, { id: 9, key: 'READER01', libraryID: 1 } as unknown as Zotero.Item);
        await plain.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        expect(sendWSMessageMock).toHaveBeenCalledTimes(1);
    });

    it('names no task on a later message, once the chat input was reset', async () => {
        const store = makeStore([colorCode]);
        attachItem(store);
        store.set(activeFeatureTaskAtom, 'annotate');
        await store.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        // Sending clears the chat input.
        store.set(composerResetTokenAtom, store.get(composerResetTokenAtom) + 1);
        await store.set(sendComposedMessageAtom, { baseText: '/color-code', pills: [pill(colorCode)] });
        expect(sendWSMessageMock.mock.calls[0][1].featureTask).toBe('annotate');
        expect(sendWSMessageMock.mock.calls[1][1]).not.toHaveProperty('featureTask');
    });
});

describe('collection actions over saved searches and views', () => {
    const findGaps: Action = {
        id: 'custom-gaps',
        title: 'Find gaps',
        text: 'Find gaps in this collection.',
        targets: ['collection'],
        category: 'research',
    };
    const unfiled = {
        type: 'special_collection', special_collection: 'unfiled', library_id: 1, library_ref: 'u', name: 'Unfiled Items',
    };
    const search = { type: 'saved_search', library_ref: 'u', zotero_key: 'SRCH0001', name: 'Beaver' };
    const pill = { commandName: 'find-gaps', actionId: 'custom-gaps', targetType: 'collection' as const };

    it('attaches the saved searches and views the action binds to when picked', () => {
        nextTargets({ views: [search, unfiled] });
        const store = makeStore([findGaps]);
        expect(stage(store, { actionId: 'custom-gaps', targetType: 'collection' })).toBeTruthy();
        expect(store.get(currentMessageViewsAtom)).toEqual([search, unfiled]);
    });

    it('stages nothing when the bound views are all in an excluded library', () => {
        nextTargets({ collectionsExcluded: true });
        const store = makeStore([findGaps]);
        expect(stage(store, { actionId: 'custom-gaps', targetType: 'collection' })).toBeNull();
        expect(store.get(currentMessageViewsAtom)).toEqual([]);
    });

    it('sends when the message carries a view', async () => {
        const store = makeStore([findGaps]);
        store.set(currentMessageViewsAtom, [unfiled]);
        expect(await store.set(sendComposedMessageAtom, { baseText: '/find-gaps', pills: [pill] })).toBe(true);
        expect(sendWSMessageMock).toHaveBeenCalledOnce();
    });

    it('sends when the message carries a collection', async () => {
        const store = makeStore([findGaps]);
        store.set(currentMessageCollectionsAtom, [{ library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null }]);
        expect(await store.set(sendComposedMessageAtom, { baseText: '/find-gaps', pills: [pill] })).toBe(true);
    });

    it('aborts when the attached view\'s library was excluded after the action was picked', async () => {
        // Library 2 is not in the searchable set ([1]); the send path would
        // drop the view and run the action on nothing.
        const store = makeStore([findGaps]);
        store.set(currentMessageViewsAtom, [{ ...unfiled, library_id: 2, library_ref: 'g42' }]);
        expect(await store.set(sendComposedMessageAtom, { baseText: '/find-gaps', pills: [pill] })).toBe(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
    });

    it('aborts when the attached collection\'s library was excluded after the action was picked', async () => {
        const store = makeStore([findGaps]);
        store.set(currentMessageCollectionsAtom, [{ library_id: 2, zotero_key: 'COLLA', name: 'A', parent_key: null }]);
        expect(await store.set(sendComposedMessageAtom, { baseText: '/find-gaps', pills: [pill] })).toBe(false);
    });

    it('refuses an edit whose only collection target is in an excluded library', async () => {
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [pill],
            existingAttachments: [{ ...unfiled, library_id: 2, library_ref: 'g42' } as any],
        });
        expect(result).toBeNull();
    });

    it('aborts when the user removed the collection target before sending', async () => {
        const store = makeStore([findGaps]);
        expect(await store.set(sendComposedMessageAtom, { baseText: '/find-gaps', pills: [pill] })).toBe(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Action skipped' }));
    });

    it('runs an action that also takes a topic on the topic when its collection was removed', async () => {
        const review: Action = { ...findGaps, id: 'custom-review', targets: ['items', 'collection', 'global'] };
        const store = makeStore([review]);
        const reviewPill = { commandName: 'review', actionId: 'custom-review', targetType: 'collection' as const };
        const ok = await store.set(sendComposedMessageAtom, { baseText: '/review urban heat islands', pills: [reviewPill] });
        expect(ok).toBe(true);
        expect(addPopupMessageMock).not.toHaveBeenCalled();
        expect(sendWSMessageMock.mock.calls[0][1].actions[0].target_type).toBe('global');
    });

    it('keeps the collection target when the collection is still attached', async () => {
        const review: Action = { ...findGaps, id: 'custom-review', targets: ['items', 'collection', 'global'] };
        const store = makeStore([review]);
        store.set(currentMessageCollectionsAtom, [{ library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null }]);
        const reviewPill = { commandName: 'review', actionId: 'custom-review', targetType: 'collection' as const };
        await store.set(sendComposedMessageAtom, { baseText: '/review', pills: [reviewPill] });
        expect(sendWSMessageMock.mock.calls[0][1].actions[0].target_type).toBe('collection');
    });

    it('runs on the items attached in place of a removed collection', async () => {
        const tag: Action = { ...findGaps, id: 'custom-tag', targets: ['items', 'collection'] };
        const store = makeStore([tag]);
        attachItem(store);
        const tagPill = { commandName: 'tag', actionId: 'custom-tag', targetType: 'collection' as const };
        expect(await store.set(sendComposedMessageAtom, { baseText: '/tag', pills: [tagPill] })).toBe(true);
        expect(sendWSMessageMock.mock.calls[0][1].actions[0].target_type).toBe('items');
    });

    it('refuses an item action whose only item the send gate would drop', async () => {
        const store = makeStore();
        attachItem(store);
        vi.mocked(isRejectedItemValidation).mockReturnValue(true);
        const itemsPill = { commandName: 'summarize', actionId: 'custom-1', targetType: 'items' as const };
        expect(await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [itemsPill] })).toBe(false);
        vi.mocked(isRejectedItemValidation).mockReturnValue(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
    });

    it('runs a file action on a file attached from disk', async () => {
        const store = makeStore([{ ...summarizeAction, targets: ['attachment'] }]);
        store.set(currentMessageExternalFilesAtom, [{ id: 'f1', name: 'paper.pdf' }]);
        const filePill = { commandName: 'summarize', actionId: 'custom-1', targetType: 'attachment' as const };
        expect(await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [filePill] })).toBe(true);
    });

    it('names the unresolved prompt variable before the missing target', async () => {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [], collections: [], views: [], emptyItemVariables: ['open_attachment'],
        } as any);
        const store = makeStore();
        const itemsPill = { commandName: 'summarize', actionId: 'custom-1', targetType: 'items' as const };
        expect(await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [itemsPill] })).toBe(false);
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ text: 'No items found for this prompt.' }));
    });

    it('refuses an item action whose items were all removed', async () => {
        const store = makeStore();
        const itemsPill = { commandName: 'summarize', actionId: 'custom-1', targetType: 'items' as const };
        expect(await store.set(sendComposedMessageAtom, { baseText: '/summarize', pills: [itemsPill] })).toBe(false);
        expect(sendWSMessageMock).not.toHaveBeenCalled();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Action skipped' }));
    });

    it('attaches the views an action added to an edit binds to', async () => {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [], collections: [], views: [search], emptyItemVariables: [],
        } as any);
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, { pills: [pill], existingAttachments: [] });
        expect(result?.addedAttachments).toEqual([search]);
    });

    it('does not re-add a view the edited message already carries', async () => {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [], collections: [], views: [unfiled], emptyItemVariables: [],
        } as any);
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [pill],
            existingAttachments: [{ ...unfiled, library_ref: undefined } as any],
        });
        expect(result?.addedAttachments).toEqual([]);
    });

    it('accepts an edited message that already carries a view', async () => {
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [pill],
            existingAttachments: [unfiled as any],
        });
        expect(result).not.toBeNull();
    });

    it('accepts an edited view from another device by its portable library', async () => {
        // The other device's local library_id (7) means nothing here.
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [pill],
            existingAttachments: [{ ...unfiled, library_id: 7 } as any],
        });
        expect(result).not.toBeNull();
    });

    it('refuses an edit whose collection action has nothing to run on', async () => {
        const store = makeStore([findGaps]);
        const result = await store.set(buildEditedPromptActionsAtom, { pills: [pill], existingAttachments: [] });
        expect(result).toBeNull();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Action skipped' }));
    });
});

describe('buildEditedPromptActionsAtom', () => {
    it('reports unavailable table targets and leaves the edit intact for retry', async () => {
        const item = {
            libraryID: 1, key: 'ABCDEFGH', parentItem: null,
            isRegularItem: () => false, isAttachment: () => true, isNote: () => false,
        };
        const targets = { text: 'x', items: [item], collections: [], views: [], emptyItemVariables: [] };
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce(targets as any).mockResolvedValueOnce(targets as any);
        vi.mocked(toValidatedMessageAttachment).mockRejectedValueOnce(new Error('Table unavailable (file_missing).'));
        vi.stubGlobal('Zotero', { ...Zotero, Items: { loadDataTypes: vi.fn().mockResolvedValue(undefined) } });
        const store = makeStore();
        const payload = {
            pills: [{ commandName: 'summarize', actionId: 'custom-1', targetType: 'items' as const }],
            existingAttachments: [],
        };
        const original = structuredClone(payload);
        expect(await store.set(buildEditedPromptActionsAtom, payload)).toBeNull();
        expect(addPopupMessageMock).toHaveBeenCalledWith(expect.objectContaining({
            type: 'error', title: 'Unable to submit edit',
            text: expect.stringContaining('Table unavailable (file_missing).'),
        }));
        expect(payload).toEqual(original);
        expect(sendWSMessageMock).not.toHaveBeenCalled();

        const attachment = { type: 'table' as const, reference: { kind: 'table' as const, key: 'u-ABCDEFGH', title: 'Restored table' } };
        vi.mocked(toValidatedMessageAttachment).mockResolvedValueOnce(attachment);
        expect(await store.set(buildEditedPromptActionsAtom, payload)).toMatchObject({ addedAttachments: [attachment] });
    });

    const collectionAction: Action = {
        id: 'custom-1',
        title: 'Summarize',
        text: 'Summarize the collection.',
        targets: ['collection'],
        category: 'research',
    };

    /** Collections a pill added during the edit resolves to on submit. */
    function nextEditTargets(collections: any[]) {
        vi.mocked(resolvePromptVariables).mockResolvedValueOnce({
            text: 'x', items: [], collections, views: [], emptyItemVariables: [],
        } as any);
    }

    it('binds the targets of a pill added during the edit', async () => {
        // The overlay has no composer to attach to, so unlike a compose pill
        // its targets are resolved when the edit is submitted.
        const store = makeStore([collectionAction]);
        await store.set(buildEditedPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1', targetType: 'collection' }],
            existingAttachments: [],
        });
        expect(resolvePromptVariables).toHaveBeenCalledWith('Summarize the collection.', 'collection');
    });

    it('adds only the collections the edited message is missing', async () => {
        const a = { library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null };
        const b = { library_id: 1, zotero_key: 'COLLB', name: 'B', parent_key: null };
        nextEditTargets([a, b]);
        const store = makeStore([collectionAction]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1' }],
            existingAttachments: [{ type: 'collection', ...a }],
        });
        // A is already attached to the message; only B is newly added.
        expect(result?.addedAttachments).toEqual([{ type: 'collection', ...b }]);
    });

    it('adds every resolved collection when the message carries none', async () => {
        const a = { library_id: 1, zotero_key: 'COLLA', name: 'A', parent_key: null };
        const b = { library_id: 1, zotero_key: 'COLLB', name: 'B', parent_key: null };
        nextEditTargets([a, b]);
        const store = makeStore([collectionAction]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1' }],
            existingAttachments: [],
        });
        expect(result?.addedAttachments).toEqual([
            { type: 'collection', ...a },
            { type: 'collection', ...b },
        ]);
    });

    it('does not let an item attachment sharing a key mask a collection', async () => {
        // Collection and item keys are separate Zotero namespaces, so an item
        // attachment with the same key must not dedup the collection away.
        const a = { library_id: 1, zotero_key: 'SAMEKEY', name: 'A', parent_key: null };
        nextEditTargets([a]);
        const store = makeStore([collectionAction]);
        const result = await store.set(buildEditedPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1' }],
            existingAttachments: [{ type: 'source', library_id: 1, zotero_key: 'SAMEKEY' }],
        });
        expect(result?.addedAttachments).toEqual([{ type: 'collection', ...a }]);
    });
});

describe('resolvePillsToPromptActionsAtom (edited-message reuse)', () => {
    const persistedAction = {
        command: 'summarize',
        action_id: 'custom-1',
        title: 'Summarize',
        prompt: 'Original resolved prompt',
        target_type: 'items' as const,
    };

    it('reuses the persisted wire entry for pills flagged as persisted', async () => {
        const store = makeStore();
        const resolved = await store.set(resolvePillsToPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1', title: 'Summarize', persisted: true }],
            persistedActions: [persistedAction],
        });
        expect(resolved?.actions).toEqual([persistedAction]);
        expect(resolvePromptVariables).not.toHaveBeenCalled();
    });

    it('resolves fresh for a reinserted pill with the same command (no persisted flag)', async () => {
        const store = makeStore();
        const resolved = await store.set(resolvePillsToPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1', title: 'Summarize' }],
            persistedActions: [persistedAction],
            hasItemTarget: true,
        });
        expect(resolvePromptVariables).toHaveBeenCalledTimes(1);
        expect(resolved?.actions[0].prompt).toBe('resolved:Summarize the selected papers.');
    });

    it('reuses the persisted entry for surviving pills of deleted actions', async () => {
        const store = makeStore([]);
        const resolved = await store.set(resolvePillsToPromptActionsAtom, {
            pills: [{ commandName: 'summarize', actionId: 'custom-1', title: 'Summarize', missing: true, persisted: true }],
            persistedActions: [persistedAction],
        });
        expect(resolved?.actions).toEqual([persistedAction]);
    });
});

describe('stageActionPillAtom', () => {
    it('hands the resolved pill to the input', () => {
        const store = makeStore();
        expect(store.set(stageActionPillAtom, { actionId: 'custom-1', targetType: 'items' })).toBe(true);
        const pending = store.get(pendingPillInsertsAtom) as any[];
        expect(pending).toHaveLength(1);
        expect(pending[0].descriptor).toMatchObject({
            commandName: 'summarize',
            actionId: 'custom-1',
            targetType: 'items',
            title: 'Summarize',
        });
    });

    it('queues a second pill instead of displacing an unclaimed one', () => {
        // An editor claims a pill on a timer, so one staged moments ago may
        // still be waiting; both actions were launched and both are inserted.
        const store = makeStore([summarizeAction, critiqueAction]);
        store.set(stageActionPillAtom, { actionId: 'custom-1', targetType: 'items' });
        store.set(stageActionPillAtom, { actionId: 'custom-2', targetType: 'items' });
        const pending = store.get(pendingPillInsertsAtom) as any[];
        expect(pending.map(p => p.descriptor.commandName)).toEqual(['summarize', 'critique']);
    });

    it('stages no pill when the action cannot run', () => {
        nextTargets({ itemsExcluded: true });
        const store = makeStore();
        expect(store.set(stageActionPillAtom, { actionId: 'custom-1', targetType: 'items' })).toBe(false);
        expect(store.get(pendingPillInsertsAtom)).toEqual([]);
    });

    it('carries the text to put after the pill', () => {
        const store = makeStore();
        store.set(stageActionPillAtom, { actionId: 'custom-1', argumentText: 'the methods' });
        const pending = store.get(pendingPillInsertsAtom) as any[];
        expect(pending[0].argumentText).toBe('the methods');
    });

    it('takes the place of the commands in the input and those waiting to be inserted', () => {
        const store = makeStore([summarizeAction, critiqueAction]);
        store.set(currentMessagePillsAtom, [{ commandName: 'summarize', actionId: 'custom-1' }]);
        store.set(stageActionPillAtom, { actionId: 'custom-2', targetType: 'items', replaceStaged: true });
        store.set(stageActionPillAtom, { actionId: 'custom-1', targetType: 'items', replaceStaged: true });

        // The superseded pick never reaches the editor.
        const pending = store.get(pendingPillInsertsAtom) as any[];
        expect(pending.map(p => [p.descriptor.actionId, p.swapActionIds])).toEqual([['custom-1', ['custom-1', 'custom-2']]]);
        expect(attachCommandTargetsMock.mock.calls.map(([payload]) => payload.replaces))
            .toEqual([['custom-1'], ['custom-1', 'custom-2']]);
    });

    it('names the attached items an action runs on when it binds no target type', () => {
        const store = makeStore();
        const file = { libraryID: 1, key: 'PDF1' };
        store.set(stageActionPillAtom, { actionId: 'custom-1', contextOverride: { items: [file] as any, collections: [] }, replaceStaged: true });
        expect(attachCommandTargetsMock.mock.calls[0][0]).toMatchObject({ items: [], using: [file] });
    });

    it('adds to the commands in the input unless asked to take their place', () => {
        const store = makeStore([summarizeAction, critiqueAction]);
        store.set(currentMessagePillsAtom, [{ commandName: 'summarize', actionId: 'custom-1' }]);
        store.set(stageActionPillAtom, { actionId: 'custom-2', targetType: 'items' });
        expect((store.get(pendingPillInsertsAtom) as any[])[0].swapActionIds).toBeUndefined();
        expect(attachCommandTargetsMock.mock.calls[0][0].replaces).toEqual([]);
    });

    it('binds and attaches nothing when staged without a target type', () => {
        const store = makeStore([{ ...summarizeAction, targets: ['global'] }]);
        expect(store.set(stageActionPillAtom, { actionId: 'custom-1' })).toBe(true);
        expect(resolveTargetContext).toHaveBeenCalledWith(undefined, undefined);
        expect((store.get(pendingPillInsertsAtom) as any[])[0].descriptor.targetType).toBeUndefined();
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(store.get(currentMessageCollectionsAtom)).toEqual([]);
        expect(store.get(currentMessageViewsAtom)).toEqual([]);
    });
});
