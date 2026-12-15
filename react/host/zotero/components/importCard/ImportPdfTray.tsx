import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { DownloadIcon } from '@beaver/agent-ui/icons';
import { RepeatIcon } from '../../../../components/icons/icons';
import { getPdfsLabel, signInLabel, type PdfRecoveryCardModel } from '../pdfRecovery/pdfRecoveryCardModel';

/**
 * The tray below the import header: the PDFs a site's check blocked, or
 * that the user's university library may have. Get
 * PDF(s) (or Sign in for PDF(s)) starts the job keyed by the card; while its window is
 * up, Show window brings it forward (closing that window ends the check or the
 * sign-in); downloads draw their progress along the bottom edge.
 */
export const ImportPdfTray: React.FC<{
    cardKey: string;
    model: PdfRecoveryCardModel;
}> = ({ cardKey, model }) => {
    if (!model.text) return null;
    const recovery = () => Zotero.Beaver.pdfRecovery;
    const fetch = model.button ? model.fetch ?? [] : [];
    const label = model.button === 'get' ? getPdfsLabel(fetch.length)
        : model.button === 'sign_in' ? signInLabel(fetch.length)
        : 'Try again';
    const progress = model.progress && model.progress.total > 0 ? model.progress.done / model.progress.total : null;
    return (
        <div className="import-card-tray" style={model.limitNotice ? { flexWrap: 'wrap' } : undefined}>
            {model.limitNotice && (
                <span className="import-card-tray-text" style={{ flexBasis: '100%' }} role="status">
                    {model.limitNotice}
                </span>
            )}
            <span className="import-card-tray-text" role="status">
                {model.text}
            </span>
            {model.state === 'checking' && (
                <Button variant="outline" onClick={() => recovery()?.focus(cardKey)} className="flex-none whitespace-nowrap">
                    Show window
                </Button>
            )}
            {fetch.length > 0 && (
                <Button
                    variant="outline"
                    rightIcon={model.button === 'retry' ? RepeatIcon : model.button === 'get' ? DownloadIcon : undefined}
                    onClick={() => recovery()?.start(cardKey, fetch, 'import-card')}
                    className="flex-none whitespace-nowrap"
                >
                    {label}
                </Button>
            )}
            {progress !== null && (
                <span
                    className="import-card-tray-progress"
                    style={{ width: `${Math.round(progress * 100)}%` }}
                    aria-label={`${model.progress!.done} of ${model.progress!.total} papers checked`}
                />
            )}
        </div>
    );
};
