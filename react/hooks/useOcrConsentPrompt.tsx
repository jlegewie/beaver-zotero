import React, { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { cloudProductNameAtom, ocrConsentAtom, ocrMaxPagesAtom, ocrOnReadStateAtom } from '../atoms/profile';
import { addFloatingPopupMessageAtom, removeFloatingPopupMessageAtom } from '../atoms/floatingPopup';
import OcrConsentContent from '../components/ui/popup/OcrConsentContent';

const POPUP_ID = 'ocr-upload-consent';

/**
 * Ask once for the OCR upload consent when the account may OCR scans and the
 * user has not answered yet. "Not now" is stored as declined; Search & Files
 * can turn it on later.
 */
export function useOcrConsentPrompt(): void {
    const state = useAtomValue(ocrOnReadStateAtom);
    const consent = useAtomValue(ocrConsentAtom);
    const maxPages = useAtomValue(ocrMaxPagesAtom);
    const productName = useAtomValue(cloudProductNameAtom);
    const addPopup = useSetAtom(addFloatingPopupMessageAtom);
    const removePopup = useSetAtom(removeFloatingPopupMessageAtom);

    useEffect(() => {
        if (state !== 'needs_consent' || consent !== null) {
            removePopup(POPUP_ID);
            return;
        }
        if (!Zotero.Beaver.background?.claimNotification('ocr-upload-consent')) return;
        addPopup({
            id: POPUP_ID,
            type: 'cloud_consent',
            title: 'Read scanned PDFs',
            expire: false,
            cancelable: false,
            customContent: <OcrConsentContent eyebrow={productName} maxPages={maxPages} />,
        });
    }, [addPopup, removePopup, state, consent, maxPages, productName]);
}
