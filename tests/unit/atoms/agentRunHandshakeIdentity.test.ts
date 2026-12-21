import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatStore } from '../../helpers/localRunSession';

// agentRunAtoms.ts transitively imports the WS transport layer. Mock it wholesale
// (rather than pulling in agentDataProvider's handler graph) since this test only
// cares about the arguments the chat-send path passes into connect().
const FIXTURE_IDENTITY = {
    frontendVersion: '0.99.1-test',
    clientType: 'zotero-plugin',
    clientFeatures: ['note_support', 'view_page_images'],
    zoteroInstance: {
        local_user_key: 'test-local-key',
        index_scope_refs: [{ library_id: 1 }],
    },
    extractSchemaVersions: { pdf: { current: '4', producible: ['4'] } },
};
const { connectMock, resolveClientIdentityMock } = vi.hoisted(() => ({
    connectMock: vi.fn().mockResolvedValue(undefined),
    resolveClientIdentityMock: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentService: { connect: connectMock, close: vi.fn(), cancelHandoff: () => null, isReattaching: () => false },
    AgentConnectionError: class AgentConnectionError extends Error {},
}));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: resolveClientIdentityMock,
}));

vi.mock('../../../src/services/searchIndexState', () => ({
    getSearchIndexState: vi.fn().mockResolvedValue({ version: 1, libraries: [{ library_ref: 'u', total: 100, indexed: 91, unavailable: 0 }] }),
}));

vi.mock('../../../react/atoms/applicationState', () => ({
    getPromptContextProvider: vi.fn(() => async () => ({})),
}));

vi.mock('../../../src/services/systemNotifications', () => ({
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/clients/diagnosticsService', () => ({
    reportConnectionFailure: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: {
        auth: { getSession: vi.fn(), refreshSession: vi.fn() },
    },
}));

vi.mock('../../../src/beaver-extract', () => ({
    prewarmMuPDFWorker: vi.fn(),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { store } from '../../../react/store';
import { isWSChatPendingAtom, sendWSMessageAtom } from '../../../react/atoms/agentRunAtoms';
import { sessionAtom } from '../../../react/atoms/auth';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';

describe('sendWSMessageAtom connect() identity', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        connectMock.mockResolvedValue(undefined);
        resolveClientIdentityMock.mockReturnValue(FIXTURE_IDENTITY);
        store.set(sessionAtom, { user: { id: 'user-1' } } as any);
    });

    it('forwards the identity resolved by the client-identity seam, unchanged', async () => {
        await store.set(sendWSMessageAtom, 'hello');

        expect(resolveClientIdentityMock).toHaveBeenCalledTimes(1);
        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(connectMock.mock.calls[0][0].search_index_state).toEqual({ version: 1, libraries: [{ library_ref: 'u', total: 100, indexed: 91, unavailable: 0 }] });
        const [, , frontendVersion, clientType, clientFeatures, zoteroInstance] = connectMock.mock.calls[0];
        expect(frontendVersion).toBe(FIXTURE_IDENTITY.frontendVersion);
        expect(clientType).toBe(FIXTURE_IDENTITY.clientType);
        expect(clientFeatures).toBe(FIXTURE_IDENTITY.clientFeatures);
        // Same reference as resolveClientIdentity() returned — no defensive
        // copy needed since the seam already builds a fresh object per call.
        expect(zoteroInstance).toBe(FIXTURE_IDENTITY.zoteroInstance);
        // Trails the connect-recovery telemetry argument.
        expect(connectMock.mock.calls[0][7]).toBe(FIXTURE_IDENTITY.extractSchemaVersions);
    });
});

const prefValues: Record<string, unknown> = {};
const originalPrefsGet = (Zotero as any).Prefs.get;
const originalLocale = (Zotero as any).locale;

function sentPrompt(): any {
    return connectMock.mock.calls[connectMock.mock.calls.length - 1][0].user_prompt;
}

describe('preferred language on the chat request', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        connectMock.mockResolvedValue(undefined);
        resolveClientIdentityMock.mockReturnValue(FIXTURE_IDENTITY);
        for (const key of Object.keys(prefValues)) delete prefValues[key];
        (Zotero as any).Prefs.get = vi.fn((key: string) => prefValues[key.replace(/^extensions\.zotero\.beaver\./, '')]);
        (Zotero as any).locale = undefined;
        store.set(sessionAtom, { user: { id: 'user-1' } } as any);
        chatStore().set(isWSChatPendingAtom, false);
        chatStore().set(activeRunAtom, null);
    });

    afterEach(() => {
        (Zotero as any).Prefs.get = originalPrefsGet;
        (Zotero as any).locale = originalLocale;
    });

    const actions = [{ command: 'summarize', action_id: 'builtin-summarize', prompt: 'Summarize.' }];

    it.each([false, true])('sends the structured action text flag (%s)', async (hasUserText) => {
        await store.set(sendWSMessageAtom, '/summarize /summarize', { actions, hasUserText });
        expect(sentPrompt()).toMatchObject({ actions, has_user_text: hasUserText });
    });

    it('leaves the flag absent when only serialized action text is available', async () => {
        await store.set(sendWSMessageAtom, '/summarize', { actions });
        expect(sentPrompt()).not.toHaveProperty('has_user_text');
    });

    it('sends the chosen language', async () => {
        prefValues.preferredLanguage = 'fr';
        (Zotero as any).locale = 'de';
        await store.set(sendWSMessageAtom, '/summarize');
        expect(sentPrompt().action_language).toBe('fr');
    });

    it('sends the Zotero locale when the setting is "Same as Zotero"', async () => {
        prefValues.preferredLanguage = '';
        (Zotero as any).locale = 'zh-CN';
        await store.set(sendWSMessageAtom, '/summarize');
        expect(sentPrompt().action_language).toBe('zh-CN');
    });

    it('omits the field when no language resolves', async () => {
        await store.set(sendWSMessageAtom, '/summarize');
        expect(sentPrompt()).not.toHaveProperty('action_language');
    });

    it('keeps it off the run shown in the chat', async () => {
        (Zotero as any).locale = 'de';
        await store.set(sendWSMessageAtom, 'hello');
        expect(chatStore().get(activeRunAtom)!.user_prompt).not.toHaveProperty('action_language');
    });

    it('passes the reader_explain origin through to the request', async () => {
        await store.set(sendWSMessageAtom, 'Explain', { origin: { kind: 'reader_explain' } });
        expect(sentPrompt().origin).toEqual({ kind: 'reader_explain' });
        expect(sentPrompt()).not.toHaveProperty('has_user_text');
    });
});
