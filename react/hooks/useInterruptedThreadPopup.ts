import { preferencesRevisionAtom } from '../atoms/preferences';
/**
 * Offers to reopen chats whose response Zotero quitting, or Beaver shutting
 * down, cut off.
 *
 * The shutdown path records the thread in a preference
 * (`src/utils/interruptedThreadPrefs.ts`); this hook consumes each pending record once
 * and shows a floating popup whose button reopens the thread.
 */

import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { isAuthenticatedAtom, userIdAtom } from '../atoms/auth';
import { currentThreadIdAtom } from '../atoms/threads';
import { visibleFloatingPopupMessagesAtom } from '../atoms/ui';
import { addFloatingPopupMessageAtom, removeFloatingPopupMessageAtom } from '../atoms/floatingPopup';
import { eventManager } from '../events/eventManager';
import { ArrowRightIcon } from '../components/icons/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import {
    takeInterruptedThread,
} from '../../src/utils/interruptedThreadPrefs';

/** Shared with `useOnboardingPopups`, which stands down while this popup is up. */
export const INTERRUPTED_THREAD_POPUP_ID = 'interrupted-thread-resume';

export function useInterruptedThreadPopup() {
    const isAuthenticated = useAtomValue(isAuthenticatedAtom);
    const userId = useAtomValue(userIdAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const floatingPopupMessages = useAtomValue(visibleFloatingPopupMessagesAtom);
    const addFloatingPopupMessage = useSetAtom(addFloatingPopupMessageAtom);
    const removeFloatingPopupMessage = useSetAtom(removeFloatingPopupMessageAtom);
    const jotaiStore = useStore();
    const revision = useAtomValue(preferencesRevisionAtom);
    /** The account whose chat the popup offers, while it is up. */
    const shownFor = useRef<string | null>(null);

    // The popup offers a chat of the account it was shown under: signing out,
    // or another account signing in, closes it.
    useEffect(() => {
        if (shownFor.current === null || shownFor.current === userId) return;
        shownFor.current = null;
        removeFloatingPopupMessage(INTERRUPTED_THREAD_POPUP_ID);
    }, [userId, removeFloatingPopupMessage]);

    useEffect(() => {
        if (jotaiStore.get(visibleFloatingPopupMessagesAtom).some(msg => msg.id === INTERRUPTED_THREAD_POPUP_ID)) return;

        // Reopening a thread needs an account; auth is restored asynchronously
        // at start, so wait for it rather than dropping the record.
        if (!isAuthenticated || !userId) return;

        // The records are written as the instance shuts down, while its
        // windows are still open: a window that is about to close shows
        // nothing, so it must not take a record either. The next start offers
        // them.
        if (Zotero.Beaver?.agentRuns?.isShutDown()) return;

        // Don't compete with the version-update popup, which is a multi-step
        // tour shown at exactly the same moment after an upgrade. The record
        // survives, so this runs again once that popup is dismissed.
        //
        // Read the list from the store rather than from the subscribed value:
        // the upgrade hook adds its popup from an effect in the same commit,
        // which the render-time snapshot would not show yet. Consuming the
        // record is irreversible, so this guard must see the newest list.
        if (jotaiStore.get(visibleFloatingPopupMessagesAtom).some((msg) => msg.type === 'version_update')) {
            logger('useInterruptedThreadPopup: Deferring (version update popup is showing)');
            return;
        }

        // Read as late as possible: clearing the record and adding the popup
        // happen together, so a second window cannot show it twice.
        const interrupted = takeInterruptedThread(userId);
        if (!interrupted) return;


        // Nothing to go back to when that thread is already open.
        if (interrupted.threadId === currentThreadId) return;

        logger(`useInterruptedThreadPopup: Offering to reopen thread ${interrupted.threadId}`);
        shownFor.current = userId;

        addFloatingPopupMessage({
            id: INTERRUPTED_THREAD_POPUP_ID,
            type: 'info',
            title: 'Beaver chat was interrupted',
            text: interrupted.threadName
                ? `Beaver closed before finishing its response in “${interrupted.threadName}”.`
                : 'Beaver closed before finishing its response in your last chat.',
            expire: false,
            button: {
                text: 'Open chat',
                rightIcon: ArrowRightIcon,
                variant: 'solid',
                onClick: () => {
                    // The protocol handler opens Beaver, loads the thread, and
                    // waits for the session if auth has lapsed since.
                    eventManager.dispatch('loadThread', { threadId: interrupted.threadId });
                },
            },
        });
        // `floatingPopupMessages` is a dependency, not a read: it re-runs this
        // effect when the version-update popup is dismissed.
    }, [isAuthenticated, userId, currentThreadId, floatingPopupMessages, addFloatingPopupMessage, jotaiStore, revision]);
}
