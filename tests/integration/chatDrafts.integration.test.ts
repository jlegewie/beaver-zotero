import { beforeEach, describe, expect, it } from 'vitest';
import { post } from '../helpers/zoteroHttpClient';

// Opt in with an empty disposable profile and two existing chats. No message is sent.
const [a, b] = (process.env.BEAVER_DRAFT_TEST_THREADS ?? '').split(',');
const endpoint = '/beaver/test/window-runtime';
type Saved = { id: string; threadId: string | null };
type State = { editing: boolean; saved: Saved[]; error: string | null };

function renderer(windowId: string) {
    const call = <T>(command: string, fields = {}) => post<T>(endpoint, { windowId, command, ...fields });
    return {
        state: () => call<State>('draft-state'),
        box: () => call<{ threadId: string | null; draft: string }>('thread-state'),
        type: (draft: string) => call('draft', { draft }),
        switchTo: (threadId?: string) => call<boolean>('thread-switch', { threadId }),
        resume: (id: string) => call<boolean>('draft-resume', { draft: id }),
    };
}

describe.runIf(!!process.env.BEAVER_DRAFT_TEST_THREADS)('local draft navigation in Zotero', () => {
    let main: ReturnType<typeof renderer>;
    let windows: ReturnType<typeof renderer>[];

    beforeEach(async () => {
        expect(process.env.ZOTERO_HTTP_PORT).toBeTruthy();
        expect(a && b && a !== b).toBe(true);
        const { windows: targets } = await post<{ windows: { id: string; kind: string }[] }>(endpoint, { command: 'list' });
        windows = targets.filter(w => w.kind === 'main' || w.kind === 'standalone').map(w => renderer(w.id));
        [main] = windows;
        for (const win of windows) {
            expect(await win.state()).toEqual({ editing: false, saved: [], error: null });
        }
    });

    it('preserves the source on failure, then parks and restores its reply exactly once', async () => {
        expect(await main.switchTo(a)).toBe(true);
        const draft = 'Compare these findings\nwith the second study.';
        await main.type(draft);
        expect(await main.switchTo(crypto.randomUUID())).toBe(false);
        expect(await main.box()).toMatchObject({ threadId: a, draft });
        expect((await main.state()).saved).toEqual([]);
        expect(await main.switchTo(b)).toBe(true);
        expect(await main.box()).toMatchObject({ threadId: b, draft: '' });
        expect(await main.state()).toMatchObject({ saved: [{ threadId: a }], error: null });
        expect(await main.switchTo(a)).toBe(true);
        expect(await main.box()).toMatchObject({ threadId: a, draft });
        await main.type('');
        expect(await main.switchTo(b)).toBe(true);
        expect(await main.switchTo(a)).toBe(true);
        expect((await main.box()).draft).toBe('');
        expect(await main.state()).toEqual({ editing: false, saved: [], error: null });
    });

    it('resumes a first message while keeping the reply it replaced with its chat', async () => {
        expect(await main.switchTo()).toBe(true);
        await main.type('First question');
        expect(await main.switchTo(a)).toBe(true);
        const { saved } = await main.state();
        expect(saved).toMatchObject([{ threadId: null }]);
        await main.type('Follow-up');
        expect(await main.resume(saved[0].id)).toBe(true);
        expect(await main.resume(saved[0].id)).toBe(false);
        expect(await main.box()).toMatchObject({ threadId: null, draft: 'First question' });
        await main.type('');
        expect(await main.switchTo(a)).toBe(true);
        expect((await main.box()).draft).toBe('Follow-up');
        await main.type('');
        expect(await main.state()).toEqual({ editing: false, saved: [], error: null });
    });

    it.runIf(process.env.BEAVER_MULTI_WINDOW_TEST === '1')('pauses saving while two windows share a chat and resumes when alone', async () => {
        expect(windows.length).toBeGreaterThanOrEqual(2);
        const [first, second] = windows;
        for (const win of [first, second]) expect(await win.switchTo(a)).toBe(true);
        await first.type('Reply in a shared chat');
        // Headless switches may never confirm a discard on the user's behalf.
        expect(await first.switchTo(b)).toBe(false);
        expect(await first.box()).toMatchObject({ threadId: a, draft: 'Reply in a shared chat' });
        expect((await first.state()).saved).toEqual([]);
        expect(await second.switchTo(b)).toBe(true);
        expect(await first.switchTo(b)).toBe(true);
        expect((await first.state()).saved).toMatchObject([{ threadId: a }]);
        expect(await second.switchTo(a)).toBe(true);
        expect((await second.box()).draft).toBe('Reply in a shared chat');
        await second.type('');
        expect((await first.state()).saved).toEqual([]);
    });
});
