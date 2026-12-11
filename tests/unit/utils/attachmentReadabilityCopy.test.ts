import { describe, expect, it } from 'vitest';
import {
    attachmentIssueLabel,
    attachmentIssueDetail,
    isPagesOnlyScan,
    summarizeRegularItemReadability,
    summarizeUnsupportedAttachments,
    toReadabilityInfo,
    type AttachmentReadabilityInfo,
} from '../../../react/utils/attachmentReadabilityCopy';

function info(overrides: Partial<AttachmentReadabilityInfo>): AttachmentReadabilityInfo {
    return {
        state: 'readable',
        isPrimary: false,
        ...overrides,
    };
}

describe('attachmentReadabilityCopy', () => {
    describe('toReadabilityInfo', () => {
        it('carries the page-limit flag from validation', () => {
            expect(toReadabilityInfo({
                state: 'blocked',
                isValidating: false,
                statusCode: 'pdf_needs_ocr',
                contentKind: 'pdf',
                pageCount: 1200,
                pageLimitExceeded: true,
            }).pageLimitExceeded).toBe(true);
        });

        it('falls back to attachment metadata for the content kind', () => {
            const info = toReadabilityInfo({
                state: 'unreadable',
                isValidating: false,
                attachmentInfo: {
                    content_kind: 'word',
                    page_count: null,
                    is_primary: false,
                },
            } as Parameters<typeof toReadabilityInfo>[0]);

            expect(info.contentKind).toBe('word');
        });
    });

    describe('summarizeRegularItemReadability', () => {
        it('surfaces an attachment issue even when another attachment is readable', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info({ state: 'unreadable', contentKind: 'snapshot' }),
            ]);

            expect(summary.usable).toBe(true);
            expect(summary.readableCount).toBe(1);
            expect(summary.totalCount).toBe(2);
            expect(summary.label).toBe('Snapshot attachments are not supported');
        });

        it('aggregates multiple unsupported attachment kinds', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info({ state: 'unreadable', contentKind: 'snapshot' }),
                info({ state: 'blocked', contentKind: 'word' }),
                info({ state: 'blocked', contentKind: 'spreadsheet' }),
            ]);

            expect(summary.usable).toBe(true);
            expect(summary.label).toBe('Snapshot, Word and Spreadsheet attachments are not supported');
        });

        it('uses generic unsupported copy when unsupported kinds cannot be named', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info({ state: 'blocked', contentKind: 'other' }),
            ]);

            expect(summary.usable).toBe(true);
            expect(summary.label).toBe('Some attachments are not supported');
        });

        it('uses readability copy for supported attachment kinds', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info({ state: 'blocked', contentKind: 'image' }),
            ]);

            expect(summary.usable).toBe(true);
            expect(summary.label).toBe("Some image attachments can't be read");
        });

        it.each([
            ['file_not_local', "PDF file isn't available"],
            ['file_not_local_remote', "PDF file isn't downloaded"],
            ['file_not_on_server', "PDF file isn't available"],
            ['file_sync_disabled', "PDF file isn't downloaded"],
            ['group_file_sync_disabled', "PDF file isn't downloaded"],
            ['linked_file_missing', 'Linked file is missing'],
            ['download_failed', "PDF file couldn't be downloaded"],
            ['file_too_large', 'PDF file is too large to read'],
            ['pdf_invalid', "PDF couldn't be read"],
            ['pdf_analysis_error', "PDF couldn't be read"],
        ])('names the file problem, not the kind, when the only PDF has %s', (statusCode, label) => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'pdf', statusCode, isPrimary: true }),
            ]);

            expect(summary.usable).toBe(false);
            expect(summary.label).toBe(label);
        });

        it('names the file problem for a PDF without a status code', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'unreadable', contentKind: 'pdf', pageCount: 12, isPrimary: true }),
            ]);

            expect(summary.label).toBe("PDF file couldn't be read");
        });

        it('reports a PDF or EPUB over the page limit as too long', () => {
            expect(summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'pdf', pageCount: 1200, pageLimitExceeded: true, isPrimary: true }),
            ]).label).toBe('PDF is too long (1200 pages)');
            expect(summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'epub', pageCount: 1500, pageLimitExceeded: true, isPrimary: true }),
            ]).label).toBe('EPUB is too long (1500 pages)');
        });

        it('reports a scanned PDF over the page limit as too long, not as a scanned PDF', () => {
            const longScan = {
                state: 'blocked' as const,
                contentKind: 'pdf' as const,
                statusCode: 'pdf_needs_ocr',
                pageCount: 1200,
                pageLimitExceeded: true,
            };

            expect(summarizeRegularItemReadability([info({ ...longScan, isPrimary: true })]).label)
                .toBe('PDF is too long (1200 pages)');
            expect(summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info(longScan),
            ]).label).toBe("Some PDF attachments can't be read");
            expect(attachmentIssueLabel(info(longScan))).toBe('PDF is too long (1200 pages)');
        });

        it.each([
            [undefined, 'Scanned PDF without a text layer'],
            ['not_available', "OCR isn't included in your plan"],
            ['off', 'Turn on OCR to read this scan'],
            ['too_many_pages', 'Scan is too long for OCR (over 50 pages)'],
            ['failed', "OCR couldn't read this scan"],
        ] as const)('labels a scan whose pages can only be viewed by its OCR reason (%s)', (ocrReason, label) => {
            const validation = {
                state: 'unreadable' as const,
                severity: 'info' as const,
                isValidating: false,
                statusCode: 'pdf_needs_ocr',
                contentKind: 'pdf' as const,
                pageCount: 80,
                ocrMaxPages: 50,
                attachmentInfo: { content_kind: 'pdf', page_count: 80, is_primary: true, ocr_reason: ocrReason },
            } as Parameters<typeof toReadabilityInfo>[0];
            const scan = toReadabilityInfo(validation);
            expect(attachmentIssueLabel(scan)).toBe(label);
            expect(attachmentIssueDetail(scan)).toBe("Beaver can view its pages, but can't cite or highlight its text.");
        });

        it('says a scan needs a vision model when its pages cannot be viewed either', () => {
            const scan = info({ state: 'blocked', contentKind: 'pdf', statusCode: 'pdf_needs_ocr', ocrReason: 'off', isPrimary: true });
            expect(attachmentIssueLabel(scan)).toBe('Scan needs a model with vision');
            expect(attachmentIssueDetail(scan)).toBeUndefined();
        });

        it('names the over-limit scan without a number when the limit is unknown', () => {
            expect(attachmentIssueLabel(info({
                state: 'unreadable', contentKind: 'pdf', statusCode: 'pdf_needs_ocr', ocrReason: 'too_many_pages', isPrimary: true,
            }))).toBe('Scan is too long for OCR');
        });

        it('heads a regular item whose only file is a scan with that scan\'s label', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'unreadable', contentKind: 'pdf', statusCode: 'pdf_needs_ocr', ocrReason: 'off', isPrimary: true }),
            ]);
            expect(summary.label).toBe('Turn on OCR to read this scan');
            expect(summary.detail).toBe("Beaver can view its pages, but can't cite or highlight its text.");
        });

        it('keeps the category headline when a scan is one of several unreadable files', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'unreadable', contentKind: 'pdf', statusCode: 'pdf_needs_ocr', ocrReason: 'off', isPrimary: true }),
                info({ state: 'unreadable', contentKind: 'pdf', statusCode: 'pdf_encrypted' }),
            ]);
            expect(summary.label).toBe("Beaver can't read scanned PDF attachments");
            expect(summary.detail).toBeUndefined();
        });

        it('tells a scan whose pages can be viewed from one that is blocked or too long', () => {
            const scan = { contentKind: 'pdf' as const, statusCode: 'pdf_needs_ocr', isPrimary: true };
            expect(isPagesOnlyScan(info({ ...scan, state: 'unreadable' }))).toBe(true);
            expect(isPagesOnlyScan(info({ ...scan, state: 'blocked' }))).toBe(false);
            expect(isPagesOnlyScan(info({ ...scan, state: 'blocked', pageLimitExceeded: true }))).toBe(false);
            expect(isPagesOnlyScan(info({ state: 'readable', contentKind: 'pdf', isPrimary: true }))).toBe(false);
        });

        it('names the category Beaver cannot read for pdf_encrypted', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'pdf', statusCode: 'pdf_encrypted', isPrimary: true }),
            ]);

            expect(summary.label).toBe("Beaver can't read password-protected PDF attachments");
        });

        it('says images need a vision model as a category, but names a missing image file', () => {
            expect(summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'image' }),
            ]).label).toBe("Beaver can't read image attachments");
            expect(summarizeRegularItemReadability([
                info({ state: 'blocked', contentKind: 'image', statusCode: 'file_not_local' }),
            ]).label).toBe("Image file isn't available");
        });

        it('leads with the primary attachment when another attachment is unsupported', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'unreadable', contentKind: 'snapshot' }),
                info({ state: 'blocked', contentKind: 'pdf', statusCode: 'file_not_local', isPrimary: true }),
            ]);

            expect(summary.label).toBe("PDF file isn't available");
        });

        it('keeps the attachment-scoped wording when another attachment is readable', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'epub' }),
                info({ state: 'blocked', contentKind: 'pdf', statusCode: 'file_not_local', isPrimary: true }),
            ]);

            expect(summary.label).toBe("Some PDF attachments can't be read");
        });

        it('omits the issue label when completed attachments are readable', () => {
            const summary = summarizeRegularItemReadability([
                info({ state: 'readable', contentKind: 'pdf', isPrimary: true }),
                info({ state: 'checking', contentKind: 'snapshot' }),
            ]);

            expect(summary.usable).toBe(true);
            expect(summary.readableCount).toBe(1);
            expect(summary.totalCount).toBe(1);
            expect(summary.label).toBe('');
        });
    });

    describe('attachmentIssueLabel', () => {
        it('tells a missing file from one that is only not downloaded', () => {
            expect(attachmentIssueLabel(info({ state: 'blocked', contentKind: 'epub', statusCode: 'file_not_local' })))
                .toBe("EPUB file isn't available");
            expect(attachmentIssueLabel(info({ state: 'blocked', contentKind: 'epub', statusCode: 'file_not_local_remote' })))
                .toBe("EPUB file isn't downloaded");
            expect(attachmentIssueLabel(info({ state: 'blocked', statusCode: 'file_not_local' })))
                .toBe("File isn't available");
        });
    });

    describe('summarizeUnsupportedAttachments', () => {
        it('aggregates unsupported attachment kinds and ignores readable attachments', () => {
            const summary = summarizeUnsupportedAttachments([
                info({ state: 'readable', contentKind: 'pdf' }),
                info({ state: 'blocked', contentKind: 'snapshot' }),
                info({ state: 'unreadable', contentKind: 'word' }),
            ]);

            expect(summary).toBe('Snapshot and Word attachments are not supported');
        });

        it('ignores supported attachment readability failures', () => {
            const summary = summarizeUnsupportedAttachments([
                info({ state: 'blocked', contentKind: 'image' }),
                info({ state: 'unreadable', contentKind: 'pdf' }),
            ]);

            expect(summary).toBe('');
        });
    });
});
