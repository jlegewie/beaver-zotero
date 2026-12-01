import { viewAttachment } from '../../../runtime/navigation';
import { getContextWindow } from '../../../runtime/windowRuntime';
import React, { useEffect, useState, useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
    ArrowUpRightIcon,
    PdfIcon,
    InformationCircleIcon,
    Spinner,
    TickIcon,
    CancelIcon,
    AlertIcon,
} from '../../../components/icons/icons';
import { 
    isExternalReferenceDetailsDialogVisibleAtom, 
    selectedExternalReferenceAtom 
} from '../../../atoms/ui';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { ZOTERO_ICONS, ZoteroIcon } from '../../../components/icons/ZoteroIcon';
import { revealSource } from '../../../utils/sourceUtils';
import {
    checkExternalReferenceAtom,
} from '../../../atoms/externalReferences';
import {
    getCachedReferenceForObjectAtom,
    isCheckingReferenceObjectAtom,
} from '@beaver/agent-core/citations/externalReferences';
import { ButtonVariant } from '@beaver/agent-ui/primitives/Button';
import { ItemCreatingAgentAction } from '../../../agents/agentActions';
import { trialDetails, workDetails, type ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { isOpenAlexWorkId, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { primaryExternalUrl } from '@beaver/agent-core/citations/externalRecordDisplay';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { resolveSearchableLibraryId } from '../libraryAccess';
import { searchableLibraryIdsAtom } from '../../../atoms/profile';
import { isUnconfirmedAction } from './reviewChangeRows';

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
    /** Callback when an existing library match is found for a pending item */
    onExistingMatch?: (itemRef: ZoteroItemReference) => void;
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
 * For applied items: shows Reveal, Details, Web, PDF buttons
 * For rejected/undone: shows Add button
 */
const AgentActionItemButtons: React.FC<AgentActionItemButtonsProps> = ({
    action,
    item: itemProp,
    isBusy,
    onApply,
    onReject,
    onExistingMatch,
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
    // Failed but in the library: written and not recorded, or its removal
    // failed. It is offered for removal, never created a second time.
    const failedInLibrary = action.status === 'error' && !!action.result_data?.zotero_key;
    const setIsDetailsVisible = useSetAtom(isExternalReferenceDetailsDialogVisibleAtom);
    const setSelectedReference = useSetAtom(selectedExternalReferenceAtom);
    const checkReference = useSetAtom(checkExternalReferenceAtom);
    const getCachedReference = useAtomValue(getCachedReferenceForObjectAtom);
    const isChecking = useAtomValue(isCheckingReferenceObjectAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    
    // Local state for library item reference
    const [existingItemRef, setExistingItemRef] = useState<ZoteroItemReference | null>(null);
    const [isCheckingLibrary, setIsCheckingLibrary] = useState(false);
    const [bestAttachment, setBestAttachment] = useState<Zotero.Item | null>(null);

    // Determine effective item reference based on action status
    const getEffectiveItemRef = useCallback((): ZoteroItemReference | null => {
        // If applied (or failed with the item in the library), use result_data
        if ((action.status === 'applied' || failedInLibrary) && action.result_data?.zotero_key) {
            return {
                library_id: action.result_data.library_id,
                zotero_key: action.result_data.zotero_key,
                library_ref: action.result_data.library_ref,
            };
        }
        // Otherwise use existing library match if found
        return existingItemRef ?? existingFromError;
    }, [action.status, action.result_data, existingItemRef, existingFromError, failedInLibrary]);

    const effectiveItemRef = getEffectiveItemRef();

    /**
     * While the item is not in the library through this action (pending,
     * rejected or undone), look for it there: an item the library has is
     * revealed, never added a second time. A pending match is reported to the
     * parent, which records the action as that item.
     */
    useEffect(() => {
        const offered = offersToAdd(action.status);
        const checkExistingItem = async () => {
            if (!offered) return;
            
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
    }, [action.status, item, getCachedReference, checkReference, isChecking, onExistingMatch]);

    // Fetch best attachment when we have an item reference
    useEffect(() => {
        let cancelled = false;
        const fetchAttachment = async () => {
            if (!effectiveItemRef) {
                setBestAttachment(null);
                return;
            }
            const libraryId = resolveSearchableLibraryId(
                effectiveItemRef,
                searchableLibraryIds,
            );
            if (!libraryId) {
                setBestAttachment(null);
                return;
            }

            const zoteroItem = await Zotero.Items.getByLibraryAndKeyAsync(
                libraryId,
                effectiveItemRef.zotero_key
            );
            
            if (zoteroItem && zoteroItem.isRegularItem()) {
                await Zotero.Items.loadDataTypes([zoteroItem], ['itemData', 'childItems']);
                const attachment = await zoteroItem.getBestAttachment();
                if (!cancelled) setBestAttachment(attachment || null);
            } else {
                if (!cancelled) setBestAttachment(null);
            }
        };
        
        void fetchAttachment().catch(() => {
            if (!cancelled) setBestAttachment(null);
        });
        return () => { cancelled = true; };
    }, [effectiveItemRef, searchableLibraryIds]);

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

    const handleOpenPdf = useCallback(() => {
        if (bestAttachment) {
            viewAttachment(bestAttachment.id);
        } else if (item.open_access_url) {
            Zotero.launchURL(item.open_access_url);
        }
    }, [bestAttachment, item.open_access_url]);

    const handleReveal = useCallback(() => {
        if (effectiveItemRef) {
            revealSource(effectiveItemRef);
        }
    }, [effectiveItemRef]);

    const isLoading = isBusy || isCheckingLibrary || isChecking(item);
    const hasPdf = item.open_access_url || bestAttachment;
    const hasWeb = !!webUrl;
    const hasDetails = Boolean(item.abstract) || !!trialDetails(item) || !!workDetails(item);
    // OpenAlex counts citations and lists the citing works only for its own ids.
    const showCitedBy = item.citation_count !== undefined && item.citation_count !== null && isOpenAlexWorkId(item.source_id);

    // Determine which buttons to show based on status
    const inLibraryAlready = offersToAdd(action.status) && !!existingItemRef;
    const showRevealButton = action.status === 'applied' || failedInLibrary || inLibraryAlready || !!existingFromError;
    const showAddButton = offersToAdd(action.status) && !existingItemRef && !isCheckingLibrary;
    const showRejectButton = action.status === 'pending' && !existingItemRef;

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
                        icon={ArrowUpRightIcon}
                        className={`font-color-secondary ${className}`}
                        ariaLabel="Open website"
                        onClick={handleOpenWeb}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* PDF button */}
            {hasPdf && (
                <Tooltip content="Open PDF" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={PdfIcon}
                        className={`font-color-secondary ${className}`}
                        ariaLabel="Open PDF"
                        onClick={handleOpenPdf}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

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

            {failedInLibrary && !isLoading && (
                <Tooltip content="Remove from library" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={AlertIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel="Remove from library"
                        onClick={onReject}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {action.status === 'error' && !failedInLibrary && !existingFromError && !isUnconfirmedAction(action) && !isLoading && (
                <Tooltip content="Retry creating item" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={AlertIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel="Error creating item"
                        onClick={onApply}
                        disabled={isLoading}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* Pending: Reject button */}
            {showRejectButton && !isLoading && (
                <Tooltip content="Reject Item" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={CancelIcon}
                        className={`font-color-secondary ${className}`}
                        iconClassName="scale-90"
                        ariaLabel="Reject Item"
                        onClick={onReject}
                        disabled={isLoading}
                        style={{ padding: '2px' }}
                    />
                </Tooltip>
            )}

            {/* Add button: pending, rejected or undone, and not in the library */}
            {showAddButton && !isLoading && (
                <Tooltip content="Add to library" singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={TickIcon}
                        iconClassName="scale-12"
                        className={`font-color-secondary ${className}`}
                        style={{ padding: '2px' }}
                        onClick={onApply}
                        ariaLabel="Add to library"
                        disabled={isLoading}
                    />
                </Tooltip>
            )}

            {/* Applied, or already in the library: Reveal button */}
            {showRevealButton && !isLoading && (
                <Tooltip content={action.status !== 'applied' ? 'Already in library - click to reveal' : 'Reveal in Zotero'} singleLine>
                    <Button
                        variant={buttonVariant}
                        rightIcon={() => <ZoteroIcon icon={ZOTERO_ICONS.SHOW_ITEM} size={9} />}
                        className={`font-color-secondary ${className}`}
                        style={{ padding: '1px 4px' }}
                        onClick={handleReveal}
                        disabled={isLoading}
                    >
                        {action.status !== 'applied' ? 'In Library' : 'Reveal'}
                    </Button>
                </Tooltip>
            )}
        </div>
    );
};

export default AgentActionItemButtons;
