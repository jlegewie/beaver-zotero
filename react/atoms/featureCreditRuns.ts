/**
 * Feature credits in one window's chat: the task whose setup card is open,
 * the model its setup switched from, the task a sent message starts, the
 * credits a request earned until its run ends, and the reward cards shown
 * under ended runs.
 *
 * Kept free of the action and agent-run atoms so both can import it.
 */
import { atom, type createStore } from 'jotai';
import { isRunActive, type PromptAction } from '@beaver/agent-core/agents/types';
import type { FeatureCreditGrant } from '@beaver/agent-core/protocol/agentProtocol';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { composerResetTokenAtom } from './messageComposition';
import { accountGenerationAtom } from './profile';
import { isUsingBeaverCreditsAtom, selectedModelAtom, updateSelectedModelAtom, type ModelConfig } from './models';
import { getFeatureCreditTask } from '../constants/featureCreditTasks';

type Store = ReturnType<typeof createStore>;

/** The id of the thread's run while it is active; changes only when that run starts or ends. */
const activeRunIdAtom = atom((get) => {
    const run = get(activeRunAtom);
    return isRunActive(run) ? run!.id : null;
});

const activeFeatureTaskStateAtom = atom<{ key: string; composerResetToken: number } | null>(null);

/**
 * The task whose setup card the home screen shows in this window, or null.
 * A setup belongs to the chat input it was started in: sending or
 * starting a new chat resets the input, which ends it.
 */
export const activeFeatureTaskAtom = atom(
    (get) => {
        const state = get(activeFeatureTaskStateAtom);
        return state && state.composerResetToken === get(composerResetTokenAtom) ? state.key : null;
    },
    (get, set, key: string | null) => {
        set(activeFeatureTaskStateAtom, key ? { key, composerResetToken: get(composerResetTokenAtom) } : null);
    },
);

/**
 * The model the user had before a task's setup switched to the Beaver model,
 * with the chat input it was switched in. Leaving the setup without sending
 * (going back, removing the /command, opening another chat) puts that model
 * back; sending keeps the switch (see `keepFeatureTaskModelAtom`).
 */
export const featureTaskSwitchedFromAtom = atom<{ model: ModelConfig; composerResetToken: number } | null>(null);

/** Whether the open setup switched this chat input to the Beaver model. */
export const featureTaskSwitchedModelAtom = atom((get) => {
    const switched = get(featureTaskSwitchedFromAtom);
    return !!switched && switched.composerResetToken === get(composerResetTokenAtom) && get(isUsingBeaverCreditsAtom);
});

/**
 * Put back the model a setup switched from, while the Beaver model is still
 * selected: never over a model the user picked since, and never once the
 * selection was cleared (signing in to another account clears it before it
 * resets the chat input).
 */
export const restoreFeatureTaskModelAtom = atom(null, (get, set) => {
    const switched = get(featureTaskSwitchedFromAtom);
    if (!switched) return;
    set(featureTaskSwitchedFromAtom, null);
    if (get(selectedModelAtom) && get(isUsingBeaverCreditsAtom)) set(updateSelectedModelAtom, switched.model);
});

/** A message is being sent: the model it uses stays selected. */
export const keepFeatureTaskModelAtom = atom(null, (_get, set) => {
    set(featureTaskSwitchedFromAtom, null);
});

/**
 * The feature task a message starts: the task whose setup card was open
 * (`setupTask`, read before the send resets the chat input, which ends the
 * setup), when the message runs that task's own action.
 */
export function featureTaskForMessage(setupTask: string | null, actions: PromptAction[]): string | undefined {
    const definition = setupTask ? getFeatureCreditTask(setupTask) : undefined;
    if (!definition) return undefined;
    return actions.some((action) => action.action_id === definition.actionId) ? definition.key : undefined;
}

/** Credits a request earned, kept until its run ends. */
export interface PendingFeatureCredit extends FeatureCreditGrant {
    runId: string;
}

/** Credits earned by requests this window sent whose runs have not ended, by run id. */
export const pendingFeatureCreditsAtom = atom<ReadonlyMap<string, PendingFeatureCredit>>(new Map());

/**
 * The tasks this window's requests were granted, by key: done before the
 * profile refresh says so, and whether or not their reward cards are closed.
 */
export const grantedFeatureTasksAtom = atom<ReadonlySet<string>>(new Set<string>());

/** A request acknowledgement said the request earned feature credits. */
export const recordFeatureCreditGrantAtom = atom(null, (get, set, grant: PendingFeatureCredit) => {
    const next = new Map(get(pendingFeatureCreditsAtom));
    next.set(grant.runId, grant);
    set(pendingFeatureCreditsAtom, next);
    set(grantedFeatureTasksAtom, new Set([...get(grantedFeatureTasksAtom), grant.key]));
});

/**
 * Rewards to show under their runs, by run id: added when a run that earned
 * credits ends or leaves this window, removed when the user closes the card.
 * A card shows under its run once that run is no longer active, so it waits
 * for a run the user left running in another chat, and is there when the user
 * comes back to that chat. Kept in memory only, so a chat loaded after a
 * restart shows none.
 */
export const earnedFeatureCreditsAtom = atom<ReadonlyMap<string, PendingFeatureCredit>>(new Map());

/** The user closed the reward card under a run. */
export const dismissEarnedFeatureCreditAtom = atom(null, (get, set, runId: string) => {
    const earned = get(earnedFeatureCreditsAtom);
    if (!earned.has(runId)) return;
    const next = new Map(earned);
    next.delete(runId);
    set(earnedFeatureCreditsAtom, next);
});

/**
 * Moves each earned grant to the reward cards once its run ends or the window
 * leaves it for another chat (finished, failed or stopped: the credits were
 * granted when the request was accepted), and refreshes the profile so the
 * task shows as done and the balance includes the credits. Also puts back the
 * model a setup switched from once its chat input is reset without sending.
 * Mount once per renderer; returns the unsubscribe function.
 */
export function watchFeatureCreditGrants(store: Store): () => void {
    const showEnded = () => {
        const pending = store.get(pendingFeatureCreditsAtom);
        if (pending.size === 0) return;
        const activeRunId = store.get(activeRunIdAtom);
        const earned = new Map(store.get(earnedFeatureCreditsAtom));
        const remaining = new Map<string, PendingFeatureCredit>();
        for (const [runId, grant] of pending) {
            if (runId === activeRunId) remaining.set(runId, grant);
            else earned.set(runId, grant);
        }
        if (remaining.size === pending.size) return;
        store.set(pendingFeatureCreditsAtom, remaining);
        store.set(earnedFeatureCreditsAtom, earned);
        void Zotero.Beaver?.account?.refresh(true).catch(() => {});
    };

    showEnded();
    const unsubscribers = [
        // The active run's id, not the run: it changes only when a run
        // starts or ends, or the window leaves its chat, not on every
        // streamed update.
        store.sub(activeRunIdAtom, showEnded),
        store.sub(pendingFeatureCreditsAtom, showEnded),
        // A reward card belongs to the account that earned it.
        store.sub(accountGenerationAtom, () => {
            store.set(pendingFeatureCreditsAtom, new Map());
            store.set(earnedFeatureCreditsAtom, new Map());
            store.set(grantedFeatureTasksAtom, new Set<string>());
            store.set(featureTaskSwitchedFromAtom, null);
        }),
        // A new chat or another chat replaced an unsent setup's chat input.
        store.sub(composerResetTokenAtom, () => {
            const switched = store.get(featureTaskSwitchedFromAtom);
            if (switched && switched.composerResetToken !== store.get(composerResetTokenAtom)) {
                store.set(restoreFeatureTaskModelAtom);
            }
        }),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}
