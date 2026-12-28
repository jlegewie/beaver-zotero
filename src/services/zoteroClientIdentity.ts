/**
 * Zotero implementation of client identity for auth handshakes.
 *
 * Supplies the plugin version, client type/features, the searchable Zotero
 * instance wire, and the extraction schema versions it serves documents in,
 * which `providerConnection.ts` sends as `WSAuthMessage` fields, and registers
 * itself as the default via `setClientIdentityProvider`.
 */

import { CLIENT_FEATURES, ZOTERO_PLUGIN_CLIENT_TYPE, ZOTERO_PLUGIN_FEATURES } from '@beaver/agent-core/protocol/agentProtocol';
import { ClientIdentity, setClientIdentityProvider } from '@beaver/agent-core/transport/clientIdentity';
import { buildZoteroInstanceWire, matchesZoteroInstance, watchZoteroInstance } from './zoteroInstanceWire';
import { extractSchemaVersionsDeclaration } from './documentExtraction/shared/extractionSchemaVersions';
import { canOpenCheckWindow } from './pdfRecovery/checkWindow';

/**
 * The features this Zotero declares. The PDF recovery card and library
 * access need a check window under a plain browser identity (Zotero 9 and
 * later); without one, the backend must not point the model to the card.
 */
function zoteroClientFeatures(): string[] {
    const needWindow = new Set<string>([CLIENT_FEATURES.PDF_RECOVERY, CLIENT_FEATURES.LIBRARY_ACCESS]);
    return canOpenCheckWindow()
        ? [...ZOTERO_PLUGIN_FEATURES]
        : ZOTERO_PLUGIN_FEATURES.filter((feature) => !needWindow.has(feature));
}

function resolveZoteroClientIdentity(): ClientIdentity {
    const account = Zotero.Beaver?.account;
    const generation = account?.getGeneration();
    const revocations = Zotero.Beaver?.libraryRevocations;
    const zoteroInstance = buildZoteroInstanceWire(Zotero.Beaver?.searchableLibraryIds ?? []);
    return {
        frontendVersion: Zotero.Beaver?.pluginVersion || '',
        clientType: ZOTERO_PLUGIN_CLIENT_TYPE,
        clientFeatures: zoteroClientFeatures(),
        zoteroInstance,
        isProviderCurrent: () => !!account && Zotero.Beaver?.account === account &&
            account.getGeneration() === generation && !!Zotero.Beaver.libraryScopeInitialized &&
            Zotero.Beaver.libraryRevocations === revocations && matchesZoteroInstance(zoteroInstance),
        extractSchemaVersions: extractSchemaVersionsDeclaration(),
    };
}

/**
 * Register the Zotero client identity provider as the default. Call once at
 * webpack bundle init (from `react/index.tsx`), alongside
 * `registerZoteroDataProvider()`.
 */
export function registerZoteroClientIdentity(): void {
    setClientIdentityProvider(resolveZoteroClientIdentity, watchZoteroInstance);
}
