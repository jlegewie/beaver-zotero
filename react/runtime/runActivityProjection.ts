import { RUN_ACTIVITY_EVENT, UNSEEN_CHATS_EVENT, type RunActivitySnapshot, type UnseenChats } from '../../src/services/agentRuns/runActivity';
import type { WindowRuntime } from '../../src/runtime/instance';
import { runActivityAtom, runAtCapacityAtom, unseenChatsAtom } from '../atoms/runActivity';
import { store } from '../store';

function applyActivity(snapshot: RunActivitySnapshot | null | undefined): void {
    store.set(runActivityAtom, Array.isArray(snapshot?.entries) ? snapshot!.entries : []);
    store.set(runAtCapacityAtom, snapshot?.atCapacity === true);
}

function applyUnseen(unseen: UnseenChats | null | undefined): void {
    store.set(unseenChatsAtom, unseen && typeof unseen === 'object' ? unseen : {});
}

/**
 * Follow the instance's chats with a run going, and its chats not seen since
 * their response ended, in this window's store: hydrate from the registry,
 * then apply each change it publishes. The registry builds each snapshot
 * anew and never changes it, so the window keeps it as it is. The
 * subscriptions end with the window.
 */
export function attachRunActivityProjection(runtime: WindowRuntime): void {
    const registry = Zotero.Beaver?.agentRuns;
    if (!registry) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, RUN_ACTIVITY_EVENT, applyActivity);
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSEEN_CHATS_EVENT, applyUnseen);
    applyActivity(registry.activitySnapshot());
    applyUnseen(registry.listUnseen());
}
