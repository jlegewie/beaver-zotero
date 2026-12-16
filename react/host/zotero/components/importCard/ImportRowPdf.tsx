import React, { useEffect, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, PdfIcon, Spinner, CheckmarkCircleSolidIcon, AlertCircleIcon, ArrowUpRightIcon, DownloadIcon, RepeatIcon } from '@beaver/agent-ui/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import { viewAttachment } from '../../../../runtime/navigation';
import { itemDoi, itemPageUrl } from '../../../../../src/services/pdfRecovery/itemPage';
import type { PdfRecoveryPaper } from '../pdfRecovery/pdfRecoveryCardModel';
import { rowPdfStatus, type RowPdfView } from './importCardRows';

/** Open the paper's article through the library in the user's default browser. */
async function openLibraryArticle(paper: PdfRecoveryPaper): Promise<boolean> {
    try {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(paper.libraryId, paper.itemKey);
        if (!item || item.deleted) return false;
        await item.loadDataType('itemData');
        // A refused or misdirected library link would just send the reader back to the same page.
        const { outcome, detail } = paper.library ?? {};
        const direct = outcome === 'sign_in_failed' || detail === 'not_provided' || detail === 'not_article'
            || detail === 'other_article' || detail === 'off_publisher' || detail === 'publisher_page' || detail === 'no_direct_link' || detail === 'not_set_up' || detail === 'sign_in_refused';
        const doi = itemDoi(item);
        if (!doi) return false;
        const url = direct ? itemPageUrl(item) : await Zotero.Beaver.pdfRecovery?.library?.articleLink(doi, outcome);
        if (!url) return false;
        Zotero.launchURL(url);
        return true;
    } catch (error) {
        logger(`ImportRowPdf: could not open the article: ${error instanceof Error ? error.name : 'error'}`, 2);
        return false;
    }
}

interface ImportRowPdfProps {
    view: RowPdfView | null;
    fallback?: string;
    onRecheck?: () => void;
    vpn: boolean;
    needsSignIn: boolean;
    onFetch: (view: Extract<RowPdfView, { kind: 'get' | 'retry' }>) => void;
}

/** One stable status line per paper. The action keeps its space even while unavailable. */
export const ImportRowPdf: React.FC<ImportRowPdfProps> = ({ view, fallback, onRecheck, vpn, needsSignIn, onFetch }) => {
    const [article, setArticle] = useState<{ state: 'opening' | 'failed' } | null>(null);
    const articleKey = view?.kind === 'article' ? `${view.paper.libraryId}-${view.paper.itemKey}-${view.label}` : null;
    useEffect(() => setArticle(null), [articleKey]);
    const { status, action: label, description } = rowPdfStatus(view, vpn, needsSignIn);
    const action = onRecheck ? 'Check again' : label;
    const opening = view?.kind === 'article' && article?.state === 'opening';
    const text = !view && fallback ? fallback
        : opening ? 'Opening article…'
        : view?.kind === 'article' && article?.state === 'failed' ? 'Couldn’t open article' : status;
    const tooltip = view?.kind === 'article' ? 'Open article in your browser' : description;
    const activate = async () => {
        if (onRecheck) return onRecheck();
        switch (view?.kind) {
            case 'open': return viewAttachment(view.attachmentId);
            case 'online': return Zotero.launchURL(view.url);
            case 'get':
            case 'retry': return onFetch(view);
            case 'article': {
                const request = { state: 'opening' } as const;
                setArticle(request);
                const opened = await openLibraryArticle(view.paper);
                setArticle((current) => current !== request ? current : opened ? null : { state: 'failed' });
            }
        }
    };
    const statusIcon = opening || (view?.kind === 'status' && view.busy) ? Spinner
        : view?.kind === 'open' ? CheckmarkCircleSolidIcon
        : onRecheck || view?.kind === 'article' || view?.kind === 'retry' ? AlertCircleIcon : PdfIcon;
    const actionIcon = action === 'Sign in' ? undefined : action === 'Try again' || onRecheck ? RepeatIcon
        : action === 'Find PDF' || view?.kind === 'get' ? DownloadIcon : ArrowUpRightIcon;
    return (
        <div className="import-row-pdf" data-kind={view?.kind}>
            <Icon icon={statusIcon} aria-hidden="true" />
            <span role="status" title={description ?? text}>{text}</span>
            <Button
                variant="ghost-secondary"
                rightIcon={actionIcon}
                onClick={() => void activate()}
                disabled={!action || opening}
                ariaLabel={action && description ? `${action} · ${description}` : action}
                title={tooltip}
                style={{ visibility: action ? 'visible' : 'hidden', transition: 'none' }}
            >
                {action}
            </Button>
        </div>
    );
};
