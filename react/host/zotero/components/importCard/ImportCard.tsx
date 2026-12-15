import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';
import { logger } from '@beaver/agent-core/platform/logger';
import { webPageDetails, type ExternalReference } from '@beaver/agent-core/types/externalReferences';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { DocumentValidationIcon, Icon, PlusSignIcon, RepeatIcon, TagIcon } from '../../../../components/icons/icons';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { formatExternalAuthorYear } from '@beaver/agent-core/citations/externalReferences';
import { revealSource } from '../../../../utils/sourceUtils';
import { UNCONFIRMED_FALLBACK_MESSAGE } from '../agentActionViewHelpers';
import { ToolDisplayFooter } from '../../../../components/messages/ToolDisplayFooter';
import { setToolExpandedAtom, toolExpandedAtom } from '../../../../atoms/messageUIState';
import { captureImportTarget } from '../../../../utils/importItemActions';
import {
    isImportItemAgentAction,
    type ItemCreatingAgentAction,
} from '../../../../agents/agentActions';
import {
    actionInSession,
    agentActionsInProgressAtom,
    applyAgentActionsAtom,
    linkExistingItemAtom,
    rejectAgentActionsAtom,
    selectAppliedItem,
    undoAgentActionsAtom,
} from '../../agentActionExecution';
import { holdShownSession } from '../../../../runtime/windowRunSession';
import AgentActionItemButtons from '../AgentActionItemButtons';
import { DestinationBar, destinationLabel, destinationOf, type Destination } from '../ImportItemsPreview';
import { RunArtifactCard, RunArtifactToggleButton } from '../reviewChanges/RunArtifactCard';
import { importCardLine, paperPdfStates, type PdfRecoveryPaper } from '../pdfRecovery/pdfRecoveryCardModel';
import { usePdfRecoveryCard, useRecoveryPapers } from '../pdfRecovery/usePdfRecoveryCard';
import { CITATIONS_TOOLCALL_ID, importCardHeading, importStatus, rowPdfView, type RowPdfView } from './importCardRows';
import { ImportLibraryPrompt } from './ImportLibraryPrompt';
import { ImportPdfTray } from './ImportPdfTray';
import { ImportRowPdf } from './ImportRowPdf';
import { usePdfHistory } from './usePdfHistory';
import { pdfStateKey, useCurrentImports } from './useCurrentImports';

/**
 * A cited work's import from an older client (`create_item`). One whose work
 * was already in the library was acknowledged with the user's own item, which
 * its record cannot tell from an item it created: it offers no undo, which
 * would erase that item.
 */
const isLegacyCitation = (action: ItemCreatingAgentAction): boolean => (
    !isImportItemAgentAction(action) && action.toolcall_id === CITATIONS_TOOLCALL_ID
);

/**
 * Where a tool call's import writes, when it names a place (a library, a
 * collection or tags), with a key to tell two places apart. Cited works name
 * none: they go where the user is at the click.
 */
function namedDestination(action: ItemCreatingAgentAction): { key: string; destination: Destination } | null {
    if (!isImportItemAgentAction(action) || action.toolcall_id === CITATIONS_TOOLCALL_ID) return null;
    const data = action.proposed_data;
    const destination = destinationOf(data);
    if (!destination) return null;
    return { key: JSON.stringify([data.library_ref ?? data.library_id ?? null, data.collection_keys ?? [], data.tags ?? []]), destination };
}

/**
 * Get these papers' PDFs, in the job keyed by the card: one window for the
 * checks of all their sites, then the PDFs download in the background (or,
 * for a site that blocks that, in the window).
 */
function fetchRecoveryPdfs(cardKey: string, papers: PdfRecoveryPaper[]): void {
    Zotero.Beaver.pdfRecovery?.start(cardKey, papers, 'import-card');
}

const ImportTags: React.FC<{ tags: string[]; shared?: boolean }> = ({ tags, shared }) => (
    <div className="import-card-tags" role="group" aria-label="Tags">
        <Icon icon={TagIcon} aria-hidden />
        <span dir="auto">
            {shared && <strong>Shared tags </strong>}
            {tags.map((tag) => tag.includes(',') ? `“${tag}”` : tag).join(', ')}
        </span>
    </div>
);

interface ImportRowProps {
    action: ItemCreatingAgentAction;
    reference: ExternalReference;
    isBusy: boolean;
    libraryItem: ZoteroItemReference | null;
    pdf: RowPdfView | null;
    inBatch: boolean;
    vpn: boolean;
    needsSignIn: boolean;
    /** Where this row writes, when the card does not show one place for all rows. */
    destination?: Destination;
    cardKey: string;
    onImport: (action: ItemCreatingAgentAction) => void;
    onSkip: (action: ItemCreatingAgentAction) => void;
    onUndo?: (action: ItemCreatingAgentAction) => void;
    unavailable: boolean;
    onRecheck?: () => void;
}

/** One item: its reference, PDF status and item controls. */
const ImportRow: React.FC<ImportRowProps> = ({ action, reference, isBusy, libraryItem, pdf, inBatch, vpn, needsSignIn, destination, cardKey, onImport, onSkip, onUndo, unavailable, onRecheck }) => {
    const { openItemMenu, itemMenu } = useItemContextMenu();
    const title = reference.title || 'Untitled item';
    const page = webPageDetails(reference);
    const publication = reference.journal?.name || reference.venue || page?.site_name || page?.site;
    const authorYear = formatExternalAuthorYear(reference);
    const status = importStatus(action);
    // Keep an explicit retry in the menu when a previous attempt points to the article.
    const batchPaper = inBatch && pdf?.kind === 'article' ? pdf.paper : null;

    return (
        <div className="import-card-item" onContextMenu={libraryItem ? (event) => openItemMenu(libraryItem, event) : undefined}>
            {itemMenu}
            {destination && <DestinationBar destination={destination} compact />}
            {libraryItem ? (
                <button
                    type="button"
                    className="import-item-title"
                    dir="auto"
                    title="Reveal in Zotero"
                    aria-label={`Reveal in Zotero · ${title}`}
                    disabled={isBusy}
                    onClick={() => revealSource(libraryItem)}
                >
                    {title}
                </button>
            ) : <span className="import-item-title" dir="auto">{title}</span>}
            <AgentActionItemButtons
                action={action}
                libraryItem={libraryItem}
                item={reference}
                onFetchPdf={batchPaper ? () => fetchRecoveryPdfs(cardKey, [batchPaper]) : undefined}
                isBusy={isBusy}
                unavailable={unavailable}
                onApply={() => !isBusy && onImport(action)}
                onReject={() => !isBusy && onSkip(action)}
                onUndo={onUndo && (() => !isBusy && onUndo(action))}
            />
            {(authorYear || publication) && (
                <div className="import-item-citation" dir="auto">
                    {authorYear}
                    {authorYear && publication && ', '}
                    {publication && <i>{publication}</i>}
                </div>
            )}
            {status === 'unconfirmed' && (
                <Tooltip content={action.error_message || UNCONFIRMED_FALLBACK_MESSAGE}>
                    <span className="font-color-orange text-sm">Not confirmed</span>
                </Tooltip>
            )}
            <ImportRowPdf
                view={pdf}
                onRecheck={onRecheck}
                fallback={!libraryItem && (status === 'pending' || status === 'failed') ? 'PDF not checked' : undefined}
                vpn={vpn}
                needsSignIn={needsSignIn}
                onFetch={(view) => fetchRecoveryPdfs(cardKey, [view.paper])}
            />
            {!!destination?.tags.length && <ImportTags tags={destination.tags} />}
        </div>
    );
};

/**
 * A skipped item, under the card's Skipped heading: its title, and Import to
 * add it after all (to the place it names, when the card has no one bar for all).
 */
const SkippedRow: React.FC<{ title: string; destination?: Destination; isBusy: boolean; onImport: () => void }> = ({
    title,
    destination,
    isBusy,
    onImport,
}) => (
    <div className="import-card-skipped-row">
        <span className="import-card-skipped-title truncate" title={title} dir="auto">{title}</span>
        <Tooltip content={destination ? `Import to ${destinationLabel(destination, true)}` : 'Import'}>
            <IconButton
                variant="surface-light"
                icon={PlusSignIcon}
                className="font-color-secondary"
                iconClassName="scale-90"
                onClick={() => !isBusy && onImport()}
                ariaLabel={destination ? `Import ${title} to ${destinationLabel(destination)}` : `Import ${title}`}
                loading={isBusy}
                disabled={isBusy}
                style={{ padding: '2px' }}
            />
        </Tooltip>
    </div>
);

interface ImportCardProps {
    /** The answer's first run id: keys the card's expansion and its PDF job. */
    cardKey: string;
    /** From `useImportActions`, in the card's order. */
    actions: ItemCreatingAgentAction[];
}

/**
 * Every item one answer imports, whichever way: the items its `create_items`
 * calls proposed or added, and the cited works it offers. Imports from all
 * of the answer's runs share the card; each write goes through the shared
 * executor under its own run. The card imports; the PDFs a site's check
 * kept from the imported items share a tray below the header
 * (`ImportPdfTray`), and each row of the open card one PDF element
 * (`rowPdfView`).
 *
 * Rows keep the order they had when the card mounted (to decide first, then
 * imported), so a row does not move under the click that settles it; items
 * that arrive later join at the end. Skipped items are the exception: they
 * sit under a Skipped heading at the end, one line each, and return to their
 * place when imported after all.
 */
export const ImportCard: React.FC<ImportCardProps> = ({ cardKey, actions }) => {
    // The actions an operation is writing, from this window or another one.
    const inFlight = useAtomValue(agentActionsInProgressAtom);
    const applyAgentActions = useSetAtom(applyAgentActionsAtom);
    const undoAgentActions = useSetAtom(undoAgentActionsAtom);
    const rejectAgentActions = useSetAtom(rejectAgentActionsAtom);
    const [importing, setImporting] = useState(0);

    const expansionKey = `imports:${cardKey}`;
    const expanded = useAtomValue(useMemo(() => toolExpandedAtom(expansionKey), [expansionKey])) ?? false;
    const setExpanded = useSetAtom(setToolExpandedAtom);
    const toggle = () => setExpanded({ key: expansionKey, expanded: !expanded });

    const { counts, referenceFor, items, unavailable, checking, verifying, retryable, recheck, toDecide, failed, importedPdfs } = useCurrentImports(actions, true);
    const pdfRecovery = usePdfRecoveryCard(cardKey, useRecoveryPapers(actions, importedPdfs, { libraryProspects: true }));
    const history = usePdfHistory(actions, expanded ? importedPdfs?.byItem : undefined, pdfRecovery?.libraryConfigId);

    // Only a pending legacy citation can adopt an existing item. The
    // session records it as linked so undo can never erase the user's copy.
    const linkExistingItem = useSetAtom(linkExistingItemAtom);
    const acknowledged = useRef(new Set<string>());
    useEffect(() => {
        if (!expanded) return;
        for (const action of actions) {
            if (action.status !== 'pending' || !isLegacyCitation(action) || acknowledged.current.has(action.id)) continue;
            const item = items.get(action.id);
            if (!item) continue;
            acknowledged.current.add(action.id);
            void linkExistingItem({ action, runId: action.run_id, item });
        }
    }, [expanded, actions, items, linkExistingItem]);

    // The order rows had when first seen; see the component's doc.
    const order = useRef(new Map<string, number>());
    for (const action of actions) {
        if (!order.current.has(action.id)) order.current.set(action.id, order.current.size);
    }
    const orderedActions = useMemo(
        () => [...actions].sort((a, b) => order.current.get(a.id)! - order.current.get(b.id)!),
        [actions],
    );

    // Skipped items leave the list for the Skipped section at its end, and
    // come back to their place when imported after all.
    const isSkipped = (action: ItemCreatingAgentAction) => importStatus(action) === 'skipped'
        && !items.has(action.id) && !unavailable.has(action.id);
    const listedActions = orderedActions.filter((action) => !isSkipped(action));
    const skippedActions = orderedActions.filter(isSkipped);

    // Show a common destination once for multiple rows or a lone skipped
    // item. A single listed paper keeps its destination and tags in its row.
    const destinations = new Map(orderedActions.map((action) => [action.id, namedDestination(action)]));
    const named = [...destinations.values()];
    const sharedDestination = (named.length > 1 || skippedActions.length > 0)
        && named.every((entry) => entry && entry.key === named[0]?.key)
        ? named[0]!.destination
        : null;

    const recovery = pdfRecovery?.model ?? null;
    const heading = importCardHeading(counts, { importing, checking, pdfs: importedPdfs?.summary });
    const pdfStates = useMemo(() => paperPdfStates(recovery), [recovery]);
    const line = importCardLine(recovery, pdfRecovery?.connectLibrary ?? 0, pdfRecovery?.linkDisabled);
    const libraryName = pdfRecovery?.libraryName;
    const batch = new Set(line === 'tray' && recovery?.button
        ? recovery.fetch?.map((paper) => `${paper.libraryId}-${paper.itemKey}`) : []);
    const tray = line === 'tray' && recovery?.text && pdfRecovery && !(expanded && recovery.detailsOnly)
        ? <ImportPdfTray cardKey={pdfRecovery.cardKey} model={recovery} />
        : line === 'connect' && pdfRecovery
            ? <ImportLibraryPrompt
                count={pdfRecovery.connectLibrary}
                linkDisabled={pdfRecovery.linkDisabled}
            />
            : null;
    const busy = importing > 0;

    /**
     * Import these items as operations of the chat's run session, each tool
     * call's under its own run (an apply acknowledges per run, and per action
     * type). The session marks a work found already in the library, so
     * citations to it reveal it; a single import is selected in the library.
     *
     * The chat, the destination (for imports that name no library) and the
     * account are taken at the click: a later group goes to the same chat and
     * place as the first, and none starts under another account. An item
     * skipped elsewhere while an earlier group was importing is left out.
     */
    const importItems = useCallback(async (toImport: ItemCreatingAgentAction[]) => {
        if (toImport.length === 0 || busy) return;
        setImporting(toImport.length);
        const generation = Zotero.Beaver.account?.getGeneration();
        const groups = new Map<string, ItemCreatingAgentAction[]>();
        for (const action of toImport) {
            const key = `${action.run_id}:${action.action_type}:${isLegacyCitation(action)}`;
            groups.set(key, [...(groups.get(key) ?? []), action]);
        }
        // Before any await: the window may show another chat meanwhile, and
        // the session must last until the last group is written.
        const { port: chat, release } = holdShownSession();
        try {
            const target = await captureImportTarget();
            const applied: string[] = [];
            for (const clicked of groups.values()) {
                if (Zotero.Beaver.account?.getGeneration() !== generation) break;
                const group = clicked
                    .map((action) => (actionInSession(chat, action.id) ?? action) as ItemCreatingAgentAction)
                    .filter((action, index) => action.status === clicked[index].status
                        || (action.status !== 'rejected' && action.status !== 'undone'));
                if (group.length === 0) continue;
                // Only cited works follow the user's view: a tool call's create_item names its library.
                const usesTarget = isImportItemAgentAction(group[0]) || isLegacyCitation(group[0]);
                const runId = group[0].run_id;
                const result = await applyAgentActions({
                    actions: group,
                    runId,
                    chat,
                    importTarget: usesTarget ? target : null,
                });
                applied.push(...result.applied);
            }
            if (applied.length === 1) await selectAppliedItem(chat, applied[0]);
        } catch (error) {
            logger(`ImportCard: import failed: ${error}`, 1);
        } finally {
            release();
            setImporting(0);
        }
    }, [applyAgentActions, busy]);

    const skip = useCallback((toSkip: ItemCreatingAgentAction[]) => {
        rejectAgentActions({ actions: toSkip.filter((action) => action.status === 'pending') });
    }, [rejectAgentActions]);

    const undo = useCallback((action: ItemCreatingAgentAction) => {
        void undoAgentActions({ actions: [action] }).catch((error) => {
            logger(`ImportCard: undo failed: ${error}`, 1);
        });
    }, [undoAgentActions]);

    // The card's one button: what is left to import. PDFs have the tray.
    const hasImportAction = toDecide.length > 0 || failed.length > 0;
    const headerActions = (
        <>
            {hasImportAction && (
                <Button
                    variant="outline"
                    rightIcon={toDecide.length > 0 ? PlusSignIcon : RepeatIcon}
                    ariaLabel={toDecide.length > 0
                        ? `Import ${toDecide.length + failed.length} ${toDecide.length + failed.length === 1 ? 'item' : 'items'}`
                        : 'Try again'}
                    onClick={() => void importItems([...toDecide, ...failed])}
                    disabled={busy}
                    className="flex-none whitespace-nowrap"
                >
                    {toDecide.length > 0 ? 'Import' : 'Try again'}
                </Button>
            )}
            <RunArtifactToggleButton expanded={expanded} onClick={toggle} />
        </>
    );

    // The border encloses just the summary when collapsed, and the entire
    // list when expanded. Keep the tray mounted between the two.
    const frame = 'border-card rounded-card overflow-hidden';
    return (
        <div className="import-card-dock" data-has-import={hasImportAction || undefined}>
            <div className={expanded ? frame : 'import-card-closed'}>
                <div className={expanded ? 'bg-senary' : `bg-senary ${frame}`}>
                    <RunArtifactCard
                        icon={busy ? (Spinner as unknown as typeof DocumentValidationIcon) : DocumentValidationIcon}
                        headline={heading.headline}
                        condition={heading.condition}
                        warning={heading.warning}
                        onActivate={toggle}
                        activateLabel={`${expanded ? 'Hide' : 'Show'} the items`}
                        expanded={expanded}
                        actions={headerActions}
                    />
                </div>
                {tray}
                {expanded && (
                    <div className="import-card-list display-flex flex-col border-top-quinary">
                        {sharedDestination && (
                            <div className="px-3 pt-2">
                                <DestinationBar destination={sharedDestination} compact />
                            </div>
                        )}
                        {listedActions.map((action) => {
                            const libraryItem = items.get(action.id) ?? null;
                            const reason = unavailable.get(action.id);
                            const checkingItem = verifying.has(action.id);
                            const key = pdfStateKey(libraryItem);
                            const reference = referenceFor(action);
                            const pdf = key ? importedPdfs?.byItem.get(key) : undefined;
                            return (
                                <ImportRow
                                    key={action.id}
                                    action={action}
                                    reference={reference}
                                    libraryItem={libraryItem}
                                    unavailable={!!reason}
                                    onRecheck={retryable.has(action.id) || pdf?.problem ? () => recheck(action) : undefined}
                                    // Every row waits while the card imports, so none is
                                    // decided under a batch still to reach it.
                                    isBusy={busy || checkingItem || inFlight.has(action.id)}
                                    inBatch={!!key && batch.has(key)}
                                    vpn={!!pdfRecovery?.vpn}
                                    needsSignIn={!!pdfRecovery?.needsSignIn}
                                    pdf={libraryItem && !pdf ? { kind: 'status', label: 'Checking PDF…', busy: true }
                                        : reason ? { kind: 'status', label: reason, busy: checkingItem } : rowPdfView({
                                        recovery: key ? pdfStates.get(key) : undefined,
                                        library: pdf,
                                        history: history?.get(action.id),
                                        needsSignIn: pdfRecovery?.needsSignIn,
                                        onlineUrl: reference.open_access_url,
                                        libraryName,
                                    })}
                                    destination={sharedDestination ? undefined : destinations.get(action.id)?.destination}
                                    cardKey={cardKey}
                                    onImport={(row) => void importItems([row])}
                                    onSkip={(row) => skip([row])}
                                    onUndo={!libraryItem || isLegacyCitation(action) ? undefined : undo}
                                />
                            );
                        })}
                        {!!sharedDestination?.tags.length && (
                            <ImportTags tags={sharedDestination.tags} shared={actions.length > 1} />
                        )}
                        {skippedActions.length > 0 && (
                            <>
                                {/* With nothing else listed, the headline already says it. */}
                                {listedActions.length > 0 && <div className="import-card-section">Skipped</div>}
                                {skippedActions.map((action) => (
                                    <SkippedRow
                                        key={action.id}
                                        title={referenceFor(action).title || 'Untitled'}
                                        destination={sharedDestination ? undefined : destinations.get(action.id)?.destination}
                                        isBusy={busy || inFlight.has(action.id)}
                                        onImport={() => void importItems([action])}
                                    />
                                ))}
                            </>
                        )}
                        {actions.length > 3 && <ToolDisplayFooter toggleContent={toggle} />}
                    </div>
                )}
            </div>
        </div>
    );
};

export default ImportCard;
