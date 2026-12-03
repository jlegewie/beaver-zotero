import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { DownloadIcon } from '@beaver/agent-ui/icons';
import { Icon, LinkIcon, PdfIcon, RepeatIcon } from '../../../../components/icons/icons';
import { viewAttachment } from '../../../../runtime/navigation';
import type { RowPdfView } from './importCardRows';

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
export const ImportRowPdf: React.FC<{ view: RowPdfView | null; onFetch: (view: Extract<RowPdfView, { paper: unknown }>) => void }> = ({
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
            return <PdfButton icon={DownloadIcon} label="Get PDF" tooltip="Get the PDF" onClick={() => onFetch(view)} />;
        case 'retry':
            return <PdfButton icon={RepeatIcon} label="Retry PDF" tooltip="PDF not downloaded · Try again" onClick={() => onFetch(view)} />;
        case 'status':
            return (
                <span className="import-row-pdf-status">
                    {view.busy ? <Spinner size={10} /> : <Icon icon={PdfIcon} className="scale-90" />}
                    {view.label}
                </span>
            );
    }
};
