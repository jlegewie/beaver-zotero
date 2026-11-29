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
 * Project the registry's run activity and unseen chats into this window's
 * store: hydrate, then apply each published snapshot. Snapshots are
 * immutable, so the window stores them as is. Subscriptions end with the
 * window.
 */
export function attachRunActivityProjection(runtime: WindowRuntime): void {
    const registry = Zotero.Beaver?.agentRuns;
    if (!registry) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, RUN_ACTIVITY_EVENT, applyActivity);
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSEEN_CHATS_EVENT, applyUnseen);
    applyActivity(registry.activitySnapshot());
    applyUnseen(registry.listUnseen());
}
