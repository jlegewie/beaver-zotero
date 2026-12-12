import { useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { threadEntitiesAtom } from '../atoms/threadList';
import { showAllThreadInstancesAtom } from '../atoms/ui';
import type { ThreadData } from '../atoms/threads';
import { deriveChatAttention, runActivityAtom, shownSessionIdAtom, unseenChatsAtom, type ChatAttention } from '../atoms/runActivity';
import { currentZoteroInstanceRef } from '../../src/utils/zoteroInstanceIdentity';
import { isThreadInstanceMismatch } from '../../src/services/threads/threadMatches';

/** This Zotero profile, or null when it has no identity yet; stable while its ids are. */
export function useZoteroInstanceRef(): { zoteroUserId: string | null; zoteroLocalId: string | null } | null {
    // Read live: the Zotero account id can appear or disappear when the user
    // logs in or out without the caller remounting.
    const live = currentZoteroInstanceRef();
    const userId = live?.zoteroUserId ?? null;
    const localId = live?.zoteroLocalId ?? null;
    return useMemo(
        () => (userId === null && localId === null ? null : { zoteroUserId: userId, zoteroLocalId: localId }),
        [userId, localId],
    );
}

/**
 * The chats that need the user and the chats responding, in this window: the
 * one derivation behind the active rows the lists have not loaded yet, and
 * the chat-history button's state and counts (new responses included).
 * Scoped to this Zotero profile unless the window shows every profile's
 * chats, as the lists are.
 */
export function useChatAttention(): ChatAttention<ThreadData> {
    const activity = useAtomValue(runActivityAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const showAll = useAtomValue(showAllThreadInstancesAtom);
    const threadId = useAtomValue(currentThreadIdAtom);
    const sessionId = useAtomValue(shownSessionIdAtom);
    const unseen = useAtomValue(unseenChatsAtom);
    const instanceRef = useZoteroInstanceRef();
    const listed = useCallback(
        (thread: ThreadData) => showAll || !isThreadInstanceMismatch(instanceRef, {
            zoteroUserId: thread.zoteroUserId, zoteroLocalId: thread.zoteroLocalId,
        }),
        [showAll, instanceRef],
    );
    return useMemo(
        () => deriveChatAttention({ activity, entities, listed, shown: { threadId, sessionId }, unseen }),
        [activity, entities, listed, threadId, sessionId, unseen],
    );
}
