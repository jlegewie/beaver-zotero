import React, { useState, useCallback, useRef } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import {
    Spinner,
    AlertIcon,
    ArrowDownIcon,
    ArrowRightIcon,
    TickIcon,
    CancelIcon,
    DocumentValidationIcon,
    Icon,
} from '../../../components/icons/icons';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { logger } from '@beaver/agent-core/platform/logger';
import {
    ItemCreatingAgentAction,
    isImportItemAgentAction,
} from '../../../agents/agentActions';
import { webPageDetails, type ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { importActionReference } from '../../../utils/importItemDisplay';
import {
    annotationPanelStateAtom,
    defaultAnnotationPanelState,
    toggleAnnotationPanelVisibilityAtom
} from '../../../atoms/messageUIState';
import {
    applyAgentActionsAtom,
    agentActionsInProgressAtom,
    linkExistingItemAtom,
    rejectAgentActionsAtom,
    selectAppliedItem,
    undoAgentActionsAtom,
} from '../agentActionExecution';
import { getSessionPort } from '../../../../src/services/agentRuns/runSession';
import { ToolDisplayFooter } from '../../../components/messages/ToolDisplayFooter';
import AgentActionItemButtons from './AgentActionItemButtons';
import { isUnconfirmedAction } from './reviewChangeRows';
import { unconfirmedCaption } from './agentActionViewHelpers';
import ReferenceMetadataDisplay from '../../../components/externalReferences/ReferenceMetadataDisplay';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';

interface CreateItemListItemProps {
    action: ItemCreatingAgentAction;
    /** The reference the action stands for (an import_item carries none of its own). */
    reference: ExternalReference;
    isBusy: boolean;
    onApply: (action: ItemCreatingAgentAction) => Promise<void>;
    onReject: (action: ItemCreatingAgentAction) => void;
    onExistingMatch: (action: ItemCreatingAgentAction, itemRef: ZoteroItemReference) => void;
    isHovered: boolean;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    className?: string;
}

const CreateItemListItem: React.FC<CreateItemListItemProps> = ({
    action,
    reference,
    isBusy,
    onApply,
    onReject,
    onExistingMatch,
    isHovered,
    onMouseEnter,
    onMouseLeave,
    className,
}) => {
    const item = reference;

    const handleApply = useCallback(() => {
        if (isBusy) return;
        onApply(action);
    }, [action, isBusy, onApply]);

    const handleReject = useCallback(() => {
        if (isBusy) return;
        onReject(action);
    }, [action, isBusy, onReject]);

    const handleExistingMatch = useCallback((itemRef: ZoteroItemReference) => {
        onExistingMatch(action, itemRef);
    }, [action, onExistingMatch]);

    // Applied actions (imported, or matched to an existing item) name a library item.
    const { openItemMenu, itemMenu } = useItemContextMenu();
    const result = action.status === 'applied' ? action.result_data : undefined;
    const libraryItem: ZoteroItemReference | null = result?.zotero_key
        ? { library_id: result.library_id, zotero_key: result.zotero_key, library_ref: result.library_ref }
        : null;

    const baseClasses = [
        'px-3',
        'py-2',
        'display-flex',
        'flex-col',
        'gap-1',
        'rounded-sm',
        'transition',
        'user-select-none',
    ];

    if (isHovered) {
        baseClasses.push('bg-quinary');
    }

    // Apply opacity to the metadata display wrapper instead of the entire container
    const metadataWrapperClasses = ['display-flex', 'flex-col', 'gap-2', 'min-w-0'];
    if (action.status === 'rejected' || action.status === 'undone' || action.status === 'error') {
        metadataWrapperClasses.push('opacity-60');
    }

    const getTextClasses = (defaultClass: string = 'font-color-primary') => {
        if (action.status === 'rejected' || action.status === 'undone') return 'font-color-tertiary line-through';
        return defaultClass;
    };

    return (
        <div
            className={`${baseClasses.join(' ')} ${className}`}
            onContextMenu={libraryItem ? (event) => openItemMenu(libraryItem, event) : undefined}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
        >
            {itemMenu}
            <div className={metadataWrapperClasses.join(' ')}>
                <ReferenceMetadataDisplay
                    title={item.title}
                    authors={item.authors}
                    publicationTitle={item.journal?.name || item.venue || webPageDetails(item)?.site_name || webPageDetails(item)?.site || undefined}
                    year={item.year}
                    getTextClasses={getTextClasses}
                />
            </div>
            <AgentActionItemButtons
                action={action}
                item={reference}
                isBusy={isBusy}
                onApply={handleApply}
                onReject={handleReject}
                // An import_item never adopts an existing item: the card shows
                // it as already in the library, and nothing is acknowledged.
                onExistingMatch={isImportItemAgentAction(action) ? undefined : handleExistingMatch}
            />
        </div>
    );
};

/**
 * A failed action the user can retry or dismiss. One with its item in the
 * library (not recorded, or its removal failed) offers removal instead, and an
 * import that found its work already in the library offers the existing item.
 * One whose outcome is unknown may already be in the library.
 */
function isRetryable(action: ItemCreatingAgentAction): boolean {
    return action.status === 'error'
        && !action.result_data?.zotero_key
        && action.error_details?.error_code !== 'already_in_library'
        && !isUnconfirmedAction(action);
}

interface CreateItemAgentActionDisplayProps {
    runId: string;
    actions: ItemCreatingAgentAction[];
}

/**
 * Displays and manages AI-proposed Zotero items from agent actions.
 * Handles the lifecycle of items from proposal to creation in Zotero.
 *
 * Item lifecycle:
 * 1. pending -> Item proposed by AI, user can accept or reject
 *    - If item already exists in library, auto-acknowledge with existing reference
 * 2. applied -> Item created in or linked to Zotero library
 * 3. rejected/undone -> User declined or removed the item
 */
const CreateItemAgentActionDisplay: React.FC<CreateItemAgentActionDisplayProps> = ({
    runId,
    actions,
}) => {
    const groupId = `${runId}:citations`;

    // UI state for collapsible item list
    const panelStates = useAtomValue(annotationPanelStateAtom);
    const panelState = panelStates[groupId] ?? defaultAnnotationPanelState;
    const { resultsVisible } = panelState;
    // The actions an operation is writing, from this window or another one.
    const inFlight = useAtomValue(agentActionsInProgressAtom);
    const anyBusy = actions.some((action) => inFlight.has(action.id));

    // Track hover states for UI interactions
    const [isButtonHovered, setIsButtonHovered] = useState(false);
    const [hoveredActionId, setHoveredActionId] = useState<string | null>(null);

    // Track which actions have been auto-acknowledged to prevent duplicates
    const autoAcknowledgedRef = useRef<Set<string>>(new Set());

    const applyAgentActions = useSetAtom(applyAgentActionsAtom);
    const undoAgentActions = useSetAtom(undoAgentActionsAtom);
    const rejectAgentActions = useSetAtom(rejectAgentActionsAtom);
    const linkExistingItem = useSetAtom(linkExistingItemAtom);
    const referenceMapping = useAtomValue(externalReferenceMappingAtom);
    const referenceFor = useCallback((action: ItemCreatingAgentAction): ExternalReference => (
        isImportItemAgentAction(action)
            ? importActionReference(action.proposed_data, referenceMapping)
            : action.proposed_data.item
    ), [referenceMapping]);

    // Panel state management
    const togglePanelVisibility = useSetAtom(toggleAnnotationPanelVisibilityAtom);

    const totalItems = actions.length;

    // Compute overall state of all items
    const somePending = actions.some((action) => action.status === 'pending');
    const someErrors = actions.some(isRetryable);
    const appliedCount = actions.filter((action) => action.status === 'applied').length;
    const pendingCount = actions.filter((action) => action.status === 'pending').length;
    const allErrors = actions.every((action) => action.status === 'error');

    // Toggle visibility of item list
    const toggleResults = useCallback(() => {
        if (totalItems > 0) {
            togglePanelVisibility(groupId);
        }
    }, [groupId, totalItems, togglePanelVisibility]);

    /**
     * A pending item the library has already: record the action as applied by
     * that item, nothing created. Offered for a create_item only: an
     * import_item never adopts an existing item, whose undo would erase it.
     */
    const handleExistingMatch = useCallback((action: ItemCreatingAgentAction, itemRef: ZoteroItemReference) => {
        // Prevent duplicate auto-acknowledges
        if (autoAcknowledgedRef.current.has(action.id)) {
            return;
        }
        autoAcknowledgedRef.current.add(action.id);
        logger(`handleExistingMatch: Auto-acknowledging action ${action.id} with existing item ${itemRef.library_id}-${itemRef.zotero_key}`, 1);
        void linkExistingItem({ action, runId, item: itemRef });
    }, [linkExistingItem, runId]);

    /**
     * Apply `toApply`, one type at a time, as operations of the chat's
     * session (create_item and import_item proposals share the card), and
     * select the item created when there is one.
     */
    const apply = useCallback(async (toApply: ItemCreatingAgentAction[]) => {
        const chat = getSessionPort();
        const applied: string[] = [];
        try {
            for (const actionType of new Set(toApply.map((action) => action.action_type))) {
                const group = toApply.filter((action) => action.action_type === actionType);
                applied.push(...(await applyAgentActions({ actions: group, runId, chat })).applied);
            }
            if (applied.length === 1) await selectAppliedItem(chat, applied[0]);
        } catch (error) {
            logger(`CreateItemAgentActionDisplay: apply failed: ${error}`, 1);
        }
    }, [applyAgentActions, runId]);

    const handleApplyItem = useCallback((action: ItemCreatingAgentAction) => apply([action]), [apply]);

    const handleApplyAll = useCallback(() => apply(actions.filter(
        (action) => action.status === 'pending' || isRetryable(action),
    )), [actions, apply]);

    /**
     * Reject a proposed item, or remove an item already created (applied, or
     * failed with the item in the library).
     */
    const handleReject = useCallback((action: ItemCreatingAgentAction) => {
        if ((action.status === 'applied' || action.status === 'error') && action.result_data?.zotero_key) {
            void undoAgentActions({ actions: [action] }).catch((error) => {
                logger(`CreateItemAgentActionDisplay: undo failed: ${error}`, 1);
            });
        } else {
            rejectAgentActions({ actions: [action] });
        }
    }, [rejectAgentActions, undoAgentActions]);

    /**
     * Reject all pending items
     */
    const handleRejectAll = useCallback(() => {
        rejectAgentActions({ actions: actions.filter((action) => action.status === 'pending' || isRetryable(action)) });
    }, [actions, rejectAgentActions]);

    // Determine which icon to show
    const getIcon = () => {
        if (isButtonHovered && totalItems > 0) return ArrowRightIcon;
        if (anyBusy) return Spinner;
        if (resultsVisible) return ArrowDownIcon;
        if (allErrors) return AlertIcon;
        if (totalItems === 0) return AlertIcon;
        return DocumentValidationIcon;
    };

    // Generate button text parts (bold label + regular detail). A count that
    // covers only some of the listed rows says so ("1 of 3 Items").
    const itemCount = (count: number) => (count === totalItems
        ? `${count} Item${count === 1 ? '' : 's'}`
        : `${count} of ${totalItems} Item${totalItems === 1 ? '' : 's'}`);
    const getButtonTextParts = (): { label: string; detail: string } => {
        if (pendingCount > 0) {
            return { label: 'Import', detail: itemCount(pendingCount) };
        }
        if (allErrors) {
            return { label: 'Error importing', detail: itemCount(totalItems) };
        }
        return { label: 'Imported', detail: itemCount(appliedCount) };
    };

    // Determine when results can be toggled
    const hasItemsToShow = totalItems > 0;
    const canToggleResults = hasItemsToShow && !allErrors;
    const isButtonDisabled = !hasItemsToShow;

    // Determine when to show apply button
    const showApplyButton = (somePending || someErrors) && !anyBusy;
    // An unconfirmed item offers nothing to click; this says what to do.
    const unconfirmedNote = anyBusy ? null : unconfirmedCaption(actions);

    return (
        <div
            id={`agent-actions-${groupId}`}
            className="border-card rounded-card display-flex flex-col min-w-0"
        >
            {/* Header with button and action icons */}
            <div
                className={`
                    display-flex flex-row py-15 px-25
                    ${resultsVisible && hasItemsToShow ? 'border-bottom-quinary' : ''}
                `}
                onMouseEnter={() => setIsButtonHovered(true)}
                onMouseLeave={() => setIsButtonHovered(false)}
            >
                <button
                    type="button"
                    className={`variant-ghost-secondary display-flex flex-row py-15 gap-2 ml-05 text-left ${canToggleResults ? 'cursor-pointer' : ''}`}
                    style={{ background: 'transparent', border: 0, padding: 0, fontSize: '1rem' }}
                    aria-expanded={resultsVisible}
                    aria-controls={`agent-actions-content-${groupId}`}
                    onClick={toggleResults}
                    disabled={isButtonDisabled && !canToggleResults}
                >
                    <div className="display-flex flex-row gap-2">
                        <div className="flex-1 display-flex mt-010">
                            <Icon icon={getIcon()} className="scale-105"/>
                        </div>
                        <div className="display-flex flex-col min-w-0 gap-1">
                            <div className="display-flex">
                                <span className="font-color-primary font-medium">{getButtonTextParts().label}</span>
                                <span className="ml-15">{getButtonTextParts().detail}</span>
                            </div>
                            {unconfirmedNote && (
                                <span className="font-color-secondary text-sm" role="status">{unconfirmedNote}</span>
                            )}
                        </div>
                    </div>
                </button>
                <div className="flex-1" />

                {/* Apply/Reject all buttons */}
                {showApplyButton && !allErrors && (
                    <div className="display-flex flex-row items-center gap-3 mr-015">
                        <Tooltip content="Reject all" showArrow singleLine>
                            <IconButton
                                icon={CancelIcon}
                                variant="ghost-secondary"
                                iconClassName="font-color-red"
                                onClick={handleRejectAll}
                                ariaLabel="Reject all"
                            />
                        </Tooltip>
                        <Tooltip content="Add all items" showArrow singleLine>
                            <IconButton
                                icon={TickIcon}
                                variant="ghost-secondary"
                                iconClassName="font-color-green scale-14"
                                onClick={handleApplyAll}
                                ariaLabel="Add all items"
                            />
                        </Tooltip>
                    </div>
                )}
            </div>

            {/* Expandable list of individual items */}
            {resultsVisible && hasItemsToShow && (
                <div className="display-flex flex-col" id={`agent-actions-content-${groupId}`}>
                    {actions.map((action, index) => (
                        <CreateItemListItem
                            key={action.id}
                            action={action}
                            reference={referenceFor(action)}
                            isBusy={inFlight.has(action.id)}
                            onApply={handleApplyItem}
                            onReject={handleReject}
                            onExistingMatch={handleExistingMatch}
                            isHovered={hoveredActionId === action.id}
                            onMouseEnter={() => setHoveredActionId(action.id)}
                            onMouseLeave={() => setHoveredActionId(null)}
                            className={index === 0 ? 'pt-2' : ''}
                        />
                    ))}
                    <ToolDisplayFooter toggleContent={toggleResults} />
                </div>
            )}
        </div>
    );
};

export default CreateItemAgentActionDisplay;
