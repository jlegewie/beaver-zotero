import React from 'react';
import { Icon, PdfIcon, BookSearchIcon } from '../icons/icons';
import { ExternalLink } from '../preferences/components/SettingsElements';

/**
 * Copy shared by every surface that asks for cloud consent (the welcome popup
 * and the Search & Files banner), so the two never drift apart. The consent
 * covers full-text search; OCR of scanned PDFs has its own consent.
 */
export const CLOUD_FEATURES = [
    {
        icon: BookSearchIcon,
        title: 'Search inside every PDF and EPUB',
        description: 'Full-text search finds passages across your whole library.',
    },
];

export const CLOUD_FEATURES_TITLE = 'Full-text search';

/** The disclosure sentence: what leaves the computer once consent is given. */
export function cloudFeaturesDisclosure(productName: string): string {
    return `${productName} supports full-text search across every PDF. `
        + 'It runs in the cloud, so Beaver uploads extracted attachment text from all attachments.';
}

/** Attribution for Beaver's OCR engine, shown wherever OCR is offered. */
export const OCR_CREDIT_URL = 'https://www.datalab.to';

/** "Powered by Datalab" credit line. */
export function OcrCredit(props: { className?: string }): React.ReactElement {
    return (
        <span className={props.className ?? 'text-sm font-color-tertiary'}>
            Powered by <ExternalLink href={OCR_CREDIT_URL}>Datalab</ExternalLink>
        </span>
    );
}

export const OCR_CONSENT_TITLE = 'Read scanned PDFs';

/** What leaves the computer once the OCR upload consent is given. */
export function ocrConsentDisclosure(maxPages: number | null): string {
    const limit = maxPages ? ` with up to ${maxPages.toLocaleString()} pages` : '';
    return `When Beaver reads a scanned PDF${limit}, it uploads the file to Beaver's OCR service, which recognizes its text. `
        + 'The recognized text is kept on Beaver\'s servers and on this computer, so reading the scan again does not upload it again while the text is kept.';
}

/** The OCR feature row, as the cloud feature rows look. */
export function OcrFeatureRow(): React.ReactElement {
    return <FeatureRow
        icon={PdfIcon}
        title="Read scanned PDFs"
        description="OCR makes scans and image-only PDFs readable, so Beaver can quote and cite them."
        credit
    />;
}

/** Small uppercase plan eyebrow above a large title. */
export function CloudFeaturesHeader(props: { eyebrow: string; title: string; titleClassName?: string }): React.ReactElement {
    return (
        <div className="display-flex flex-col gap-05 w-full">
            <span className="text-base font-medium font-color-secondary">
                {props.eyebrow}
            </span>
            <div className={`font-color-primary font-semibold ${props.titleClassName ?? 'text-xl'}`}>{props.title}</div>
        </div>
    );
}

/** One feature as a tinted card. */
function FeatureRow(props: {
    icon: typeof PdfIcon;
    title: string;
    description: string;
    credit?: boolean;
}): React.ReactElement {
    return (
        <div
            className="display-flex flex-row gap-3 items-start p-2"
            style={{ background: 'var(--fill-senary)', borderRadius: '6px' }}
        >
            <div className="flex-shrink-0 mt-020">
                <Icon icon={props.icon} className="scale-12 font-color-secondary" />
            </div>
            <div className="display-flex flex-col gap-0">
                <span className="font-color-primary text-base font-medium">{props.title}</span>
                <span className="font-color-secondary text-sm">{props.description}</span>
                {props.credit && <OcrCredit />}
            </div>
        </div>
    );
}

/** The cloud feature rows, one tinted card each. */
export function CloudFeatureList(): React.ReactElement {
    return (
        <div className="display-flex flex-col gap-2">
            {CLOUD_FEATURES.map((feature) => <FeatureRow key={feature.title} {...feature} />)}
        </div>
    );
}
