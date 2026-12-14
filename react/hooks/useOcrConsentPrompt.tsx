import React, { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { creditPlanAtom, ocrConsentAtom, ocrMaxPagesAtom, ocrOnReadStateAtom } from '../atoms/profile';
import { isBeaverWindowOpenAtom, isSidebarVisibleAtom, popupMessagesAtom } from '../atoms/ui';
import { floatingPopupMessagesAtom } from '../atoms/floatingPopup';
import { addPopupMessageAtom, removePopupMessageAtom } from '../utils/popupMessageUtils';
import OcrConsentContent from '../components/ui/popup/OcrConsentContent';
import { ocrConsentRequestedAtom } from '../atoms/scanOcrNotice';
import { ocrConsentCardTitle } from '../components/cloudFeatures/cloudFeatures';

export const OCR_CONSENT_POPUP_ID = 'ocr-upload-consent';

/**
 * Ask for the OCR upload consent in the Beaver panel, once per session, when
 * the account may OCR scans and the user has not answered yet. It waits until
 * the panel is open and no release note is showing, so the user sees one card
 * at a time. "Not now" is stored as declined; Libraries & Files can turn OCR on
 * later.
 *
 * A main window asks once its sidebar is open; the Beaver window asks once it
 * shows its chat. The quick prompt does not count as an open panel.
 *
 * The scanned-PDF notice's "Turn on OCR" asks again on demand
 * (`ocrConsentRequestedAtom`), also after "Not now" and in the same session.
 */
export function useOcrConsentPrompt(): void {
    const sidebarVisible = useAtomValue(isSidebarVisibleAtom);
    const beaverWindowOpen = useAtomValue(isBeaverWindowOpenAtom);
    const panelVisible = sidebarVisible || beaverWindowOpen;
    const state = useAtomValue(ocrOnReadStateAtom);
    const consent = useAtomValue(ocrConsentAtom);
    const maxPages = useAtomValue(ocrMaxPagesAtom);
    const requested = useAtomValue(ocrConsentRequestedAtom);
    const setRequested = useSetAtom(ocrConsentRequestedAtom);
    const creditPlan = useAtomValue(creditPlanAtom).plan;
    const panelMessages = useAtomValue(popupMessagesAtom);
    const floatingMessages = useAtomValue(floatingPopupMessagesAtom);
    const addPopup = useSetAtom(addPopupMessageAtom);
    const removePopup = useSetAtom(removePopupMessageAtom);

    const releaseNoteShowing = panelMessages.some((message) => message.type === 'version_update')
        || floatingMessages.some((message) => message.type === 'version_update');
    const shown = panelMessages.some((message) => message.id === OCR_CONSENT_POPUP_ID);

    useEffect(() => {
        if (state !== 'needs_consent') {
            if (requested) setRequested(false);
            removePopup(OCR_CONSENT_POPUP_ID);
            return;
        }
        if (consent !== null && !requested) {
            removePopup(OCR_CONSENT_POPUP_ID);
            return;
        }
        if (shown) return;
        if (!requested) {
            if (!panelVisible || releaseNoteShowing) return;
            if (!Zotero.Beaver.background?.claimNotification(OCR_CONSENT_POPUP_ID)) return;
        }
        const title = ocrConsentCardTitle(creditPlan);
        addPopup({
            id: OCR_CONSENT_POPUP_ID,
            type: 'cloud_consent',
            title,
            expire: false,
            cancelable: false,
            customContent: <OcrConsentContent title={title} maxPages={maxPages} />,
        });
    }, [addPopup, removePopup, setRequested, state, consent, requested, maxPages, creditPlan, shown, panelVisible, releaseNoteShowing]);
}
