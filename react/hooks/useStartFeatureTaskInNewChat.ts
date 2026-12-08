import { useCallback } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { actionGroupsAtom, actionsAtom } from '../atoms/actions';
import { startFeatureTaskAtom } from '../atoms/featureCredits';
import { isLibraryTabAtom } from '../atoms/ui';
import { completeCreditsFirstRunAtom } from '../atoms/firstRun';
import { newThreadAtom } from '../atoms/threads';
import { getFeatureCreditTask } from '../constants/featureCreditTasks';
import { eventManager } from '../events/eventManager';
import { bindingForAction } from '../utils/actionVisibility';

/**
 * Starts a feature-credit task from outside the chat (a release note): opens
 * this window's chat on a new thread, whose home screen shows the task's setup
 * card, and stages its action there on what the actions tray names, as its
 * home screen button does. Does nothing when the user cancels leaving the
 * current chat.
 */
export function useStartFeatureTaskInNewChat(): (key: string) => Promise<void> {
    const store = useStore();
    const startTask = useSetAtom(startFeatureTaskAtom);
    const newThread = useSetAtom(newThreadAtom);
    const completeCreditsFirstRun = useSetAtom(completeCreditsFirstRunAtom);
    return useCallback(async (key: string) => {
        eventManager.dispatch('toggleChat', { forceOpen: true });
        // In the library the binding alone attaches what the action works on:
        // a selection the new chat attached by itself (with its collection)
        // would change what the task works on. A reader tab keeps its file.
        if ((await newThread({ skipAutoPopulate: store.get(isLibraryTabAtom) })) === undefined) return;
        const actionId = getFeatureCreditTask(key)?.actionId;
        const action = actionId ? store.get(actionsAtom).find((candidate) => candidate.id === actionId) : undefined;
        const binding = action ? bindingForAction(action, store.get(actionGroupsAtom)) : undefined;
        // Starting a task this way also ends a feature-credits first run.
        if (startTask({ key, binding })) void completeCreditsFirstRun(key);
    }, [store, newThread, startTask, completeCreditsFirstRun]);
}
