/**
 * A window's run viewer for registry tests: every method a `vi.fn()`, except
 * the window inputs a session reads (given defaults) and those overridden.
 */
import { vi } from 'vitest';
import type { RunViewer } from '../../src/services/agentRuns/runViewer';

export function fakeViewer(overrides: Partial<RunViewer> = {}): RunViewer {
    const methods: Record<string, unknown> = {
        externalReferences: () => ({ externalRefs: { ext: { library_id: 1, zotero_key: 'KEY' } } as any, externalItemMapping: {} }),
        getUserId: () => 'user-1',
        getModel: () => null,
        hostWindow: () => null,
        sidebarVisible: () => false,
        ...overrides,
    };
    return new Proxy({} as RunViewer, {
        get: (_target, name) => (typeof name === 'symbol' || name === 'then' ? undefined : (methods[name] ??= vi.fn())),
    });
}
