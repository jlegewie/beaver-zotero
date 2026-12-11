import type { OcrOnReadState } from '../../atoms/profile';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type ItemListRow } from '@beaver/agent-core/run-state/toolResultViews';
import { logger } from '@beaver/agent-core/platform/logger';
import { effectiveMaxFileSizeMB, effectiveMaxPageCount } from '@beaver/agent-core/transport/attachmentLimits';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, Icon, SyncIcon } from '../icons/icons';
import { hydrateItemListRows } from '../../compat/legacyToolResults';
import ItemListResultView from '../agentRuns/toolResultViews/ItemListResultView';
import {
    isRetryableProcessingIssue,
    type AttachmentRef,
    type ProcessingIssueSummary,
    type ProcessingIssueReason,
} from '../../../src/services/backgroundProcessing/issues';

const PAGE_SIZE = 10;

interface ReasonCopy {
    title: string;
    description: string;
    /** The remedy is an entitlement, not a file fix; shown as a badge, never an action. */
    plansLink?: boolean;
}

/**
 * Title and one-line explanation per reason, as shown in preferences.
 * `ocrMaxPages` is the OCR page limit (null while OCR isn't offered); the
 * scanned group also holds scans over it, which OCR never reads, so the copy
 * states the limit.
 */
function reasonCopy(reason: ProcessingIssueReason, ocrOnRead: OcrOnReadState, ocrMaxPages: number | null): ReasonCopy {
    switch (reason) {
        case 'scanned': {
            const description = ocrOnRead === 'on'
                ? ocrMaxPages != null
                    ? `Scans of up to ${ocrMaxPages} pages are read with OCR. Longer scans can only be viewed.`
                    : 'These files contain only images of text. Beaver recognizes their text with OCR when it reads them.'
                : ocrOnRead === 'needs_consent'
                    ? ocrMaxPages != null
                        ? `Turn on "Read scanned PDFs" to read scans of up to ${ocrMaxPages} pages.`
                        : 'Turn on "Read scanned PDFs" to let Beaver read them with OCR.'
                    : ocrMaxPages != null
                        ? `Beaver plans include OCR, which reads scans of up to ${ocrMaxPages} pages.`
                        : 'OCR can turn scans into readable text. It will be included with eligible plans.';
            return {
                title: 'Scanned files without a text layer',
                description,
                // "Coming soon" only while Beaver doesn't offer OCR at all.
                plansLink: ocrOnRead === 'unavailable' && ocrMaxPages == null,
            };
        }
        case 'no_text':
            return {
                title: 'No readable text',
                description: 'The file did not yield any readable text. Retry after replacing the file.',
            };
        case 'file_unavailable':
            return {
                title: 'File not available',
                description: 'The attachment is missing on this computer or could not be downloaded. Retry after restoring the file.',
            };
        case 'permission_denied':
            return {
                title: 'No permission to read',
                description: Zotero.isMac
                    ? 'Zotero is not allowed to read these files. Grant Zotero access to their folders in System Settings → Privacy & Security → Files and Folders or Full Disk Access, restart Zotero if asked, then retry.'
                    : 'Zotero could not open these files. Check that your user account can read them and that no other program has them locked, then retry.',
            };
        case 'encrypted':
            return {
                title: 'Password protected',
                description: 'Encrypted files cannot be read. Retry after replacing the file with an unprotected copy.',
            };
        case 'too_large':
            return {
                title: 'Too large to process',
                description: `These files exceed the ${effectiveMaxPageCount().toLocaleString()}-page or ${effectiveMaxFileSizeMB().toLocaleString()} MB limit. Retry after replacing the file or changing the limit.`,
            };
        case 'unsupported':
            return {
                title: 'Unsupported file type',
                description: 'Beaver reads PDFs, EPUBs and web snapshots.',
            };
        case 'ocr_failed':
            return {
                title: 'OCR failed',
                description: 'Text recognition did not succeed for these scans.',
            };
        case 'ocr_unavailable':
            return {
                title: 'OCR temporarily unavailable',
                description: 'Cloud text recognition is not accepting work right now. Beaver will retry automatically, or you can retry now.',
            };
        case 'ocr_page_cap':
            return {
                title: 'Exceeds the OCR page limit',
                description: 'These scans exceeded the OCR page limit and will not be retried automatically. Retry after the limit or source changes.',
            };
        case 'index_failed':
            return {
                title: 'Not added to the search index',
                description: 'These files were read but could not be uploaded to the cloud search index.',
            };
        case 'extract_failed':
        default:
            return {
                title: 'Could not extract text',
                description: 'Beaver ran into an error while reading these files.',
            };
    }
}

/**
 * One page of an issue group's attachments, rendered with the shared item-list
 * rows so they look and behave like items anywhere else in Beaver: parent
 * headline, title underneath, click to reveal in Zotero, right-click for the
 * library/open/show-file actions of Zotero's own item menu.
 *
 * Titles are resolved locally per page; this is a render path over persisted
 * ledger rows, so it is deliberately not gated on library exclusion.
 */
const ProcessingIssuePage: React.FC<{
    page: number;
    reason: ProcessingIssueReason;
    hasOcrAccess: boolean;
    hasSearchAccess: boolean;
    issuesUpdatedAt: number | null;
    /** Present only for retryable reasons; renders a per-row retry icon. */
    onRetry?: (refs: AttachmentRef[]) => Promise<void>;
}> = ({ page, reason, hasOcrAccess, hasSearchAccess, issuesUpdatedAt, onRetry }) => {
    const queryKey = `${page}:${reason}:${Number(hasOcrAccess)}:${Number(hasSearchAccess)}`;
    const [result, setResult] = useState<{ queryKey: string; rows: ItemListRow[] } | null>(null);
    const [loadingKey, setLoadingKey] = useState<string | null>(null);
    const [errorKey, setErrorKey] = useState<string | null>(null);
    const rows = result?.queryKey === queryKey ? result.rows : null;
    const pageRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const element = pageRef.current;
        if (!element) return;
        // Reserve the tallest page until the group closes, including loading
        // and the shorter final page, so pagination cannot collapse the scroller.
        element.style.minHeight = `${element.getBoundingClientRect().height}px`;
    }, [rows]);

    useEffect(() => {
        let cancelled = false;
        setLoadingKey(queryKey);
        setErrorKey(null);
        const load = async () => {
            const db = Zotero.Beaver?.db;
            if (!db) throw new Error('db not available');
            const pageItems = await db.getProcessingIssuePage(
                { hasOcrAccess, hasSearchIndexAccess: hasSearchAccess }, reason, page * PAGE_SIZE, PAGE_SIZE,
            );
            if (cancelled) return [];
            return hydrateItemListRows(pageItems.map((item) => ({
                ref: { library_id: item.libraryId, zotero_key: item.zoteroKey },
                headline: 'parent',
            })));
        };
        void load()
            .then((hydrated) => {
                if (!cancelled) {
                    setResult({ queryKey, rows: hydrated });
                    setLoadingKey(null);
                }
            })
            .catch((error) => {
                logger(`ProcessingIssueList: failed to resolve items: ${error}`, 1);
                if (!cancelled) {
                    // A failed background refresh must not replace a page the
                    // user was already reading with an error or loading state.
                    setErrorKey(queryKey);
                    setLoadingKey(null);
                }
            });
        return () => { cancelled = true; };
    }, [page, reason, hasOcrAccess, hasSearchAccess, issuesUpdatedAt, queryKey]);

    return (
        <div ref={pageRef} aria-busy={rows === null || loadingKey === queryKey} style={{ overflowAnchor: 'none' }}>
            {rows === null && errorKey === queryKey ? <div className="p-2 text-sm font-color-tertiary">Could not load files. Beaver will try again shortly.</div> : rows === null
                ? <div className="p-2 text-sm font-color-tertiary">Loading…</div>
                : <ItemListResultView
                    view={{ view_type: 'item_list', tool_name: 'background_processing', items: rows }}
                    rowAction={onRetry && ((row) => (
                        <IconButton
                            icon={SyncIcon}
                            variant="ghost-secondary"
                            className="scale-11 mr-1"
                            ariaLabel={`Retry ${row.display_name}`}
                            title="Retry"
                            onClick={(event) => {
                                event.stopPropagation();
                                void onRetry([{ libraryId: row.library_id, zoteroKey: row.zotero_key }]);
                            }}
                        />
                    ))}
                />}
        </div>
    );
};

/**
 * A collapsible group of attachments that share one reason for not being
 * processed. The header carries the reason's title, count and explanation;
 * expanding it pages through the affected files. Retryable reasons get a
 * group-level "Retry all" and a per-row retry; `onRetry` receives the ledger
 * refs to requeue, or `null` for the whole group.
 */
export const ProcessingIssueGroupRow: React.FC<{
    group: ProcessingIssueSummary;
    hasOcrAccess: boolean;
    ocrOnRead: OcrOnReadState;
    /** The account's OCR page limit; null without OCR access. */
    ocrMaxPages?: number | null;
    hasSearchAccess: boolean;
    issuesUpdatedAt: number | null;
    hasBorder?: boolean;
    onRetry?: (reason: ProcessingIssueReason, refs: AttachmentRef[] | null) => Promise<void>;
}> = ({ group, hasOcrAccess, ocrOnRead, ocrMaxPages = null, hasSearchAccess, issuesUpdatedAt, hasBorder = false, onRetry }) => {
    const [open, setOpen] = useState(false);
    const [page, setPage] = useState(0);
    const [retrying, setRetrying] = useState(false);
    const copy = reasonCopy(group.reason, ocrOnRead, ocrMaxPages);
    const retryable = Boolean(onRetry) && isRetryableProcessingIssue(group.reason);
    const retry = async (refs: AttachmentRef[] | null) => {
        if (!onRetry || retrying) return;
        setRetrying(true);
        try {
            await onRetry(group.reason, refs);
        } finally {
            setRetrying(false);
        }
    };
    const pageCount = Math.max(1, Math.ceil(group.count / PAGE_SIZE));
    const safePage = Math.min(page, pageCount - 1);
    const first = safePage * PAGE_SIZE + 1;
    const last = Math.min(group.count, (safePage + 1) * PAGE_SIZE);
    const headerId = React.useId();
    const panelId = React.useId();

    return (
        <div className={`display-flex flex-col ${hasBorder ? 'border-top-quinary' : ''}`}>
            <div
                className="display-flex flex-row items-center gap-3 cursor-pointer"
                style={{ padding: '8px 12px', minHeight: '38px' }}
                onClick={(event) => {
                    if ((event.target as HTMLElement).closest('button')) return;
                    setOpen((value) => !value);
                }}
            >
                <button
                    type="button"
                    id={headerId}
                    className="display-flex items-center justify-center flex-shrink-0"
                    style={{ background: 'none', border: 'none', padding: 0, margin: 0, cursor: 'pointer' }}
                    aria-expanded={open}
                    aria-controls={panelId}
                    aria-label={`${open ? 'Hide' : 'Show'} files: ${copy.title}`}
                    onClick={() => setOpen((value) => !value)}
                >
                    <Icon icon={open ? ArrowDownIcon : ArrowRightIcon} className="scale-11 font-color-secondary" />
                </button>
                <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                    <div className="display-flex flex-row items-center gap-2 min-w-0">
                        <span className="font-color-primary text-base font-medium">{copy.title}</span>
                        <span
                            className="text-xs font-color-secondary bg-quinary font-medium flex-shrink-0"
                            style={{ padding: '1px 6px', borderRadius: '8px' }}
                        >
                            {group.count.toLocaleString()}
                        </span>
                    </div>
                    <div className="font-color-secondary text-base">{copy.description}</div>
                </div>
                {copy.plansLink && (
                    <span className="text-xs font-color-secondary px-15 py-05 rounded-md bg-quinary border-quinary flex-shrink-0">
                        Coming soon
                    </span>
                )}
                {retryable && (
                    <Button
                        variant="outline"
                        loading={retrying}
                        disabled={retrying}
                        ariaLabel={`Retry all: ${copy.title}`}
                        onClick={() => void retry(null)}
                    >
                        Retry all
                    </Button>
                )}
            </div>
            {open && (
                <div id={panelId} role="region" aria-labelledby={headerId} className="display-flex flex-col bg-senary">
                    <div style={{ paddingLeft: '28px' }}>
                        <ProcessingIssuePage page={safePage} reason={group.reason}
                            hasOcrAccess={hasOcrAccess} hasSearchAccess={hasSearchAccess} issuesUpdatedAt={issuesUpdatedAt}
                            onRetry={retryable ? (refs) => retry(refs) : undefined} />
                    </div>
                    {pageCount > 1 && (
                        <div
                            className="display-flex flex-row items-center justify-between gap-3 border-top-quinary"
                            style={{ padding: '4px 12px 6px 40px' }}
                        >
                            <span className="text-sm font-color-secondary">
                                {first.toLocaleString()}–{last.toLocaleString()} of {group.count.toLocaleString()}
                            </span>
                            <div className="display-flex flex-row gap-1">
                                <IconButton
                                    variant="ghost"
                                    icon={ArrowLeftIcon}
                                    ariaLabel="Previous page"
                                    disabled={safePage === 0}
                                    onClick={() => setPage(Math.max(0, safePage - 1))}
                                />
                                <IconButton
                                    variant="ghost"
                                    icon={ArrowRightIcon}
                                    ariaLabel="Next page"
                                    disabled={safePage >= pageCount - 1}
                                    onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
                                />
                            </div>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default ProcessingIssueGroupRow;
