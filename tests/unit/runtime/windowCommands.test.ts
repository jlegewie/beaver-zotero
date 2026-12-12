import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
const state = vi.hoisted(() => ({ store: undefined as any, load: vi.fn(), confirm: vi.fn(), alert: vi.fn(), focus: vi.fn() }));
vi.mock('../../../react/store', () => ({ store: {
    get: (...args: any[]) => state.store.get(...args),
    set: (...args: any[]) => state.store.set(...args),
    sub: (...args: any[]) => state.store.sub(...args),
} }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ getHostWindow: () => ({ focus: state.focus, alert: state.alert, setTimeout, clearTimeout, addEventListener: vi.fn(), removeEventListener: vi.fn() }) }));
vi.mock('../../../react/atoms/threads', async () => ({
    loadThreadAtom: (await import('jotai')).atom(null, (_get, _set, request) => state.load(request)),
}));
vi.mock('../../../react/atoms/auth', async () => ({ userIdAtom: (await import('jotai')).atom('user') }));
vi.mock('../../../react/events/eventManager', () => ({ eventManager: { dispatch: vi.fn() } }));
const stopFollowing = vi.hoisted(() => vi.fn());
vi.mock('../../../react/atoms/unsentMessages', () => ({ stopFollowingMessageBox: stopFollowing }));
import { windowCommands } from '../../../react/runtime/windowCommands';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { currentMessageContentAtom } from '../../../react/atoms/messageComposition';

beforeEach(() => {
    state.store = createStore();
    state.load.mockReset().mockResolvedValue(true);
    vi.clearAllMocks();
    state.confirm.mockReset().mockReturnValue(0);
    (Zotero as any).Prompt = { confirm: state.confirm };
    state.store.set(currentThreadIdAtom, 'current');
    state.store.set(currentMessageContentAtom, 'unsent draft');
});
it('does not replace a draft when its owner cancels', async () => {
    state.confirm.mockReturnValue(1);
    expect(await windowCommands['open-chat']({ threadId: 'requested' })).toEqual({ ok: false, canceled: true });
    expect(state.load).not.toHaveBeenCalled();
    expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
});
it('preserves the draft when loading fails', async () => {
    state.load.mockResolvedValue(false);
    expect(await windowCommands['open-chat']({ threadId: 'requested' })).toEqual({ ok: false, canceled: true });
    expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
});
it('reveals the same chat without replacing its draft or asking to switch', async () => {
    expect(await windowCommands['open-chat']({ threadId: 'current' })).toMatchObject({ ok: true });
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.load).toHaveBeenCalledWith(expect.objectContaining({ preserveDraft: true }));
    expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
});

it('opens a chat whose response is still going, and the destination\'s own response goes on', async () => {
    // The destination shows the chat's session; nothing is stopped on either side.
    const { activeRunAtom } = await import('@beaver/agent-core/run-state/atoms');
    state.store.set(activeRunAtom, { id: 'destination-run', status: 'in_progress' });
    state.store.set(currentMessageContentAtom, '');
    expect(await windowCommands['open-chat']({ threadId: 'requested' })).toMatchObject({ ok: true });
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.alert).not.toHaveBeenCalled();
    expect(state.load).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'requested', preserveDraft: false }));
});
it('does not prompt for whitespace and passes a guard that rejects later edits', async () => {
    state.store.set(currentMessageContentAtom, '  \n ');
    state.load.mockImplementation(async request => {
        expect(request.canCommit()).toBe(true);
        state.store.set(currentMessageContentAtom, 'new edit');
        expect(request.canCommit()).toBe(false);
        return false;
    });
    await windowCommands['open-chat']({ threadId: 'requested' });
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.store.get(currentMessageContentAtom)).toBe('new edit');
});

it('preserves edits made while refreshing the same finished chat', async () => {
    state.load.mockImplementation(async request => {
        state.store.set(currentMessageContentAtom, 'newer same-chat draft');
        expect(request.preserveDraft).toBe(true);
        expect(request.canCommit()).toBe(true);
        return true;
    });
    expect(await windowCommands['open-chat']({ threadId: 'current' })).toMatchObject({ ok: true });
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.store.get(currentMessageContentAtom)).toBe('newer same-chat draft');
});

it('rejects navigation during destination loading', async () => {
    const { threadNavigationSeqAtom } = await import('../../../react/atoms/threadNavigation');
    state.load.mockImplementation(async request => {
        state.store.set(threadNavigationSeqAtom, 1);
        expect(request.canCommit()).toBe(false);
        return false;
    });
    expect(await windowCommands['open-chat']({ threadId: 'requested' })).toMatchObject({ ok: false });
});

describe('a notification click that opens a chat in a main window', () => {
    it('ignores an alert dispatched for a previous account before revealing or prompting', async () => {
        expect(await windowCommands['show-chat']({ threadId: 'requested', generation: -1 })).toEqual({ ok: false, canceled: true });
        expect(state.focus).not.toHaveBeenCalled();
        expect(state.confirm).not.toHaveBeenCalled();
        expect(state.load).not.toHaveBeenCalled();
    });

    it('asks before replacing a draft written for the chat shown, and keeps it when the user cancels', async () => {
        state.confirm.mockReturnValue(1);
        expect(await windowCommands['show-chat']({ threadId: 'requested' })).toEqual({ ok: false, canceled: true });
        expect(state.confirm).toHaveBeenCalledOnce();
        expect(state.confirm.mock.calls[0][0].text).toBe('Discard the draft in the Beaver sidebar and open this chat?');
        expect(state.load).not.toHaveBeenCalled();
        expect(stopFollowing).not.toHaveBeenCalled();
        expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
    });

    it('opens the chat once the user agrees to discard the draft, which is then not kept for its chat either', async () => {
        expect(await windowCommands['show-chat']({ threadId: 'requested' })).toMatchObject({ ok: true });
        expect(state.load).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'requested', preserveDraft: false }));
        expect(stopFollowing).toHaveBeenCalledOnce();
    });

    it('keeps the draft of the same chat, without asking or reloading', async () => {
        expect(await windowCommands['show-chat']({ threadId: 'current' })).toMatchObject({ ok: true });
        expect(state.confirm).not.toHaveBeenCalled();
        expect(state.load).not.toHaveBeenCalled();
        expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
    });

    it('does not count the selection the composer attached by itself as a draft', async () => {
        const { currentMessageItemsAtom, automaticMessageItemKeysAtom } = await import('../../../react/atoms/messageComposition');
        state.store.set(currentMessageContentAtom, '');
        state.store.set(currentMessageItemsAtom, [{ libraryID: 1, key: 'ITEM0001' }] as any);
        state.store.set(automaticMessageItemKeysAtom, new Set(['1-ITEM0001']));
        expect(await windowCommands['show-chat']({ threadId: 'requested' })).toMatchObject({ ok: true });
        expect(state.confirm).not.toHaveBeenCalled();
        expect(state.load).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'requested', preserveDraft: false }));
    });

    it('replaces nothing when the user edits the draft while it asks', async () => {
        state.confirm.mockImplementation(() => {
            state.store.set(currentMessageContentAtom, 'typed on');
            return 0;
        });
        expect(await windowCommands['show-chat']({ threadId: 'requested' })).toEqual({ ok: false, canceled: true });
        expect(state.load).not.toHaveBeenCalled();
        expect(state.store.get(currentMessageContentAtom)).toBe('typed on');
    });

    it('opens a closed sidebar without touching its draft, then asks as for an open one', async () => {
        const { eventManager } = await import('../../../react/events/eventManager');
        const { currentMessageItemsAtom } = await import('../../../react/atoms/messageComposition');
        // Opening the sidebar empties the message box's attachments unless told to keep the draft.
        vi.mocked(eventManager.dispatch).mockImplementation(((name: string, detail: any) => {
            if (name === 'toggleChat' && !detail?.keepDraft) state.store.set(currentMessageItemsAtom, []);
        }) as any);
        state.store.set(currentMessageItemsAtom, [{ libraryID: 1, key: 'ITEM0001' }] as any);
        state.confirm.mockReturnValue(1);
        expect(await windowCommands['show-chat']({ threadId: 'requested' })).toEqual({ ok: false, canceled: true });
        expect(eventManager.dispatch).toHaveBeenCalledWith('toggleChat', expect.objectContaining({ forceOpen: true, keepDraft: true }));
        expect(state.confirm).toHaveBeenCalledOnce();
        expect(state.store.get(currentMessageContentAtom)).toBe('unsent draft');
        expect(state.store.get(currentMessageItemsAtom)).toHaveLength(1);
    });
});
