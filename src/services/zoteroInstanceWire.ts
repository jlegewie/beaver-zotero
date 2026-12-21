import type { ZoteroInstanceWire } from '@beaver/agent-core/protocol/agentProtocol';
import { getInstanceIndexScopeRefs, getZoteroUserIdentifier } from '../utils/zoteroInstanceIdentity';

// Zotero retains the last user ID after logout. Runner.enabled checks for
// sync credentials independently of the automatic-sync preference.
function syncEnabled(): boolean {
    try {
        return Zotero.Sync?.Runner?.enabled === true;
    } catch {
        return false;
    }
}

// Zotero's in-memory marker advances after a library's data sync succeeds.
// A finish notification alone can also mean the account check was cancelled.
function lastSyncTime(): number | undefined {
    try {
        const last = Zotero.Sync.Data.Local.getLastSyncTime();
        return last === false ? 0 : last.getTime();
    } catch {
        return undefined;
    }
}

/**
 * The host sets credentials before checking which account they belong to.
 * Keep confirmation across connections in the plugin instance, so a new
 * socket opened during account confirmation cannot trust a retained ID.
 */
export function observeZoteroSyncIdentity() {
    const listeners = new Set<() => void>();
    const linkedUser = () => syncEnabled() ? getZoteroUserIdentifier().userID : undefined;
    let confirmedUserID = linkedUser();
    let syncBaseline: number | undefined;

    const update = (confirmed: boolean) => {
        confirmedUserID = confirmed ? linkedUser() : undefined;
        for (const check of listeners) check();
    };
    const observer = Zotero.Notifier.registerObserver({
        notify(event: string, type) {
            if (type === 'api-key') {
                syncBaseline = undefined;
                update(false);
            } else if (event === 'start') {
                syncBaseline = lastSyncTime();
            } else if (event === 'finish') {
                if (syncBaseline !== undefined && (lastSyncTime() ?? 0) > syncBaseline) update(true);
                syncBaseline = undefined;
            }
        },
    }, ['api-key', 'sync'], 'beaver');
    // Login writes this preference after checking the user. If the value
    // didn't change, a subsequent sync can still confirm the account.
    const pref = Zotero.Prefs.registerObserver('sync.server.username', (name: unknown) => {
        update(typeof name === 'string' && name.length > 0);
    });

    return {
        confirmed(userID?: string) {
            return !!userID && userID === confirmedUserID && syncEnabled();
        },
        subscribe(check: () => void) {
            listeners.add(check);
            // Cover a change while the socket was fetching its auth token.
            void Promise.resolve().then(() => { if (listeners.has(check)) check(); });
            return () => { listeners.delete(check); };
        },
        dispose() {
            listeners.clear();
            Zotero.Notifier.unregisterObserver(observer);
            Zotero.Prefs.unregisterObserver(pref);
        },
    };
}

/** A retained numeric ID and confirmed sync are independent parts of the handshake. */
export function matchesZoteroInstance(instance: ZoteroInstanceWire): boolean {
    try {
        const { localUserKey, userID } = getZoteroUserIdentifier();
        const confirmed = Zotero.Beaver?.account?.zoteroSyncIdentity?.confirmed(userID) ?? false;
        return localUserKey === instance.local_user_key && userID === instance.user_id &&
            confirmed === instance.sync_enabled;
    } catch {
        return false;
    }
}

/** Watch only while a socket uses this handshake. */
export function watchZoteroInstance(instance: ZoteroInstanceWire, changed: () => void): () => void {
    const identity = Zotero.Beaver?.account?.zoteroSyncIdentity;
    if (!identity) return () => {};
    return identity.subscribe(() => {
        if (!matchesZoteroInstance(instance)) changed();
    });
}

/**
 * Build the snake_case Zotero instance identity sent in auth handshakes.
 * `index_scope_refs` is always present; an empty array means no libraries are searchable.
 */
export function buildZoteroInstanceWire(searchableLibraryIds: number[]): ZoteroInstanceWire {
    const zid = getZoteroUserIdentifier();
    const enabled = Zotero.Beaver?.account?.zoteroSyncIdentity?.confirmed(zid.userID) ?? false;
    const index_scope_refs = getInstanceIndexScopeRefs(searchableLibraryIds);
    return {
        local_user_key: zid.localUserKey,
        sync_enabled: enabled,
        ...(zid.userID ? { user_id: zid.userID } : {}),
        ...(enabled && zid.accountName ? { account_name: zid.accountName } : {}),
        ...(zid.deviceName ? { device_name: zid.deviceName } : {}),
        index_scope_refs,
    };
}
