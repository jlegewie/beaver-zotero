/**
 * Asks once for the action-language tip after the first action the user ran
 * without typing has finished in this window, when Zotero's interface is not in
 * English and the user has not picked a language: that reply followed the
 * interface language, and the tip says how to change it.
 *
 * It waits for the chat to be idle and for any reward card to be closed, so it
 * never covers the card. Whether now is a good moment is then
 * `showFeatureTipAtom`'s call.
 *
 * Rendered by the main chat page only, so it never asks over sign-in,
 * onboarding or first-run pages. The page unmounts while the sidebar is
 * closed, so what the trigger has seen is kept in the window's store.
 */
import React, { useEffect } from 'react';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import { isRunActive, isRunFinished } from '@beaver/agent-core/agents/types';
import { activeRunAtom, isStreamingAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { panelPopupMessagesAtom, visibleFloatingPopupMessagesAtom } from '../atoms/ui';
import { isWSChatPendingAtom } from '../atoms/agentRunAtoms';
import { earnedFeatureCreditsAtom } from '../atoms/featureCreditRuns';
import { showFeatureTipAtom } from '../atoms/featureTips';
import { getPref } from '../../src/utils/prefs';
import { isNonEnglishZoteroLocale, isUntypedActionPrompt } from '../../src/utils/preferredLanguage';

/** Long enough for the finished run to settle on screen. */
const TIP_DELAY_MS = 1500;

/**
 * The id of the active run while it runs a message the user did not type.
 * Changes only when a run starts or ends, not with every streamed chunk.
 */
const untypedActiveRunIdAtom = atom((get) => {
    const run = get(activeRunAtom);
    return run && isRunActive(run) && isUntypedActionPrompt(run.user_prompt) ? run.id : null;
});

/** Runs of untyped messages seen live in this window. */
const untypedRunIdsAtom = atom<ReadonlySet<string>>(new Set<string>());

/** `ready` once one of those runs has finished; `done` once the tip was shown or is not needed. */
const tipStageAtom = atom<'waiting' | 'ready' | 'done'>('waiting');

export function usePreferredLanguageTip(): void {
    const untypedRunId = useAtomValue(untypedActiveRunIdAtom);
    const runs = useAtomValue(threadRunsAtom);
    const [untypedRunIds, setUntypedRunIds] = useAtom(untypedRunIdsAtom);
    const [stage, setStage] = useAtom(tipStageAtom);
    // A send being prepared is not streaming yet, but the chat is busy.
    const isStreaming = useAtomValue(isStreamingAtom);
    const isSendPending = useAtomValue(isWSChatPendingAtom);
    const isBusy = isStreaming || isSendPending;
    // Another popup or a reward card holds the tip back; ask again once it is gone.
    const hasOtherPopup = useAtomValue(panelPopupMessagesAtom).length + useAtomValue(visibleFloatingPopupMessagesAtom).length > 0;
    // Only this chat's cards show. The one-line receipt of a first-run page task
    // cannot be closed, so it does not hold the tip.
    const earned = useAtomValue(earnedFeatureCreditsAtom);
    const hasRewardCard = runs.some((run) => earned.has(run.id) && run.user_prompt?.origin?.kind !== 'where_to_start');
    const showFeatureTip = useSetAtom(showFeatureTipAtom);

    useEffect(() => {
        if (stage !== 'waiting' || !untypedRunId || untypedRunIds.has(untypedRunId)) return;
        setUntypedRunIds(new Set(untypedRunIds).add(untypedRunId));
    }, [stage, untypedRunId, untypedRunIds, setUntypedRunIds]);

    useEffect(() => {
        if (stage !== 'waiting' || untypedRunIds.size === 0) return;
        if (runs.some((run) => untypedRunIds.has(run.id) && isRunFinished(run))) setStage('ready');
    }, [stage, runs, untypedRunIds, setStage]);

    useEffect(() => {
        if (stage !== 'ready' || isBusy || hasOtherPopup || hasRewardCard) return;
        const timer = setTimeout(() => {
            // Read when it fires, so a language picked meanwhile is respected.
            if (!isNonEnglishZoteroLocale() || getPref('preferredLanguage')) {
                setStage('done');
                return;
            }
            if (showFeatureTip('preferred-language')) setStage('done');
        }, TIP_DELAY_MS);
        return () => clearTimeout(timer);
    }, [stage, isBusy, hasOtherPopup, hasRewardCard, showFeatureTip, setStage]);
}

export const PreferredLanguageTipTrigger: React.FC = () => {
    usePreferredLanguageTip();
    return null;
};
