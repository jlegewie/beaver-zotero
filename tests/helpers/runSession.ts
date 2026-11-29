/**
 * Run-session helpers for unit tests.
 *
 * Sessions are created by a registry (`InstanceAgentRuns`), as in Zotero, and
 * window code reaches the one its window shows through that window's port
 * (`getSessionPort`): see `localRunSession.ts` and `windowRunSession.ts`.
 */
import { vi } from 'vitest';
import type { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import type { RunSession } from '../../src/services/agentRuns/runSession';
import type { RunHost } from '../../src/services/agentRuns/runHost';

/** The session `runs` holds under `sessionId`, or null. */
export function sessionIn(runs: InstanceAgentRuns, sessionId: string): RunSession | null {
    return (runs as unknown as { sessions: Map<string, { session: RunSession }> }).sessions.get(sessionId)?.session ?? null;
}

/**
 * A host whose methods are `vi.fn()`s, except those given. `upgradeToolReturn`
 * returns the part it gets, as a host with nothing to upgrade does.
 */
export function fakeRunHost(overrides: Partial<RunHost> = {}): RunHost {
    const methods: Record<string, unknown> = {
        upgradeToolReturn: vi.fn(async (part: unknown) => part),
        ...overrides,
    };
    return new Proxy({} as RunHost, {
        get: (_target, name: string) => (methods[name] ??= vi.fn()),
    });
}
