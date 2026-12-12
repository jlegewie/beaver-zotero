import { getContextWindow } from '../../../runtime/windowRuntime';
import React, { useEffect, useState, useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
    ArrowUpRightIcon,
    LinkIcon,
    InformationCircleIcon,
    Spinner,
    PlusSignIcon,
    CancelIcon,
    DeleteIcon,
    AlertIcon,
} from '../../../components/icons/icons';
import { 
    isExternalReferenceDetailsDialogVisibleAtom, 
    selectedExternalReferenceAtom 
} from '../../../atoms/ui';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { revealSource } from '../../../utils/sourceUtils';
import {
    checkExternalReferenceAtom,
} from '../../../atoms/externalReferences';
import {
    getCachedReferenceForObjectAtom,
    isCheckingReferenceObjectAtom,
} from '@beaver/agent-core/citations/externalReferences';
import { ButtonVariant } from '@beaver/agent-ui/primitives/Button';
import { ACK_NOT_RECORDED } from '../../../../src/services/agentRuns/chatAgentActions';
import { ItemCreatingAgentAction } from '../../../agents/agentActions';
import { trialDetails, workDetails, type ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { isOpenAlexWorkId, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { primaryExternalUrl } from '@beaver/agent-core/citations/externalRecordDisplay';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { isUnconfirmedAction } from './reviewChangeRows';
import { UNCONFIRMED_FALLBACK_MESSAGE, shortenActionError } from './agentActionViewHelpers';

const CITED_BY_URL = 'https://openalex.org/works?page=1&filter=cites:';

/** Statuses in which the item is not in the library through the action, so the row offers to add it unless the library has it already. */
function offersToAdd(status: string): boolean {
    return status === 'pending' || status === 'rejected' || status === 'undone';
}

interface AgentActionItemButtonsProps {
    action: ItemCreatingAgentAction;
    /** The reference the action stands for (import_item actions carry none of their own). */
    item?: ExternalReference;
    isBusy: boolean;
    onApply: () => void;
    onReject: () => void;
    /** Undo an import: erase the item it created. */
    onUndo?: () => void;
    /** Callback when an existing library match is found for a pending item */
    onExistingMatch?: (itemRef: ZoteroItemReference) => void;
    /** Whether a pending item looks for its work in the library and offers that item instead. */
    findInLibrary?: boolean;
    /** The row's PDF element, after the website button. */
    pdf?: React.ReactNode;
    /** Button variant */
    buttonVariant?: ButtonVariant;
    /** Button size */
    className?: string;
}

/**
 * Action buttons for agent action item creation.
 * Handles different states: pending, applied, rejected/undone, error.
 * 
 * For pending items, checks if item already exists in library:
 * - If exists: calls onExistingMatch callback for auto-acknowledge
 * - If not: shows Add button
 * 
 * For applied items: shows Reveal, Details, Web, PDF and Undo buttons
 * For rejected/undone: shows Import button
 */
const AgentActionItemButtons: React.FC<AgentActionItemButtonsProps> = ({
    action,
    item: itemProp,
    isBusy,
    onApply,
    onReject,
    onUndo,
    onExistingMatch,
    findInLibrary = true,
    pdf,
    buttonVariant = 'surface-light',
    className = '',
}) => {
    const item: ExternalReference = itemProp ?? (action.proposed_data as { item: ExternalReference }).item;
    // An import_item that found its work already in the library fails rather
    // than adopting it; the card then offers the existing item.
    const existingFromError: ZoteroItemReference | null = action.status === 'error'
        && action.error_details?.error_code === 'already_in_library'
        && action.error_details?.existing_item?.zotero_key
        ? action.error_details.existing_item as ZoteroItemReference
        : null;
    const setIsDetailsVisible = useSetAtom(isExternalReferenceDetailsDialogVisibleAtom);
    const setSelectedReference = useSetAtom(selectedExternalReferenceAtom);
    const checkReference = useSetAtom(checkExternalReferenceAtom);
    const getCachedReference = useAtomValue(getCachedReferenceForObjectAtom);
    const isChecking = useAtomValue(isCheckingReferenceObjectAtom);
    
    // Local state for library item reference
    const [existingItemRef, setExistingItemRef] = useState<ZoteroItemReference | null>(null);
    const [isCheckingLibrary, setIsCheckingLibrary] = useState(false);

    // An error that kept its result: the item is in the library (an undo that
    // failed, or a write whose result was not recorded). Undo removes it; it
    // is never created a second time.
    const keptResult = action.status === 'error' && !!action.result_data?.zotero_key;

    // Determine effective item reference based on action status
    const getEffectiveItemRef = useCallback((): ZoteroItemReference | null => {
        // If applied (or failed with the item in the library), use result_data
        if ((action.status === 'applied' || keptResult) && action.result_data?.zotero_key) {
            return {
                library_id: action.result_data.library_id,
                zotero_key: action.result_data.zotero_key,
                library_ref: action.result_data.library_ref,
            };
        }
        // Otherwise use existing library match if found
        return existingItemRef ?? existingFromError;
    }, [action.status, action.result_data, existingItemRef, existingFromError, keptResult]);

    const effectiveItemRef = getEffectiveItemRef();

    /**
     * While the item is not in the library through this action (pending,
     * rejected or undone), look for it there: an item the library has is
     * revealed, never added a second time. A pending match is reported to the
     * parent, which may record the action as that item.
     */
    useEffect(() => {
        const offered = offersToAdd(action.status);
        const checkExistingItem = async () => {
            if (!offered || !findInLibrary) return;
            
            const refId = item.source_id;
            if (!refId) return;
            
            // Check cache first
            const cached = getCachedReference(item);
            
            if (cached !== undefined) {
                // Already checked; a reference marked deleted since is no match.
                setExistingItemRef(cached);
                if (cached !== null && action.status === 'pending' && onExistingMatch) {
                    onExistingMatch(cached);
                }
                return;
            }
            
            // Not cached, need to check
            if (!isChecking(item)) {
                setIsCheckingLibrary(true);
                try {
                    const result = await checkReference(item);
                    setExistingItemRef(result ?? null);
                    if (result && action.status === 'pending' && onExistingMatch) {
                        onExistingMatch(result);
                    }
                } finally {
                    setIsCheckingLibrary(false);
                }
            }
        };
        
        checkExistingItem();
    }, [action.status, findInLibrary, item, getCachedReference, checkReference, isChecking, onExistingMatch]);

    const handleShowDetails = useCallback(() => {
        setSelectedReference(item);
        setIsDetailsVisible(true);
    }, [item, setSelectedReference, setIsDetailsVisible]);

    const webUrl = primaryExternalUrl(item);
    const handleOpenWeb = useCallback(() => {
        const url = primaryExternalUrl(item);
        if (url) {
            Zotero.launchURL(url);
        }
    }, [item]);

    const handleReveal = useCallback(() => {
        if (effectiveItemRef) {
            revealSource(effectiveItemRef);
        }
    }, [effectiveItemRef]);

    const isLoading = isBusy || isCheckingLibrary || isChecking(item);
    const hasWeb = !!webUrl;
    const hasDetails = Boolean(item.abstract) || !!trialDetails(item) || !!workDetails(item);
    // OpenAlex counts citations and lists the citing works only for its own ids.
    const showCitedBy = item.citation_count !== undefined && item.citation_count !== null && isOpenAlexWorkId(item.source_id);

    // Determine which buttons to show based on status
    const inLibraryAlready = offersToAdd(action.status) && !!existingItemRef;
    const showRevealButton = action.status === 'applied' || keptResult || inLibraryAlready || !!existingFromError;
    const showAddButton = offersToAdd(action.status) && !existingItemRef && !isCheckingLibrary;
    const showRejectButton = action.status === 'pending' && !existingItemRef;
    const showUndoButton = !!onUndo && (action.status === 'applied' || keptResult);
    const notRecorded = keptResult && action.error_details?.error_code === ACK_NOT_RECORDED;
    const undoLabel = notRecorded ? 'Remove from library' : 'Undo import';
    const undoFailed = keptResult && !notRecorded;
    const failureLabel = action.error_message ? `${shortenActionError(action.error_message)} · Try again` : 'Import failed · Try again';

    return (
        <div className="display-flex flex-row items-center gap-3 flex-wrap">

            {/* Details button: a web page has no abstract or record to show */}
            {!webPageId(item.source_id) && (
                <Tooltip content={`${hasDetails ? 'Show details' : 'No details available'}`} singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={InformationCircleIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel="Show details"
                        onClick={handleShowDetails}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* Web button */}
            {hasWeb && (
                <Tooltip content="Open website" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={LinkIcon}
                        className={`font-color-secondary ${className}`}
                        ariaLabel="Open website"
                        onClick={handleOpenWeb}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {pdf}

            {/* Citation count */}
            {showCitedBy && item.citation_count! > 0 && (
                <a
                    onClick={() => Zotero.launchURL(`${CITED_BY_URL}${item.source_id}`)}
                    className="text-link-muted text-sm"
                >
                    Cited by {item.citation_count!.toLocaleString()}
                </a>
            )}
            {showCitedBy && item.citation_count === 0 && (
                <div className="font-color-tertiary text-sm">
                    Cited by {item.citation_count!.toLocaleString()}
                </div>
            )}

            <div className="flex-1"/>

            {isLoading && (
                <Spinner className="scale-12 -mr-1" />
            )}

            {action.status === 'error' && !existingFromError && !isUnconfirmedAction(action) && !keptResult && !isLoading && (
                // The recorded reason, so a read-only library or a missing file is not just retried.
                <Tooltip content={failureLabel}>
                    <IconButton
                        variant={buttonVariant}
                        icon={AlertIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel={failureLabel}
                        onClick={onApply}
                        disabled={isLoading}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* The outcome never came back: the item may be in the library. */}
            {isUnconfirmedAction(action) && !isLoading && (
                <Tooltip content={action.error_message || UNCONFIRMED_FALLBACK_MESSAGE}>
                    <span className="text-sm" style={{ color: 'var(--tag-orange-primary)' }}>Not confirmed</span>
                </Tooltip>
            )}

            {/* Pending: Reject button */}
            {showRejectButton && !isLoading && (
                <Tooltip content="Skip" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={CancelIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel="Skip"
                        onClick={onReject}
                        disabled={isLoading}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* Import button: pending, rejected or undone, and not in the library */}
            {showAddButton && !isLoading && (
                <Tooltip content="Import" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={PlusSignIcon}
                        iconClassName="scale-90"
                        className={`font-color-secondary ${className}`}
                        style={{ padding: '2px' }}
                        onClick={onApply}
                        ariaLabel="Import"
                        disabled={isLoading}
                    />
                </Tooltip>
            )}

            {/* Applied: Undo import (erases the item) */}
            {showUndoButton && !isLoading && (
                <Tooltip content={undoFailed ? 'Undo failed · Try again' : undoLabel} singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={keptResult ? AlertIcon : DeleteIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel={undoFailed ? 'Undo failed, try again' : undoLabel}
                        onClick={onUndo!}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* Applied, kept by a failed undo, or already in the library: Reveal button */}
            {showRevealButton && !isLoading && (
                <Tooltip content={action.status === 'applied' || keptResult ? 'Reveal in Zotero' : 'Already in library - click to reveal'} singleLine>
                    <Button
                        variant={buttonVariant}
                        rightIcon={ArrowUpRightIcon}
                        className={`font-color-secondary ${className}`}
                        style={{ padding: '1px 4px' }}
                        onClick={handleReveal}
                        disabled={isLoading}
                    >
                        {action.status === 'applied' || keptResult ? 'Reveal' : 'In Library'}
                    </Button>
                </Tooltip>
            )}
        </div>
    );
};

export default AgentActionItemButtons;
