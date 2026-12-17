import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetInstanceIndexScopeRefs, mockGetZoteroUserIdentifier } = vi.hoisted(() => ({
    mockGetInstanceIndexScopeRefs: vi.fn(),
    mockGetZoteroUserIdentifier: vi.fn(),
}));

vi.mock('../../../src/utils/zoteroInstanceIdentity', () => ({
    getInstanceIndexScopeRefs: mockGetInstanceIndexScopeRefs,
    getZoteroUserIdentifier: mockGetZoteroUserIdentifier,
}));

import { buildZoteroInstanceWire, observeZoteroSyncIdentity, watchZoteroInstance } from '../../../src/services/zoteroInstanceWire';

function observe(runner: { enabled: boolean } | undefined) {
    const Notifier = { registerObserver: vi.fn().mockReturnValue('key'), unregisterObserver: vi.fn() };
    const Prefs = { registerObserver: vi.fn().mockReturnValue('pref'), unregisterObserver: vi.fn(), get: () => false };
    const account: { zoteroSyncIdentity?: ReturnType<typeof observeZoteroSyncIdentity> } = {};
    const getLastSyncTime = vi.fn<() => Date | false>(() => false);
    vi.stubGlobal('Zotero', {
        Sync: { Runner: runner, Data: { Local: { getLastSyncTime } } }, Beaver: { account }, Notifier, Prefs,
    });
    const identity = account.zoteroSyncIdentity = observeZoteroSyncIdentity();
    return {
        Notifier, Prefs, identity, getLastSyncTime,
        notify: Notifier.registerObserver.mock.calls[0][0].notify,
        usernameChanged: Prefs.registerObserver.mock.calls[0][1],
    };
}

describe('buildZoteroInstanceWire', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    beforeEach(() => {
        vi.stubGlobal('Zotero', { Sync: { Runner: { enabled: false } } });
        vi.clearAllMocks();
        mockGetZoteroUserIdentifier.mockReturnValue({
            localUserKey: 'local-user-key',
        });
        mockGetInstanceIndexScopeRefs.mockReturnValue(['l123', 'g456']);
    });

    it('includes the searchable library scope', () => {
        expect(buildZoteroInstanceWire([1, 2])).toEqual({
            local_user_key: 'local-user-key',
            sync_enabled: false,
            index_scope_refs: ['l123', 'g456'],
        });
        expect(mockGetInstanceIndexScopeRefs).toHaveBeenCalledWith([1, 2]);
    });

    it('preserves an explicitly empty searchable library scope', () => {
        mockGetInstanceIndexScopeRefs.mockReturnValue([]);

        expect(buildZoteroInstanceWire([])).toEqual({
            local_user_key: 'local-user-key',
            sync_enabled: false,
            index_scope_refs: [],
        });
    });

    it('keeps the URI user ID without claiming a signed-in account when sync is off or unknown', () => {
        mockGetZoteroUserIdentifier.mockReturnValue({
            localUserKey: 'install', userID: '42', accountName: 'stored',
        });
        for (const runner of [{ enabled: false }, undefined, { get enabled(): boolean { throw new Error(); } }]) {
            const { identity } = observe(runner);
            expect(buildZoteroInstanceWire([1])).toStrictEqual({
                local_user_key: 'install', sync_enabled: false, user_id: '42', index_scope_refs: ['l123', 'g456'],
            });
            identity.dispose();
        }
    });

    it('confirms first login only after user validation and skips equivalent or disposed watches', async () => {
        const runner = { enabled: false };
        const { identity, Notifier, Prefs, notify, usernameChanged } = observe(runner);
        const changed = vi.fn();
        const stop = watchZoteroInstance(buildZoteroInstanceWire([]), changed);
        await Promise.resolve();
        runner.enabled = true;
        notify('modify', 'api-key', []);
        expect(buildZoteroInstanceWire([]).sync_enabled).toBe(false);
        expect(changed).not.toHaveBeenCalled();

        mockGetZoteroUserIdentifier.mockReturnValue({ localUserKey: 'local-user-key', userID: '42' });
        usernameChanged('account');
        expect(changed).toHaveBeenCalledTimes(1);
        stop();
        const signedIn = buildZoteroInstanceWire([]);
        expect(signedIn).toMatchObject({ sync_enabled: true, user_id: '42' });
        watchZoteroInstance(signedIn, changed);
        await Promise.resolve();
        usernameChanged('account');
        notify('start', 'sync', []);
        notify('finish', 'sync', [1]);
        expect(changed).toHaveBeenCalledTimes(1);

        runner.enabled = false;
        notify('delete', 'api-key', []);
        expect(changed).toHaveBeenCalledTimes(2);
        identity.dispose();
        expect(Notifier.unregisterObserver).toHaveBeenCalledWith('key');
        expect(Prefs.unregisterObserver).toHaveBeenCalledWith('pref');
        notify('delete', 'api-key', []);
        expect(changed).toHaveBeenCalledTimes(2);
    });

    it('recovers a missed username change only from a sync that checked the new login', async () => {
        const runner = { enabled: false };
        const { identity, notify, getLastSyncTime } = observe(runner);
        const before = buildZoteroInstanceWire([]);
        notify('start', 'sync', []);
        runner.enabled = true;
        notify('modify', 'api-key', []);
        mockGetZoteroUserIdentifier.mockReturnValue({ localUserKey: 'local-user-key', userID: '42' });
        getLastSyncTime.mockReturnValue(new Date(1000));
        notify('finish', 'sync', []);
        notify('start', 'sync', []);
        notify('finish', 'sync', [1]);
        expect(buildZoteroInstanceWire([]).sync_enabled).toBe(false);
        notify('start', 'sync', []);
        getLastSyncTime.mockReturnValue(new Date(2000));
        notify('finish', 'sync', []);
        expect(buildZoteroInstanceWire([])).toMatchObject({ sync_enabled: true, user_id: '42' });

        const changed = vi.fn();
        watchZoteroInstance(before, changed);
        watchZoteroInstance(before, changed)();
        await Promise.resolve();
        expect(changed).toHaveBeenCalledTimes(1);
        identity.dispose();
    });

    it('includes the signed-in account even with automatic syncing disabled', () => {
        mockGetZoteroUserIdentifier.mockReturnValue({
            localUserKey: 'local-user-key',
            userID: '42',
            accountName: 'Ada Lovelace',
            deviceName: 'Research Mac',
        });

        const { identity } = observe({ enabled: true });
        expect(buildZoteroInstanceWire([1])).toEqual({
            local_user_key: 'local-user-key',
            sync_enabled: true,
            user_id: '42',
            account_name: 'Ada Lovelace',
            device_name: 'Research Mac',
            index_scope_refs: ['l123', 'g456'],
        });
        identity.dispose();
    });
});
