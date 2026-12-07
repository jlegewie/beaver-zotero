/**
 * Asks once for the preferred-language tip when Zotero's interface is not in
 * English and the user has not picked a language: replies to actions run
 * without a typed message follow the interface language, and the tip says so.
 * It waits for a chat to be visible and idle. Whether now is a good moment
 * is `showFeatureTipAtom`'s call.
 *
 * Mounted by the main windows and the separate window, like the note-export tip.
 */
import React, { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { isStreamingAtom } from '@beaver/agent-core/run-state/atoms';
import { isBeaverWindowOpenAtom, isSidebarVisibleAtom, popupMessagesAtom } from '../atoms/ui';
import { floatingPopupMessagesAtom } from '../atoms/floatingPopup';
import { showFeatureTipAtom } from '../atoms/featureTips';
import { chatAccessGateAtom } from '../atoms/chatAccess';
import { isFirstRunVisibleAtom } from '../atoms/firstRun';
import { whereToStartVisibleAtom } from '../atoms/whereToStart';
import { getPref } from '../../src/utils/prefs';
import { isNonEnglishZoteroLocale } from '../../src/utils/preferredLanguage';

/** Long enough for the opened sidebar to settle on screen. */
const TIP_DELAY_MS = 1500;

export function usePreferredLanguageTip(): void {
    const isStreaming = useAtomValue(isStreamingAtom);
    const isSidebarVisible = useAtomValue(isSidebarVisibleAtom);
    const isBeaverWindowOpen = useAtomValue(isBeaverWindowOpenAtom);
    const chatAccessGate = useAtomValue(chatAccessGateAtom);
    const isFirstRunVisible = useAtomValue(isFirstRunVisibleAtom);
    const isWhereToStartVisible = useAtomValue(whereToStartVisibleAtom);
    // Not over sign-in, onboarding or first-run pages, which have no chat to show it in.
    const isChatReady = chatAccessGate === null && !isFirstRunVisible && !isWhereToStartVisible;
    const isChatVisible = (isSidebarVisible || isBeaverWindowOpen) && isChatReady;
    // Another popup holds the tip back; ask again once it is gone.
    const hasOtherPopup = useAtomValue(popupMessagesAtom).length + useAtomValue(floatingPopupMessagesAtom).length > 0;
    const showFeatureTip = useSetAtom(showFeatureTipAtom);
    const doneRef = useRef(false);

    useEffect(() => {
        if (doneRef.current) return;
        if (!isChatVisible || isStreaming || hasOtherPopup) return;
        if (!isNonEnglishZoteroLocale() || getPref('preferredLanguage')) {
            doneRef.current = true;
            return;
        }
        const timer = setTimeout(() => {
            if (showFeatureTip('preferred-language')) doneRef.current = true;
        }, TIP_DELAY_MS);
        return () => clearTimeout(timer);
    }, [isStreaming, isChatVisible, hasOtherPopup, showFeatureTip]);
}

export const PreferredLanguageTipTrigger: React.FC = () => {
    usePreferredLanguageTip();
    return null;
};
