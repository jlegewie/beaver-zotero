import React from 'react';
import { useAtomValue } from 'jotai';
import { ocrMaxPagesAtom, ocrOnReadStateAtom } from '../../atoms/profile';
import { OCR_CONSENT_DISCLOSURE, OcrCredit, OcrHelpLink, ocrPageLimitSentence } from '../cloudFeatures/cloudFeatures';
import { SectionLabel, SettingsGroup, SettingsRow } from './components/SettingsElements';
import { useOcrConsentUpdate } from '../../hooks/useOcrConsentUpdate';

/**
 * "Read scanned PDFs": the OCR upload consent, stored on the backend. Shown
 * only to accounts that may OCR scans.
 */
const OcrSettingsRow: React.FC = () => {
    const state = useAtomValue(ocrOnReadStateAtom);
    const maxPages = useAtomValue(ocrMaxPagesAtom);
    const { saving, error, update } = useOcrConsentUpdate();
    if (state === 'unavailable') return null;
    const enabled = state === 'on';

    return (
        <>
            <SectionLabel>Scanned PDFs</SectionLabel>
            <SettingsGroup>
                <SettingsRow
                    title="Read scanned PDFs"
                    announceDescription
                    description={
                        <>
                            {[OCR_CONSENT_DISCLOSURE, ocrPageLimitSentence(maxPages)].filter(Boolean).join(' ')}
                            <span className="display-flex mt-1"><OcrHelpLink /></span>
                            <span className="display-flex mt-1"><OcrCredit /></span>
                            {error && <span role="alert" className="display-flex font-color-red mt-1">{error}</span>}
                        </>
                    }
                    onClick={() => void update(!enabled)}
                    disabled={saving}
                    control={<input
                        type="checkbox"
                        aria-label="Read scanned PDFs"
                        disabled={saving}
                        checked={enabled}
                        onChange={(event) => void update(event.target.checked)}
                        onClick={(event) => event.stopPropagation()}
                    />}
                />
            </SettingsGroup>
        </>
    );
};

export default OcrSettingsRow;
