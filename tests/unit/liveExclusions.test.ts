import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { available, hooks } = vi.hoisted(() => ({
    available: vi.fn(),
    hooks: { before: vi.fn(), after: vi.fn() },
}));
vi.mock('../helpers/zoteroAvailability', () => ({ isZoteroAvailable: available }));
vi.mock('../helpers/fixtures', () => ({
    getBaseUrl: () => 'http://127.0.0.1:1',
    ZOTERO_PORT_IS_EXPLICIT: false,
}));
vi.mock('vitest', async (original) => ({
    ...await original<typeof import('vitest')>(),
    beforeAll: hooks.before, afterAll: hooks.after,
}));

import { setup, teardown } from '../helpers/liveGlobalSetup';
import '../helpers/liveSetupFile';

describe('live and integration fixture boundaries', () => {
    const saved = [{ type: 'group', group_id: 123 }];
    let restrictions: number[];
    let actions: string[];
    let resetFails: boolean;
    afterEach(() => { vi.unstubAllGlobals(); });
    beforeEach(() => {
        available.mockResolvedValue(true);
        restrictions = [];
        actions = [];
        resetFails = false;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url.endsWith('/window-runtime')) return Response.json({ windows: [] });
            const { action } = JSON.parse(String(init.body));
            actions.push(action);
            if (action === 'reset') {
                if (resetFails) return Response.json({ ok: false });
                restrictions = [];
            }
            return Response.json({ ok: true, has_profile: true, excluded_libraries: saved,
                test_excluded_library_ids: restrictions });
        });
    });
    const beforeFile = () => hooks.before.mock.calls[0][0]();
    const afterFile = () => hooks.after.mock.calls[0][0]();

    it('only reads when there is no fixture override', async () => {
        await setup();
        await beforeFile();
        await afterFile();
        await teardown();
        expect(actions).toEqual(['get', 'get', 'get', 'get']);
    });

    it('clears only stale restrictions after an interrupted file or run', async () => {
        restrictions = [1];
        await setup();
        expect(restrictions).toEqual([]);
        restrictions = [1];
        await beforeFile();
        expect(restrictions).toEqual([]);
        restrictions = [1];
        resetFails = true;
        await expect(afterFile()).rejects.toThrow('reset');
        await expect(teardown()).rejects.toThrow('reset');
        await expect(setup()).rejects.toThrow('reset');
        resetFails = false;
        await setup();
        await beforeFile();
        expect(restrictions).toEqual([]);
        expect(actions).not.toContain('set');
    });

    it('refuses to run against an older override protocol', async () => {
        vi.stubGlobal('fetch', async () => Response.json({ ok: true, has_profile: true, excluded_libraries: saved }));
        await expect(setup()).rejects.toThrow('development build');
        await expect(beforeFile()).rejects.toThrow('development build');
    });

    it('leaves an unavailable unnamed instance alone', async () => {
        available.mockResolvedValue(false);
        await setup();
        await beforeFile();
        await afterFile();
        await teardown();
        expect(actions).toEqual([]);
    });
});
