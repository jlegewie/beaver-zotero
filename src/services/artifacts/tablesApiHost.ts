import { checkShadowRestore, registerTableShadowRestore } from './tableStore';
/**
 * Publishes the esbuild bundle's stored-table surfaces on the shared global.
 *
 * The counterpart to `tablesApi.ts`: that module is the seam both bundles may
 * hold (types and an accessor, no value imports), this one is the half only the
 * esbuild bundle may load, because it imports the modules that own the state —
 * the open tabs.
 *
 * Nothing here adds behaviour. It is a binding: every method forwards to the
 * module that already owns the surface, so there is exactly one registry per
 * surface and the dev endpoints observe the same one the product path writes.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { isTableShown, openTable } from '../../ui/openTable';
import { listTableTabs } from '../../ui/tableTab';
import { inspectTableShadow } from './recoveryShadow';
import { TableLibrary } from './tableLibrary';
import {
    TABLE_SHADOW_RESTORE_UNAVAILABLE,
    clearTableWriteLocks,
    tableLocalCommands,
    getTableLocalCommands,
    getTableShadowRestore,
    setTableShadowRestore,
    setTablesApi,
    tableWriteLocks,
    type TablesApi,
} from './tablesApi';

/** The table list, with its Notifier observer; one per registration. */
let tableLibrary: TableLibrary | null = null;

/**
 * Registers the namespace. Safe to call twice — a plugin reload replaces the
 * binding rather than accumulating one.
 */
export function registerTablesApi(): void {
    registerTableShadowRestore();
    tableLibrary?.dispose();
    tableLibrary = new TableLibrary();
    tableLibrary.start();
    const api: TablesApi = {
        openTable,
        isShown: isTableShown,
        local: { commands: getTableLocalCommands },
        tabs: {
            list: () => listTableTabs(),
        },
        library: tableLibrary,
        shadow: {
            // Reading the shadow is esbuild-safe, so it is answered here.
            inspect: (ref, observed) => inspectTableShadow(ref, observed ?? null),
            check: (ref) => checkShadowRestore(ref),
            // The plugin-owned store coordinates restoration with every writer.
            restore: async (ref) => {
                const restore = getTableShadowRestore();
                if (!restore) {
                    return {
                        ok: false,
                        code: 'store_unavailable',
                        error: TABLE_SHADOW_RESTORE_UNAVAILABLE,
                    };
                }
                return restore(ref);
            },
        },
    };
    setTablesApi(api);
    // Seed the registry in the plugin realm (`onShutdown` tears it down), not
    // in whichever window bundle first takes a lock.
    tableWriteLocks();
    tableLocalCommands();
    logger('tablesApiHost: registered Zotero.__beaverTables', 3);
}

/**
 * Withdraws it, so a torn-down bundle's closures are not reachable from the
 * global and a caller sees "not up" instead of calling into a dead realm.
 *
 * Plugin teardown only. The esbuild half is registered once, at startup, so a
 * window closing while the app keeps running must *not* come through here.
 */
export function unregisterTablesApi(): void {
    setTablesApi(null);
    tableLibrary?.dispose();
    tableLibrary = null;
    Zotero.__beaverTableLocalCommands?.clear();
    Zotero.__beaverTableLocalCommands = undefined;
    unregisterTableShadowRestore();
    // Dropped with the realm that created it. Teardown means no write is in
    // flight to lose its turn.
    clearTableWriteLocks();
}

/** Withdraw the plugin-owned shadow restore binding at plugin shutdown. */
export function unregisterTableShadowRestore(): void {
    setTableShadowRestore(null);
}
