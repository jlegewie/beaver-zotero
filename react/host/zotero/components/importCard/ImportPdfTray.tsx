import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { DownloadIcon } from '@beaver/agent-ui/icons';
import { RepeatIcon } from '../../../../components/icons/icons';
import { RunArtifactOpenButton } from '../reviewChanges/RunArtifactCard';
import { getPdfsLabel, signInLabel, type PdfRecoveryCardModel } from '../pdfRecovery/pdfRecoveryCardModel';

/**
 * The tray under a collapsed import card: the PDFs a site's check blocked, or
 * that the user's university library may have, one line and one button. Get
 * PDF(s) (or Sign in to get PDF(s)) starts the job keyed by the card; while its window is
 * up, ↗ brings it forward (closing that window ends the check or the
 * sign-in); downloads draw their progress along the bottom edge.
 */
export const ImportPdfTray: React.FC<{ cardKey: string; model: PdfRecoveryCardModel }> = ({ cardKey, model }) => {
    if (!model.text) return null;
    const recovery = () => Zotero.Beaver.pdfRecovery;
    const fetch = model.button ? model.fetch ?? [] : [];
    const progress = model.progress && model.progress.total > 0 ? model.progress.done / model.progress.total : null;
    return (
        <div className="import-card-tray">
            <span className="import-card-tray-text" role="status">{model.text}</span>
            {model.state === 'checking' && (
                <RunArtifactOpenButton label="Show window" onClick={() => recovery()?.focus(cardKey)} />
            )}
            {fetch.length > 0 && (
                <Button
                    variant="outline"
                    rightIcon={model.button === 'retry' ? RepeatIcon : DownloadIcon}
                    onClick={() => recovery()?.start(cardKey, fetch)}
                    className="flex-none whitespace-nowrap"
                >
                    {model.button === 'get' ? getPdfsLabel(fetch.length) : model.button === 'sign_in' ? signInLabel(fetch.length) : 'Try again'}
                </Button>
            )}
            {progress !== null && (
                <span
                    className="import-card-tray-progress"
                    style={{ width: `${Math.round(progress * 100)}%` }}
                    aria-label={`${model.progress!.done} of ${model.progress!.total} PDFs done`}
                />
            )}
        </div>
    );
};
