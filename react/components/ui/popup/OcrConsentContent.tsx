import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { useOcrConsentUpdate } from '../../../hooks/useOcrConsentUpdate';
import {
    CloudFeaturesHeader,
    OCR_CONSENT_TITLE,
    OcrFeatureRow,
    ocrConsentDisclosure,
} from '../../cloudFeatures/cloudFeatures';

/**
 * OCR upload consent popup, laid out like the cloud consent popup. Uploading
 * scans is a consent of its own, stored on the backend, which reads it before
 * any scan is sent. The prompt hook closes it once the answer is stored.
 */
export default function OcrConsentContent(props: {
    eyebrow: string;
    maxPages: number | null;
}): React.ReactElement {
    const { saving, error, update: answer } = useOcrConsentUpdate();

    return (
        <div className="display-flex flex-col gap-4 w-full">
            <CloudFeaturesHeader eyebrow={props.eyebrow} title={OCR_CONSENT_TITLE} />
            <div className="font-color-secondary text-base">{ocrConsentDisclosure(props.maxPages)}</div>
            <OcrFeatureRow />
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
