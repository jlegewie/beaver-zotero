import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { DownloadIcon } from '@beaver/agent-ui/icons';
import { Icon, LinkIcon, PdfIcon, RepeatIcon } from '../../../../components/icons/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import { viewAttachment } from '../../../../runtime/navigation';
import { itemDoi } from '../../../../../src/services/pdfRecovery/itemPage';
import type { PdfRecoveryPaper } from '../pdfRecovery/pdfRecoveryCardModel';
import type { RowPdfView } from './importCardRows';

/**
 * Open the paper's article through the library in the user's default browser;
 * its DOI link when the library has no link for it (a university sign-in at a
 * publisher Beaver has no direct link for).
 */
async function openLibraryArticle(paper: PdfRecoveryPaper): Promise<void> {
    try {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(paper.libraryId, paper.itemKey);
        if (!item) return;
        await item.loadDataType('itemData');
        const doi = itemDoi(item);
        const url = doi ? await Zotero.Beaver.pdfRecovery?.library?.articleLink(doi) ?? `https://doi.org/${doi}` : null;
        if (url) Zotero.launchURL(url);
    } catch (error) {
        logger(`ImportRowPdf: could not open the article: ${error}`, 2);
    }
}

type IconComponent = React.ComponentType<React.SVGProps<SVGSVGElement>>;

/** A small labelled button, shaped like the row's other buttons. */
const PdfButton: React.FC<{ icon: IconComponent; label: string; tooltip: string; trailing?: IconComponent; onClick: () => void }> = ({
    icon,
    label,
    tooltip,
    trailing,
    onClick,
}) => (
    <Tooltip content={tooltip} singleLine>
        <Button
            variant="surface-light"
            icon={icon}
            rightIcon={trailing}
            className="font-color-secondary import-row-pdf"
            iconClassName="scale-90"
            style={{ padding: '1px 5px 1px 3px' }}
            onClick={() => onClick()}
            ariaLabel={tooltip}
        >
            {label}
        </Button>
    </Tooltip>
);

/**
 * A row's one PDF element (`rowPdfView`), after the row's details and
 * website buttons: open the PDF, open it online, get it, or try again; grey
 * text while there is nothing to do.
 */
export const ImportRowPdf: React.FC<{ view: RowPdfView | null; onFetch: (view: Extract<RowPdfView, { kind: 'get' | 'retry' }>) => void }> = ({
    view,
    onFetch,
}) => {
    if (!view) return null;
    switch (view.kind) {
        case 'open':
            return <PdfButton icon={PdfIcon} label="PDF" tooltip="Open PDF" onClick={() => viewAttachment(view.attachmentId)} />;
        case 'online':
            return <PdfButton icon={PdfIcon} label="PDF" trailing={LinkIcon} tooltip="Open PDF online" onClick={() => Zotero.launchURL(view.url)} />;
        case 'get':
            return <PdfButton icon={DownloadIcon} label="Get PDF" tooltip={view.tooltip ?? 'Get the PDF'} onClick={() => onFetch(view)} />;
        case 'article':
            return (
                <PdfButton
                    icon={PdfIcon}
                    label="Article"
                    trailing={LinkIcon}
                    tooltip={`${view.label} · Open the article`}
                    onClick={() => void openLibraryArticle(view.paper)}
                />
            );
        case 'retry':
            return <PdfButton icon={RepeatIcon} label="Retry PDF" tooltip="No PDF yet · Try again" onClick={() => onFetch(view)} />;
        case 'status':
            return (
                <span className="import-row-pdf-status">
                    {view.busy ? <Spinner size={10} /> : <Icon icon={PdfIcon} className="scale-90" />}
                    {view.label}
                </span>
            );
    }
};
