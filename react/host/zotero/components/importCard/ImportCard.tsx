import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';
import { logger } from '@beaver/agent-core/platform/logger';
import { webPageDetails, type ExternalReference } from '@beaver/agent-core/types/externalReferences';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { CreateItemResultData } from '@beaver/agent-core/types/agentActions/items';
import { DocumentValidationIcon, PlusSignIcon, RepeatIcon } from '../../../../components/icons/icons';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import ReferenceMetadataDisplay from '../../../../components/externalReferences/ReferenceMetadataDisplay';
import { ToolDisplayFooter } from '../../../../components/messages/ToolDisplayFooter';
import { setToolExpandedAtom, toolExpandedAtom } from '../../../../atoms/messageUIState';
import { markExternalReferenceImportedAtom } from '../../../../atoms/externalReferences';
import { useSurfaceWindow } from '../../../../runtime/SurfaceWindowContext';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { captureImportTarget } from '../../../../utils/importItemActions';
import {
    ackAgentActionsAtom,
    isImportItemAgentAction,
    itemActionExternalId,
    threadAgentActionsAtom,
    type ItemCreatingAgentAction,
} from '../../../../agents/agentActions';
import {
    applyAgentActionsAtom,
    getThreadIdForRun,
    inFlightAgentActionIdsAtom,
    rejectAgentActionsAtom,
    undoAgentActionsAtom,
} from '../../agentActionExecution';
import AgentActionItemButtons from '../AgentActionItemButtons';
import { DestinationBar, destinationLabel, destinationOf, type Destination } from '../ImportItemsPreview';
import { RunArtifactCard, RunArtifactToggleButton } from '../reviewChanges/RunArtifactCard';
import { importCardLine, paperPdfStates, type PdfRecoveryPaper } from '../pdfRecovery/pdfRecoveryCardModel';
import type { PdfRecoveryCardData } from '../pdfRecovery/usePdfRecoveryCard';
import { useLibraryAccess } from '../pdfRecovery/useLibraryAccess';
import { CITATIONS_TOOLCALL_ID, countImports, importCardHeading, importStatus, rowPdfView, type RowPdfView } from './importCardRows';
import { ImportLibraryPrompt } from './ImportLibraryPrompt';
import { ImportPdfTray } from './ImportPdfTray';
import { ImportRowPdf } from './ImportRowPdf';
import { useImportReference } from './useImportActions';
import { useImportedPdfs } from './useImportedPdfs';

/** The library item an import stands for: the one it created, or the one that was already there. */
function importedItemRef(action: ItemCreatingAgentAction): ZoteroItemReference | null {
    const status = importStatus(action);
    if (status === 'imported' && action.result_data?.zotero_key) {
        const { library_id, zotero_key, library_ref } = action.result_data;
        return { library_id, zotero_key, library_ref };
    }
    if (status === 'in_library') {
        const existing = action.error_details?.existing_item as ZoteroItemReference | undefined;
        return existing?.zotero_key ? existing : null;
    }
    return null;
}

/** `${libraryId}-${itemKey}` of a library item, as the PDF states are keyed. */
function pdfStateKey(ref: ZoteroItemReference | null): string | null {
    const libraryId = ref ? resolveLibraryRef(ref) : null;
    return ref && libraryId != null ? `${libraryId}-${ref.zotero_key}` : null;
}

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
    Zotero.Beaver.pdfRecovery?.start(cardKey, papers);
}

/** Select an item in the Zotero pane of the window the user works in. */
async function selectInLibrary(ref: ZoteroItemReference): Promise<void> {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.library_id, ref.zotero_key);
    const contextWindow = tryGetWindowRuntime()?.contextWindow;
    const pane = contextWindow && !contextWindow.closed ? contextWindow.ZoteroPane : undefined;
    if (item && pane) pane.selectItem(item.id);
}

interface ImportRowProps {
    action: ItemCreatingAgentAction;
    reference: ExternalReference;
    isBusy: boolean;
    pdf: RowPdfView | null;
    /** Where this row writes, when the card does not show one place for all rows. */
    destination?: Destination;
    cardKey: string;
    onImport: (action: ItemCreatingAgentAction) => void;
    onSkip: (action: ItemCreatingAgentAction) => void;
    onUndo?: (action: ItemCreatingAgentAction) => void;
    onExistingMatch?: (action: ItemCreatingAgentAction, itemRef: ZoteroItemReference) => void;
}

/** One item: its reference and its buttons, its PDF among them. */
const ImportRow: React.FC<ImportRowProps> = ({ action, reference, isBusy, pdf, destination, cardKey, onImport, onSkip, onUndo, onExistingMatch }) => {
    const [hovered, setHovered] = useState(false);
    const { openItemMenu, itemMenu } = useItemContextMenu();
    const libraryItem = importedItemRef(action);
    const dimmed = ['failed', 'unconfirmed'].includes(importStatus(action));
    const handleExistingMatch = useCallback((itemRef: ZoteroItemReference) => onExistingMatch?.(action, itemRef), [action, onExistingMatch]);

    return (
        <div
            className={`px-3 py-2 display-flex flex-col gap-1 rounded-sm transition user-select-none ${hovered ? 'bg-quinary' : ''}`}
            onContextMenu={libraryItem ? (event) => openItemMenu(libraryItem, event) : undefined}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
        >
            {itemMenu}
            <div className={`display-flex flex-col gap-2 min-w-0 ${dimmed ? 'opacity-60' : ''}`}>
                <ReferenceMetadataDisplay
                    title={reference.title}
                    authors={reference.authors}
                    publicationTitle={reference.journal?.name || reference.venue || webPageDetails(reference)?.site_name || webPageDetails(reference)?.site || undefined}
                    year={reference.year}
                />
                {destination && <DestinationBar destination={destination} />}
            </div>
            <AgentActionItemButtons
                action={action}
                item={reference}
                isBusy={isBusy}
                onApply={() => !isBusy && onImport(action)}
                onReject={() => !isBusy && onSkip(action)}
                onUndo={onUndo && (() => !isBusy && onUndo(action))}
                onExistingMatch={onExistingMatch && handleExistingMatch}
                // A tool call names its library: a match elsewhere must not hide its buttons.
                findInLibrary={action.toolcall_id === CITATIONS_TOOLCALL_ID}
                pdf={<ImportRowPdf view={pdf} onFetch={(view) => fetchRecoveryPdfs(cardKey, [view.paper])} />}
            />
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
        <Tooltip content={destination ? `Import to ${destinationLabel(destination)}` : 'Import'} singleLine>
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
    /** The PDFs a site's check kept from the imported items, and the job getting them. */
    pdfRecovery: PdfRecoveryCardData | null;
}

/**
 * Every item one answer imports, whichever way: the items its `create_items`
 * calls proposed or added, and the cited works it offers. Imports from all
 * of the answer's runs share the card; each write goes through the shared
 * executor under its own run. The card imports; the PDFs a site's check
 * kept from the imported items have a tray under the collapsed card
 * (`ImportPdfTray`), and each row of the open card one PDF element
 * (`rowPdfView`).
 *
 * Rows keep the order they had when the card mounted (to decide first, then
 * imported), so a row does not move under the click that settles it; items
 * that arrive later join at the end. Skipped items are the exception: they
 * sit under a Skipped heading at the end, one line each, and return to their
 * place when imported after all.
 */
export const ImportCard: React.FC<ImportCardProps> = ({ cardKey, actions, pdfRecovery }) => {
    const store = useStore();
    const surfaceWindow = useSurfaceWindow();
    const inFlight = useAtomValue(inFlightAgentActionIdsAtom);
    const applyAgentActions = useSetAtom(applyAgentActionsAtom);
    const undoAgentActions = useSetAtom(undoAgentActionsAtom);
    const rejectAgentActions = useSetAtom(rejectAgentActionsAtom);
    const ackAgentActions = useSetAtom(ackAgentActionsAtom);
    const markExternalReferenceImported = useSetAtom(markExternalReferenceImportedAtom);
    const [importing, setImporting] = useState(0);

    const expansionKey = `imports:${cardKey}`;
    const expanded = useAtomValue(useMemo(() => toolExpandedAtom(expansionKey), [expansionKey])) ?? false;
    const setExpanded = useSetAtom(setToolExpandedAtom);
    const toggle = () => setExpanded({ key: expansionKey, expanded: !expanded });

    const referenceFor = useImportReference();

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
    const isSkipped = (action: ItemCreatingAgentAction) => importStatus(action) === 'skipped';
    const listedActions = orderedActions.filter((action) => !isSkipped(action));
    const skippedActions = orderedActions.filter(isSkipped);

    // Where tool imports write: one bar over the list when every row (skipped
    // ones included) goes to the same named place, otherwise on each row that
    // names one, in a skipped row's Import tooltip.
    const destinations = new Map(orderedActions.map((action) => [action.id, namedDestination(action)]));
    const named = [...destinations.values()];
    const sharedDestination = named.length > 0 && named.every((entry) => entry && entry.key === named[0]?.key)
        ? named[0]!.destination
        : null;

    // A pending cited work its row found in the library, by action id: the row
    // shows that item's PDF, though nothing is imported.
    const [matches, setMatches] = useState<ReadonlyMap<string, ZoteroItemReference>>(new Map());
    const libraryItemFor = (action: ItemCreatingAgentAction) => importedItemRef(action)
        ?? (importStatus(action) === 'pending' ? matches.get(action.id) ?? null : null);

    const counts = countImports(actions);
    const itemRefs = useMemo(() => actions.map(importedItemRef).filter((ref): ref is ZoteroItemReference => !!ref), [actions]);
    const importedPdfs = useImportedPdfs(itemRefs);
    // Read apart from the imported items: they are not in the card's PDF count.
    const matchedPdfs = useImportedPdfs(useMemo(() => [...matches.values()], [matches]));
    const recovery = pdfRecovery?.model ?? null;
    const heading = importCardHeading(counts, { importing, pdfs: importedPdfs?.summary });
    const pdfStates = useMemo(() => paperPdfStates(recovery), [recovery]);
    const line = importCardLine(recovery, pdfRecovery?.connectLibrary ?? 0);
    const libraryName = useLibraryAccess().name ?? undefined;
    const busy = importing > 0;

    /**
     * Import these items, each tool call's under its own run (the executor
     * acknowledges per run, and per action type). A work found already in the
     * library marks its reference, so citations to it reveal it; a single
     * import is selected in the library.
     *
     * The destination (for imports that name no library) and the account are
     * taken at the click: a later group goes where the first did, and none
     * starts under another account. An item skipped elsewhere while an earlier
     * group was importing is left out.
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
        // Each run's thread, before any await: the view may move to another chat meanwhile.
        const threadIds = new Map(toImport.map((action) => [action.run_id, getThreadIdForRun(store.get, action.run_id)]));
        try {
            const target = await captureImportTarget();
            const applied: string[] = [];
            for (const clicked of groups.values()) {
                if (Zotero.Beaver.account?.getGeneration() !== generation) break;
                const current = new Map(store.get(threadAgentActionsAtom).map((action) => [action.id, action]));
                const group = clicked
                    .map((action) => (current.get(action.id) ?? action) as ItemCreatingAgentAction)
                    .filter((action, index) => action.status === clicked[index].status
                        || (action.status !== 'rejected' && action.status !== 'undone'));
                if (group.length === 0) continue;
                // Only cited works follow the user's view: a tool call's create_item names its library.
                const usesTarget = isImportItemAgentAction(group[0]) || isLegacyCitation(group[0]);
                const runId = group[0].run_id;
                const result = await applyAgentActions({
                    actions: group,
                    runId,
                    threadId: threadIds.get(runId),
                    target: usesTarget ? target : undefined,
                });
                applied.push(...result.applied);
                for (const failure of result.failed) {
                    const existing = failure.errorDetails?.existing_item as ZoteroItemReference | undefined;
                    const action = group.find((candidate) => candidate.id === failure.actionId);
                    const externalId = action ? itemActionExternalId(action) : undefined;
                    if (failure.errorDetails?.error_code === 'already_in_library' && existing && externalId) {
                        markExternalReferenceImported(externalId, existing);
                    }
                }
            }
            if (applied.length === 1) {
                const action = store.get(threadAgentActionsAtom).find((candidate) => candidate.id === applied[0]);
                const result = action?.result_data as CreateItemResultData | undefined;
                if (result?.zotero_key) await selectInLibrary(result);
            }
        } catch (error) {
            logger(`ImportCard: import failed: ${error}`, 1);
        } finally {
            setImporting(0);
        }
    }, [applyAgentActions, busy, markExternalReferenceImported, store]);

    const skip = useCallback((toSkip: ItemCreatingAgentAction[]) => {
        rejectAgentActions({ actions: toSkip.filter((action) => action.status === 'pending') });
    }, [rejectAgentActions]);

    const undo = useCallback((action: ItemCreatingAgentAction) => {
        void undoAgentActions({ actions: [action], window: surfaceWindow });
    }, [surfaceWindow, undoAgentActions]);

    // A cited work already in the library: its row shows that item. A legacy
    // one is also acknowledged with that item, once. An import_item never
    // adopts an existing item: its row shows it as already in the library,
    // and nothing is acknowledged.
    const acknowledged = useRef(new Set<string>());
    const handleExistingMatch = useCallback((action: ItemCreatingAgentAction, itemRef: ZoteroItemReference) => {
        setMatches((current) => (current.get(action.id)?.zotero_key === itemRef.zotero_key
            ? current
            : new Map(current).set(action.id, itemRef)));
        if (!isLegacyCitation(action) || acknowledged.current.has(action.id)) return;
        acknowledged.current.add(action.id);
        const externalId = itemActionExternalId(action);
        if (externalId) markExternalReferenceImported(externalId, itemRef);
        const result: CreateItemResultData = { ...itemRef, attachment_status: 'none' };
        void ackAgentActions(action.run_id, [{ action_id: action.id, result_data: result }]);
    }, [ackAgentActions, markExternalReferenceImported]);

    const toDecide = actions.filter((action) => importStatus(action) === 'pending');
    const failed = actions.filter((action) => importStatus(action) === 'failed');
    // The card's one button: what is left to import. PDFs have the tray.
    const headerActions = (
        <>
            {(toDecide.length > 0 || failed.length > 0) && (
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

    return (
        <div className="import-card-dock">
            <div className="border-card rounded-card bg-senary overflow-hidden display-flex flex-col min-w-0">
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
                {expanded && (
                    <div className="display-flex flex-col border-top-quinary pt-1">
                        {sharedDestination && (
                            <div className="px-3 pt-1">
                                <DestinationBar destination={sharedDestination} />
                            </div>
                        )}
                        {listedActions.map((action) => {
                            const key = pdfStateKey(libraryItemFor(action));
                            return (
                                <ImportRow
                                    key={action.id}
                                    action={action}
                                    reference={referenceFor(action)}
                                    // Every row waits while the card imports, so none is
                                    // decided under a batch still to reach it.
                                    isBusy={busy || inFlight.has(action.id)}
                                    pdf={rowPdfView({
                                        recovery: key ? pdfStates.get(key) : undefined,
                                        library: key ? importedPdfs?.byItem.get(key) ?? matchedPdfs?.byItem.get(key) : undefined,
                                        onlineUrl: referenceFor(action).open_access_url,
                                        libraryName,
                                    })}
                                    destination={sharedDestination ? undefined : destinations.get(action.id)?.destination}
                                    cardKey={cardKey}
                                    onImport={(row) => void importItems([row])}
                                    onSkip={(row) => skip([row])}
                                    onUndo={isLegacyCitation(action) ? undefined : undo}
                                    onExistingMatch={handleExistingMatch}
                                />
                            );
                        })}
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
                        <ToolDisplayFooter toggleContent={toggle} />
                    </div>
                )}
            </div>
            {/* Rows show each PDF while the card is open; a running check keeps
                the tray, whose Show window brings its window back. */}
            {line === 'tray' && (!expanded || recovery?.state === 'checking') && recovery && pdfRecovery && (
                <ImportPdfTray cardKey={pdfRecovery.cardKey} model={recovery} />
            )}
            {/* Without a library connected: one line offering to connect one, in the tray's place. */}
            {line === 'connect' && !expanded && pdfRecovery && (
                <ImportLibraryPrompt count={pdfRecovery.connectLibrary} />
            )}
        </div>
    );
};

export default ImportCard;
