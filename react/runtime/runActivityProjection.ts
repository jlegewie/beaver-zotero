import { CAPACITY_NOTICE_ID, HISTORY_UPDATES_EVENT, RUN_ACTIVITY_EVENT, RUN_ENDED_EVENT, SCAN_READS_EVENT, UNSEEN_CHATS_EVENT, type RunActivitySnapshot, type RunEnded, type UnseenChats } from '../../src/services/agentRuns/runActivity';
import type { WindowRuntime } from '../../src/runtime/instance';
import { historyUpdatesAtom, runActivityAtom, runAtCapacityAtom, scanReadsWithoutOcrAtom, unseenChatsAtom } from '../atoms/runActivity';
import { noteActivity, noteEnded, runStatusStackMemoryAtom } from '../atoms/runStatusStack';
import { removePopupMessageAtom } from '../utils/popupMessageUtils';
import { store } from '../store';

function applyActivity(snapshot: RunActivitySnapshot | null | undefined, popup: boolean): void {
    const entries = Array.isArray(snapshot?.entries) ? snapshot!.entries : [];
    if (popup) store.set(runStatusStackMemoryAtom, noteActivity(store.get(runStatusStackMemoryAtom), entries));
    store.set(runActivityAtom, entries);
    const atCapacity = snapshot?.atCapacity === true;
    if (!atCapacity && store.get(runAtCapacityAtom)) store.set(removePopupMessageAtom, CAPACITY_NOTICE_ID);
    store.set(runAtCapacityAtom, atCapacity);
}

function applyUnseen(unseen: UnseenChats | null | undefined): void {
    store.set(unseenChatsAtom, unseen && typeof unseen === 'object' ? unseen : {});
}

function applyEnded(ended: RunEnded | null | undefined): void {
    if (ended) store.set(runStatusStackMemoryAtom, noteEnded(store.get(runStatusStackMemoryAtom), ended));
}

/**
 * Project the registry's run activity and unseen chats into this window's
 * store: hydrate, then apply each published snapshot. Snapshots are
 * immutable, so the window stores them as is. A main window also remembers
 * what its status popup's stack reports (`runStatusStack`). Subscriptions end
 * with the window.
 */
export function attachRunActivityProjection(runtime: WindowRuntime): void {
    const registry = Zotero.Beaver?.agentRuns;
    if (!registry) return;
    const popup = runtime.kind === 'main';
    Zotero.Beaver.runtime.subscribeWindow(runtime, RUN_ACTIVITY_EVENT, (snapshot) => applyActivity(snapshot, popup));
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSEEN_CHATS_EVENT, applyUnseen);
    Zotero.Beaver.runtime.subscribeWindow(runtime, HISTORY_UPDATES_EVENT, updates => store.set(historyUpdatesAtom, updates));
    store.set(historyUpdatesAtom, registry.listHistoryUpdates());
    if (popup) Zotero.Beaver.runtime.subscribeWindow(runtime, RUN_ENDED_EVENT, applyEnded);
    Zotero.Beaver.runtime.subscribeWindow(runtime, SCAN_READS_EVENT, reads => store.set(scanReadsWithoutOcrAtom, reads));
    store.set(scanReadsWithoutOcrAtom, registry.listScanReads());
    applyActivity(registry.activitySnapshot(), popup);
    applyUnseen(registry.listUnseen());
}
