/**
 * A button that answers every pending approval answers them in the chat on
 * screen when the user clicked, also when the window shows another chat by
 * the time the note preview is torn down and the answer goes out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    shown: null as any,
    teardown: null as null | (() => void),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/agentRuns/runSession', () => ({ getSessionPort: () => state.shown }));
vi.mock('../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: () => new Promise<void>((resolve) => { state.teardown = resolve; }),
}));

import { answerApprovalsAtClick, setPermissionModeAtClick } from '../../../react/agents/approvalVerdict';

/** A chat's session as a window reaches it: its verdict claim and its pending cards. */
function chat(name: string, pending: string[]) {
    let claimed = false;
    const cards = new Set(pending);
    const calls: Array<[string, unknown]> = [];
    const port = {
        sessionId: name,
        set: vi.fn((action: string, args?: any) => {
            calls.push([action, args]);
            if (action === 'beginApprovalVerdict') return claimed ? false : (claimed = true);
            if (action === 'releaseApprovalVerdict') return void (claimed = false);
            if (action === 'answerPendingApprovals') {
                const answered = args.actionIds.filter((id: string) => cards.delete(id));
                return answered.length;
            }
            if (action === 'setRunPermissionMode') return args.fullAccess ? cards.size : 0;
        }),
    };
    return { port, calls, cards, claimed: () => claimed };
}

const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('answering every pending approval', () => {
    beforeEach(() => {
        state.teardown = null;
    });

    it('answers the chat clicked in once, though the window switched chats during the preview teardown, and leaves the other chat alone', async () => {
        const a = chat('A', ['a1', 'a2']);
        const b = chat('B', ['b1']);
        state.shown = a.port;
        const answered = vi.fn();
        expect(answerApprovalsAtClick({ actionIds: ['a1', 'a2'], approved: true, userInstructions: 'go' }, answered)).toBe(true);
        // The user switches to chat B while the preview is torn down.
        state.shown = b.port;
        state.teardown!();
        await settle();
        expect(a.calls.filter(([action]) => action === 'answerPendingApprovals')).toEqual([
            ['answerPendingApprovals', { actionIds: ['a1', 'a2'], approved: true, userInstructions: 'go' }],
        ]);
        expect(answered).toHaveBeenCalledExactlyOnceWith(2);
        expect(b.port.set).not.toHaveBeenCalled();
        expect(b.cards.size).toBe(1);
        // Chat A's verdict is released: its buttons work again.
        expect(a.claimed()).toBe(false);
    });

    it('lets chat A\'s buttons answer again after a switch and back', async () => {
        const a = chat('A', ['a1', 'a2']);
        const b = chat('B', ['b1']);
        state.shown = a.port;
        answerApprovalsAtClick({ actionIds: ['a1'], approved: false });
        state.shown = b.port;
        state.teardown!();
        await settle();
        state.shown = a.port;
        expect(answerApprovalsAtClick({ actionIds: ['a2'], approved: true })).toBe(true);
        state.teardown!();
        await settle();
        expect(a.cards.size).toBe(0);
    });

    it('lets only the first of two quick clicks decide', async () => {
        const a = chat('A', ['a1']);
        state.shown = a.port;
        expect(answerApprovalsAtClick({ actionIds: ['a1'], approved: true })).toBe(true);
        expect(answerApprovalsAtClick({ actionIds: ['a1'], approved: false })).toBe(false);
        state.teardown!();
        await settle();
        expect(a.calls.filter(([action]) => action === 'answerPendingApprovals')).toHaveLength(1);
    });

    it('reports nothing answered when the cards were answered meanwhile, so the typed instructions stay', async () => {
        const a = chat('A', ['a1']);
        state.shown = a.port;
        const answered = vi.fn();
        answerApprovalsAtClick({ actionIds: ['a1'], approved: true, userInstructions: 'go' }, answered);
        a.cards.clear();
        state.teardown!();
        await settle();
        expect(answered).toHaveBeenCalledExactlyOnceWith(0);
        expect(a.claimed()).toBe(false);
    });

    it('grants full access in the chat clicked in, not in the one shown after the teardown', async () => {
        const a = chat('A', ['a1']);
        const b = chat('B', ['b1']);
        state.shown = a.port;
        const granted = setPermissionModeAtClick('run-a', true);
        state.shown = b.port;
        state.teardown!();
        expect(await granted).toBe(1);
        expect(a.port.set).toHaveBeenCalledExactlyOnceWith('setRunPermissionMode', { runId: 'run-a', fullAccess: true });
        expect(b.port.set).not.toHaveBeenCalled();
    });

    it('answers another chat\'s cards at once, leaving the note preview of the chat on screen alone', async () => {
        const shown = chat('A', ['a1']);
        const other = chat('B', ['b1', 'b2']);
        state.shown = shown.port;
        const answered = vi.fn();
        expect(answerApprovalsAtClick({ actionIds: ['b1', 'b2'], approved: false }, answered, other.port as any)).toBe(true);
        await settle();
        // The window previews only the chat it shows: nothing was torn down.
        expect(state.teardown).toBeNull();
        expect(answered).toHaveBeenCalledExactlyOnceWith(2);
        expect(other.claimed()).toBe(false);
        expect(shown.port.set).not.toHaveBeenCalled();

        expect(await setPermissionModeAtClick('run-b', true, other.port as any)).toBe(0);
        expect(state.teardown).toBeNull();
        expect(other.port.set).toHaveBeenLastCalledWith('setRunPermissionMode', { runId: 'run-b', fullAccess: true });
    });
});
