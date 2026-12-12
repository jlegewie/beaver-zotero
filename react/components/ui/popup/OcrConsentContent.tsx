import React from 'react';
import { useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { useOcrConsentUpdate } from '../../../hooks/useOcrConsentUpdate';
import {
    CloudFeaturesHeader,
    OcrFeatureRow,
    OcrHelpLink,
    OCR_CONSENT_DISCLOSURE,
} from '../../cloudFeatures/cloudFeatures';
import { ocrConsentRequestedAtom } from '../../../atoms/scanOcrNotice';

/**
 * OCR upload consent card, shown in the Beaver panel. Uploading scans is a
 * consent of its own, stored on the backend, which reads it before any scan is
 * sent. The prompt hook closes the card once the answer is stored.
 */
export default function OcrConsentContent(props: {
    title: string;
    maxPages: number | null;
}): React.ReactElement {
    const { saving, error, update } = useOcrConsentUpdate();
    const setRequested = useSetAtom(ocrConsentRequestedAtom);
    // A card the user opened closes on any stored answer, including a
    // repeated "Not now" that leaves the consent as it was.
    const answer = async (accepted: boolean) => {
        if (await update(accepted)) setRequested(false);
    };

    return (
        <div className="display-flex flex-col gap-4 w-full">
            <CloudFeaturesHeader title={props.title} />
            <div className="display-flex flex-col gap-1">
                <div className="font-color-secondary text-base">{OCR_CONSENT_DISCLOSURE}</div>
                <OcrHelpLink />
            </div>
            <OcrFeatureRow maxPages={props.maxPages} />
            {error && <div role="alert" className="font-color-red text-sm">{error}</div>}
            <div className="display-flex flex-row gap-2 justify-end flex-wrap pt-2">
                <Button variant="outline" disabled={saving} onClick={() => void answer(false)}>
                    Not now
                </Button>
                <Button variant="solid" disabled={saving} loading={saving} onClick={() => void answer(true)}>
                    Accept and turn on
                </Button>
            </div>
        </div>
    );
}
