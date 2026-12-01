import React, { useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { setToolExpandedAtom, toolExpandedAtom } from '../../../../atoms/messageUIState';
import {
    CancelIcon,
    CheckmarkCircleIcon,
    ExternalLinkIcon,
    PdfIcon,
    RepeatIcon,
    Spinner,
} from '../../../../components/icons/icons';
import { openSource, revealSource } from '../../../../utils/sourceUtils';
import { RunArtifactCard, RunArtifactOpenButton, RunArtifactToggleButton } from '../reviewChanges/RunArtifactCard';
import { ProgressRule } from '../../../../components/tables/FillProgressRule';
import { getPdfsLabel, type PdfRecoveryPaper, type PdfRecoveryPaperRow } from './pdfRecoveryCardModel';
import type { PdfRecoveryCardData } from './usePdfRecoveryCard';

/** An icon button with a tooltip, in the card's actions. */
const CardIconButton: React.FC<{
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    label: string;
    onClick: () => void;
}> = ({ icon, label, onClick }) => (
    <Tooltip content={label} showArrow singleLine>
        <IconButton
            icon={icon}
            variant="ghost-secondary"
            iconClassName="font-color-secondary scale-11"
            onClick={onClick}
            ariaLabel={label}
        />
    </Tooltip>
);

/**
 * One paper under the card: a click selects its item; an added PDF opens; a
 * failed one can be tried again, or its page opened in the browser.
 */
const PaperRow: React.FC<{ row: PdfRecoveryPaperRow; onRetry: () => void }> = ({ row, onRetry }) => {
    const { paper } = row;
    const reveal = () => revealSource({ library_id: paper.libraryId, zotero_key: paper.itemKey });
    const attachmentKey = row.attachmentKey;
    return (
        <RunArtifactCard
            // The paper being downloaded spins.
            icon={row.state === 'downloading' ? (Spinner as unknown as typeof PdfIcon) : PdfIcon}
            quiet
            headline={paper.title}
            condition={row.condition}
            warning={row.warning}
            onActivate={reveal}
            activateLabel={`Show ${paper.title} in the library`}
            actions={
                row.state === 'added' && attachmentKey ? (
                    <RunArtifactOpenButton
                        label="Open PDF"
                        onClick={() => void openSource({ library_id: paper.libraryId, zotero_key: attachmentKey })}
                    />
                ) : row.state === 'failed' && (row.retry || paper.pageUrl) ? (
                    <>
                        {row.retry && <CardIconButton icon={RepeatIcon} label="Try again" onClick={onRetry} />}
                        {paper.pageUrl && (
                            <CardIconButton icon={ExternalLinkIcon} label="Open in browser" onClick={() => Zotero.launchURL(paper.pageUrl!)} />
                        )}
                    </>
                ) : undefined
            }
        />
    );
};

/**
 * The PDFs an answer's imports are missing only because a site asked a
 * person for a check, as one card under the answer's items: Get PDFs opens
 * the check in a window, then the PDFs download in the background, then the
 * card is a receipt of what was added. Papers from several sites share the
 * card; their checks come one window at a time. See `pdfRecoveryCardModel`
 * for its states and `usePdfRecoveryCard` for when it shows.
 */
export const PdfRecoveryCard: React.FC<{ data: PdfRecoveryCardData }> = ({ data }) => {
    const { model, cardKey } = data;
    const expansionKey = `pdf-recovery:${cardKey}`;
    const stored = useAtomValue(useMemo(() => toolExpandedAtom(expansionKey), [expansionKey]));
    const setExpanded = useSetAtom(setToolExpandedAtom);
    // The papers unfold only when the user asks; nothing the card does changes that.
    const expanded = stored ?? false;
    const toggle = () => setExpanded({ key: expansionKey, expanded: !expanded });
    const recovery = () => Zotero.Beaver.pdfRecovery;
    const fetchPdfs = (papers: PdfRecoveryPaper[]) => recovery()?.start(cardKey, papers);

    const checking = model.state === 'checking';
    const actions = checking ? (
        <>
            <RunArtifactOpenButton label="Show window, which closes when you're done" onClick={() => recovery()?.focus(cardKey)} />
            <CardIconButton icon={CancelIcon} label="Cancel check" onClick={() => recovery()?.cancel(cardKey)} />
            <RunArtifactToggleButton expanded={expanded} onClick={toggle} />
        </>
    ) : (
        <>
            {model.button && model.fetch && (
                <Button variant="outline" onClick={() => fetchPdfs(model.fetch!)} className="flex-none whitespace-nowrap">
                    {model.button === 'get' ? getPdfsLabel(model.fetch.length) : 'Try again'}
                </Button>
            )}
            <RunArtifactToggleButton expanded={expanded} onClick={toggle} />
        </>
    );

    return (
        <div className="border-card rounded-card bg-senary overflow-hidden display-flex flex-col min-w-0">
            <RunArtifactCard
                icon={model.state === 'done' && !model.warning ? CheckmarkCircleIcon : PdfIcon}
                quiet
                headline={model.headline}
                condition={model.condition}
                warning={model.warning}
                onActivate={toggle}
                activateLabel={`${expanded ? 'Hide' : 'Show'} the papers`}
                expanded={expanded}
                top={model.progress ? (
                    <ProgressRule {...model.progress} label={`${model.progress.done} of ${model.progress.total} papers done`} />
                ) : undefined}
                actions={actions}
            >
                {expanded ? model.rows.map((row) => (
                    <PaperRow key={`${row.paper.libraryId}-${row.paper.itemKey}`} row={row} onRetry={() => fetchPdfs([row.paper])} />
                )) : null}
            </RunArtifactCard>
        </div>
    );
};

export default PdfRecoveryCard;
