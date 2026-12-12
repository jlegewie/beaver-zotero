import React, { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import { CancelIcon, Icon, PdfIcon } from '../icons/icons';
import {
    dismissScanOcrNoticeAtom,
    markScanOcrNoticeShownAtom,
    ocrConsentRequestedAtom,
    type ScanOcrNotice as Notice,
} from '../../atoms/scanOcrNotice';
import { openPreferencesWindow } from '../../ui/openPreferencesWindow';
import { threadNavigationSeqAtom } from '../../atoms/threadNavigation';

/** The notice's sentence before its link. */
export function scanOcrNoticeText(notice: Notice): string {
    const subject = notice.count === 1
        ? `${notice.name ?? 'This PDF'} is a scanned PDF.`
        : `${notice.count} PDFs in this chat are scans.`;
    const it = notice.count === 1 ? 'it' : 'them';
    return notice.kind === 'turn_on'
        ? `${subject} With OCR, Beaver can read and cite ${it}.`
        : `${subject} Beaver plans include OCR, which lets Beaver read and cite ${it}.`;
}

/**
 * Composer band for scanned PDFs OCR didn't read (see `scanOcrNoticeAtom`):
 * offers to turn OCR on, or points to the plans. Marks itself shown when it
 * mounts, which starts its interval.
 */
const ScanOcrNotice: React.FC<{ notice: Notice }> = ({ notice }) => {
    const markShown = useSetAtom(markScanOcrNoticeShownAtom);
    const dismiss = useSetAtom(dismissScanOcrNoticeAtom);
    const requestConsent = useSetAtom(ocrConsentRequestedAtom);
    // The chat this render shows the notice in.
    const navigation = useAtomValue(threadNavigationSeqAtom);
    useEffect(() => {
        markShown(notice.kind, navigation);
    }, [markShown, notice.kind, navigation]);

    // Kept from the composer's container, whose click handler focuses the editor.
    const handle = (action: () => void) => (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        action();
    };

    return (
        <div
            role="status"
            className="composer-docked-bar scan-ocr-notice display-flex flex-row items-start px-3 py-15 gap-2"
        >
            <Icon icon={PdfIcon} className="font-color-secondary scale-10 mt-010" />
            <span className="scan-ocr-notice-text">
                {scanOcrNoticeText(notice)}{' '}
                {notice.kind === 'turn_on' ? (
                    <a href="#" className="scan-ocr-notice-link" onClick={handle(() => requestConsent(true))}>
                        Turn on OCR
                    </a>
                ) : (
                    <a href="#" className="scan-ocr-notice-link" onClick={handle(() => openPreferencesWindow('billing'))}>
                        See plans
                    </a>
                )}
            </span>
            <div className="flex-1" />
            <IconButton
                variant="ghost-secondary"
                icon={CancelIcon}
                ariaLabel="Dismiss"
                onClick={handle(() => dismiss())}
                className="scale-85 mt-010"
            />
        </div>
    );
};

export default ScanOcrNotice;
