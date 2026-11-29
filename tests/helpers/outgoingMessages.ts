/**
 * What a registry follows of the messages windows send (`OutgoingMessages`),
 * for tests that inspect or set up its records directly.
 */
import type { InstanceAgentRuns } from '../../src/services/agentRuns/registry';

export interface MessageRecord {
    token: string;
    phase: 'preparing' | 'installed' | 'card' | 'lookup';
    chat: { session: unknown };
    windowId: string | null;
    draft: { content: string };
    runId: string | null;
    ended: boolean;
    refusal: { title: string; text: string } | null;
    seen: boolean;
    threadId: string | null;
}

/** Every message `runs` follows, by send token. */
export function messageRecords(runs: InstanceAgentRuns): Map<string, MessageRecord> {
    return (runs as unknown as { messages: { records: Map<string, MessageRecord> } }).messages.records;
}

/** The messages on their way: being prepared, or their run installed. */
export function messagesOnTheirWay(runs: InstanceAgentRuns): Map<string, MessageRecord> {
    return new Map([...messageRecords(runs)].filter(([, message]) => message.phase === 'preparing' || message.phase === 'installed'));
}

/** The message of `session` whose run is installed, as `{ token, runId }`, or null. */
export function installedMessage(runs: InstanceAgentRuns, session: unknown): { token: string; runId: string | null } | null {
    const message = [...messageRecords(runs).values()].find((candidate) => candidate.chat.session === session && candidate.phase === 'installed');
    return message ? { token: message.token, runId: message.runId } : null;
}
