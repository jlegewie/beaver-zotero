/**
 * Asks once for the preferred-language tip when Zotero's interface is not in
 * English and the user has not picked a language: replies to actions run
 * without a typed message follow the interface language, and the tip says so.
 * It waits for the chat to be idle. Whether now is a good moment is
 * `showFeatureTipAtom`'s call.
 *
 * Rendered by the main chat page only, so it never asks over sign-in,
 * onboarding or first-run pages, or from a chat that is not on screen.
 */
import React, { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { isStreamingAtom } from '@beaver/agent-core/run-state/atoms';
import { popupMessagesAtom } from '../atoms/ui';
import { isWSChatPendingAtom } from '../atoms/agentRunAtoms';
import { floatingPopupMessagesAtom } from '../atoms/floatingPopup';
import { showFeatureTipAtom } from '../atoms/featureTips';
import { getPref } from '../../src/utils/prefs';
import { isNonEnglishZoteroLocale } from '../../src/utils/preferredLanguage';

/** Long enough for the opened chat to settle on screen. */
const TIP_DELAY_MS = 1500;

export function usePreferredLanguageTip(): void {
    // A send being prepared is not streaming yet, but the chat is busy.
    const isStreaming = useAtomValue(isStreamingAtom);
    const isSendPending = useAtomValue(isWSChatPendingAtom);
    const isBusy = isStreaming || isSendPending;
    // Another popup holds the tip back; ask again once it is gone.
    const hasOtherPopup = useAtomValue(popupMessagesAtom).length + useAtomValue(floatingPopupMessagesAtom).length > 0;
    const showFeatureTip = useSetAtom(showFeatureTipAtom);
    const doneRef = useRef(false);

    useEffect(() => {
        if (doneRef.current || isBusy || hasOtherPopup) return;
        const timer = setTimeout(() => {
            // Read when it fires, so a language picked meanwhile is respected.
            if (!isNonEnglishZoteroLocale() || getPref('preferredLanguage')) {
                doneRef.current = true;
                return;
            }
            if (showFeatureTip('preferred-language')) doneRef.current = true;
        }, TIP_DELAY_MS);
        return () => clearTimeout(timer);
    }, [isBusy, hasOtherPopup, showFeatureTip]);
}

export const PreferredLanguageTipTrigger: React.FC = () => {
    usePreferredLanguageTip();
    return null;
};
