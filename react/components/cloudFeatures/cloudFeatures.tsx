import React from 'react';
import { Icon, PdfIcon, BookSearchIcon } from '../icons/icons';
import { ExternalLink } from '../preferences/components/SettingsElements';
import { formatPlanTier } from '../../utils/billingPlans';

/**
 * Copy shared by every surface that asks for cloud consent (the welcome popup
 * and the Libraries & Files banner), so the two never drift apart. The consent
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

/**
 * Title of the OCR consent card, naming the plan that includes OCR so the user
 * sees what their subscription gives them: 'plus_max' → "Beaver Plus Max now
 * includes OCR". Accounts without a credit plan get the plain name.
 */
export function ocrConsentCardTitle(creditPlan: string | null): string {
    return `Beaver${creditPlan ? ` ${formatPlanTier(creditPlan)}` : ''} now includes OCR`;
}

/**
 * What leaves the computer once the OCR upload consent is given, and how long
 * it is kept. It covers any scan Beaver reads; the page limit is stated beside
 * it, as what OCR can do, so the consent does not read as limited to it. The
 * retention promises here are enforced by the backend's OCR storage rules and
 * must change with them.
 */
export const OCR_CONSENT_DISCLOSURE = 'When Beaver reads a scanned PDF, it uploads the file to Beaver\'s OCR service to recognize its text. '
    + 'Your PDF is deleted as soon as OCR finishes. A one-day automatic deletion policy provides an additional safeguard. '
    + 'The text is stored on Beaver\'s servers, so the scan isn\'t uploaded again each time Beaver reads it. '
    + 'It is deleted after 6 months without use, or when you turn OCR off.';

/** The help page on scanned PDFs: what OCR does, what it doesn't, and what is stored. */
export const OCR_HELP_URL = 'https://www.beaverapp.ai/docs/scanned-pdfs';

/** "How Beaver handles scans", opening the help page in the browser. */
export function OcrHelpLink(): React.ReactElement {
    return <ExternalLink href={OCR_HELP_URL} className="text-sm">How Beaver handles scans</ExternalLink>;
}

const formatPages = (maxPages: number) => `${maxPages.toLocaleString()} pages`;

/** The page limit as a sentence of its own, for the "Read scanned PDFs" setting. */
export function ocrPageLimitSentence(maxPages: number | null): string | null {
    return maxPages ? `Works for scans of up to ${formatPages(maxPages)}.` : null;
}

/** The OCR feature row, as the cloud feature rows look, with the page limit. */
export function OcrFeatureRow(props: { maxPages: number | null }): React.ReactElement {
    const scans = props.maxPages ? `scans of up to ${formatPages(props.maxPages)}` : 'scans and image-only PDFs';
    return <FeatureRow
        icon={PdfIcon}
        title="Read scanned PDFs"
        description={`OCR lets Beaver read, cite and annotate ${scans}. It doesn't change your PDF files.`}
        credit
    />;
}

/** Optional plan eyebrow above a large title. */
export function CloudFeaturesHeader(props: { eyebrow?: string; title: string; titleClassName?: string }): React.ReactElement {
    return (
        <div className="display-flex flex-col gap-05 w-full">
            {props.eyebrow && (
                <span className="text-base font-medium font-color-secondary">
                    {props.eyebrow}
                </span>
            )}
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
