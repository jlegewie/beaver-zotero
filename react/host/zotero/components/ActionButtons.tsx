import { viewAttachment } from '../../../runtime/navigation';
import { tryGetWindowRuntime } from '../../../runtime/windowRuntime';
import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import {
    ArrowUpRightIcon,
    DownloadIcon,
    PdfIcon,
    InformationCircleIcon,
    Spinner,
} from '../../../components/icons/icons';
import {
    isExternalReferenceDetailsDialogVisibleAtom,
    selectedExternalReferenceAtom
} from '../../../atoms/ui';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { ZOTERO_ICONS } from '../../../components/icons/ZoteroIcon';
import { ZoteroIcon } from '../../../components/icons/ZoteroIcon';
import { revealSource } from '../../../utils/sourceUtils';
import {
    checkExternalReferenceAtom,
    markExternalReferenceImportedAtom,
} from '../../../atoms/externalReferences';
import {
    externalReferenceItemMappingAtom,
    isCheckingReferenceObjectAtom,
} from '@beaver/agent-core/citations/externalReferences';
import { createZoteroItem, stampBeaverProvenanceExtra } from '../../../utils/addItemActions';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../../src/utils/prefs';
import { libraryRefForLibraryID } from '../../../../src/utils/libraryIdentity';
import { createProvenanceNote } from '../../../utils/noteActions';
import {
    getPendingCreateItemActionBySourceIdAtom,
    isItemCreatingAgentAction,
    itemActionExternalId,
    threadAgentActionsAtom,
} from '../../../agents/agentActions';
import { importExternalReference } from '../../../utils/importItemActions';
import { isOpenAlexWorkId } from '@beaver/agent-core/citations/externalRecords';
import { primaryExternalUrl } from '@beaver/agent-core/citations/externalRecordDisplay';
import { trialDetails, workDetails } from '@beaver/agent-core/types/externalReferences';
import { currentThreadIdAtom } from '../../../atoms/threads';
import { applyAgentActionsAtom, agentActionsInProgressAtom, selectAppliedItem } from '../agentActionExecution';
import { getSessionPort } from '../../../../src/services/agentRuns/runSession';
import { searchableLibraryIdsAtom } from '../../../atoms/profile';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { ExternalReferenceActionMode, ExternalReferenceActionsProps } from '@beaver/agent-ui/host/types';
import { resolveSearchableLibraryId } from '../libraryAccess';

const CITED_BY_URL = 'https://openalex.org/works?page=1&filter=cites:';

const ActionButtons: React.FC<ExternalReferenceActionsProps> = ({
    item,
    buttonVariant = 'surface-light',
    className = '',
    revealButtonMode = 'full',
    importButtonMode = 'full',
    detailsButtonMode = 'full',
    webButtonMode = 'full',
    pdfButtonMode = 'icon-only',
    showCitationCount = true,
    webUrl,
}) => {
    const setIsDetailsVisible = useSetAtom(isExternalReferenceDetailsDialogVisibleAtom);
    const setSelectedReference = useSetAtom(selectedExternalReferenceAtom);
    const checkReference = useSetAtom(checkExternalReferenceAtom);
    const externalReferenceCache = useAtomValue(externalReferenceItemMappingAtom);
    const isChecking = useAtomValue(isCheckingReferenceObjectAtom);
    const markExternalReferenceImported = useSetAtom(markExternalReferenceImportedAtom);
    const getPendingCreateItemAction = useAtomValue(getPendingCreateItemActionBySourceIdAtom);
    const applyAgentActions = useSetAtom(applyAgentActionsAtom);
    const store = useStore();
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const websiteUrl = webUrl ?? primaryExternalUrl(item);

    // Get cached reference directly from the cache for this item's source_id
    const sourceId = item.source_id;
    const cachedRef = sourceId && sourceId in externalReferenceCache
        ? externalReferenceCache[sourceId]
        : undefined;

    // Track the actual item existence state
    const [itemExists, setItemExists] = useState(item.library_items && item.library_items.length > 0);
    const [zoteroItemRef, setZoteroItemRef] = useState<ZoteroItemReference | null>(
        item.library_items && item.library_items.length > 0
            ? {
                library_id: item.library_items[0].library_id,
                zotero_key: item.library_items[0].zotero_key,
                library_ref: item.library_items[0].library_ref,
            }
            : null
    );
    const [isLoading, setIsLoading] = useState(false);
    const [isImporting, setIsImporting] = useState(false);
    // Whether an operation writes a proposal of this reference, from any card
    // or window, whatever it shows meanwhile (an apply shows it applied before
    // the server records it).
    const proposalInFlight = useAtomValue(useMemo(() => atom((get) => {
        const inFlight = get(agentActionsInProgressAtom);
        return !!item.source_id && inFlight.size > 0 && get(threadAgentActionsAtom).some((action) =>
            inFlight.has(action.id) && isItemCreatingAgentAction(action) && itemActionExternalId(action) === item.source_id);
    }), [item.source_id]));
    const importing = isImporting || proposalInFlight;
    // Shown under the buttons, so it is visible wherever they render (a row,
    // the details dialog, a table) rather than behind a modal.
    const [importError, setImportError] = useState<string | null>(null);
    // An import that succeeds anywhere (another row, the details dialog)
    // makes an earlier failure here moot.
    useEffect(() => {
        if (itemExists) setImportError(null);
    }, [itemExists]);
    const [bestAttachment, setBestAttachment] = useState<Zotero.Item | null>(null);

    /**
     * Handle importing the external reference to Zotero.
     * Uses the current library/collection context for import.
     */
    const handleImport = useCallback(async () => {
        if (importing || isLoading) return;

        setIsImporting(true);
        setImportError(null);
        try {
            logger(`ActionButtons: Importing item "${item.title}"`, 1);

            // A reference the chat proposed is imported through its action, as
            // an operation of the chat's session: what it proposed (its library,
            // collections and tags) applies, and every window shows the action
            // applied, or why it failed.
            const matchingAction = item.source_id ? getPendingCreateItemAction(item.source_id) : null;
            if (matchingAction) {
                const chat = getSessionPort();
                const result = await applyAgentActions({ actions: [matchingAction], runId: matchingAction.run_id, chat });
                const failure = result.failed[0];
                if (result.applied.length > 0) {
                    await selectAppliedItem(chat, matchingAction.id);
                } else if (failure && failure.errorDetails?.error_code !== 'already_in_library') {
                    setImportError(failure.error);
                }
                return;
            }

            // No pending action: the backend prepares the proposal at this
            // click, and it is written to the library and collection being viewed.
            const threadId = store.get(currentThreadIdAtom) ?? undefined;
            if (item.source_id) {
                let result;
                try {
                    result = await importExternalReference(item.source_id, { threadId });
                } catch (error: any) {
                    const existing = error?.details?.existing_item as ZoteroItemReference | undefined;
                    if (error?.code === 'already_in_library' && existing) {
                        markExternalReferenceImported(item.source_id, existing);
                        setZoteroItemRef(existing);
                        setItemExists(true);
                        return;
                    }
                    setImportError(error?.message || 'The item could not be imported. Try again.');
                    throw error;
                }
                const ref = { library_id: result.library_id, zotero_key: result.zotero_key, library_ref: result.library_ref };
                markExternalReferenceImported(item.source_id, ref);
                setZoteroItemRef(ref);
                setItemExists(true);
                const imported = await Zotero.Items.getByLibraryAndKeyAsync(result.library_id, result.zotero_key);
                if (imported) {
                    const contextWindow = tryGetWindowRuntime()?.contextWindow;
                    const ZoteroPane = contextWindow && !contextWindow.closed ? contextWindow.ZoteroPane : undefined;
                    ZoteroPane?.selectItem(imported.id);
                }
                return;
            }

            // A reference with no source id is written with the plugin's own
            // mapping. createZoteroItem handles library/collection resolution
            // internally and (since skipBackgroundPdfFetch defaults to false)
            // schedules its own PDF fetch.
            const newItem = await createZoteroItem(item, { threadId });

            // Use the item's actual library ID (may differ from user library if in group)
            const libraryId = newItem.libraryID;
            const newZoteroRef = {
                library_id: libraryId,
                zotero_key: newItem.key,
                library_ref: libraryRefForLibraryID(libraryId) ?? undefined,
            };

            if (stampBeaverProvenanceExtra(newItem, {})) {
                await newItem.saveTx();
            }
            if (getPref('addBeaverProvenanceNote') === true) {
                await createProvenanceNote(newZoteroRef, { threadId });
            }

            // Update local state to switch from Import to Reveal button
            setZoteroItemRef(newZoteroRef);
            setItemExists(true);

            // Check for best attachment
            if (newItem.isRegularItem()) {
                const attachment = await newItem.getBestAttachment();
                setBestAttachment(attachment || null);
            }

            // Select the new item in Zotero
            const contextWindow = tryGetWindowRuntime()?.contextWindow;
            const ZoteroPane = contextWindow && !contextWindow.closed ? contextWindow.ZoteroPane : undefined;
            if (ZoteroPane) {
                ZoteroPane.selectItem(newItem.id);
            }

            logger(`ActionButtons: Successfully imported "${item.title}" (key: ${newItem.key})`, 1);
        } catch (error) {
            logger(`ActionButtons: Failed to import "${item.title}": ${error}`, 1);
            setImportError((current) => current ?? 'The item could not be imported. Try again.');
        } finally {
            setIsImporting(false);
        }
    }, [item, importing, isLoading, store, markExternalReferenceImported, getPendingCreateItemAction, applyAgentActions]);

    // React to cache changes (e.g., when item is deleted and cache is invalidated)
    useEffect(() => {
        let cancelled = false;
        if (cachedRef === undefined) {
            // Not in cache yet - will be handled by the check effect below
            return;
        }

        // Cache was updated (either set to a value or cleared to null)
        setItemExists(cachedRef !== null);
        setZoteroItemRef(cachedRef);

        const libraryId = cachedRef
            ? resolveSearchableLibraryId(cachedRef, searchableLibraryIds)
            : null;
        if (cachedRef && libraryId) {
            void (async () => {
                try {
                    const zoteroItem = await Zotero.Items.getByLibraryAndKeyAsync(
                        libraryId,
                        cachedRef.zotero_key,
                    );
                    if (zoteroItem && zoteroItem.isRegularItem()) {
                        await Zotero.Items.loadDataTypes([zoteroItem], ['itemData', 'childItems']);
                        const attachment = await zoteroItem.getBestAttachment();
                        if (!cancelled) setBestAttachment(attachment || null);
                    } else if (!cancelled) {
                        setBestAttachment(null);
                    }
                } catch (e) {
                    logger(`ActionButtons: Item not loaded for ${cachedRef.library_id}/${cachedRef.zotero_key}: ${e}`);
                    if (!cancelled) setBestAttachment(null);
                }
            })();
        } else {
            // Item was deleted, or its library isn't available here; clear attachment
            setBestAttachment(null);
        }
        return () => { cancelled = true; };
    }, [cachedRef, searchableLibraryIds]);

    // Check cache and validate on mount
    useEffect(() => {
        let cancelled = false;
        if (!sourceId) return;

        // If we have cached data, the above effect handles it
        if (cachedRef !== undefined) {
            return;
        }

        // If not cached and not currently checking, start a check
        if (!isChecking(item)) {
            setIsLoading(true);
            checkReference(item).then(async result => {
                setItemExists(result !== null);
                setZoteroItemRef(result);

                const libraryId = result
                    ? resolveSearchableLibraryId(result, searchableLibraryIds)
                    : null;
                if (result && libraryId) {
                    try {
                        const zoteroItem = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, result.zotero_key);
                        if (zoteroItem && zoteroItem.isRegularItem()) {
                            await Zotero.Items.loadDataTypes([zoteroItem], ['itemData', 'childItems']);
                            const attachment = await zoteroItem.getBestAttachment();
                            if (!cancelled) setBestAttachment(attachment || null);
                        } else if (!cancelled) {
                            setBestAttachment(null);
                        }
                    } catch (e) {
                        logger(`ActionButtons: Item not loaded for ${result.library_id}/${result.zotero_key}: ${e}`);
                        if (!cancelled) setBestAttachment(null);
                    }
                } else {
                    if (!cancelled) setBestAttachment(null);
                }
                if (!cancelled) setIsLoading(false);
            }).catch(() => {
                if (!cancelled) setIsLoading(false);
            });
        } else {
            setIsLoading(true);
        }
        return () => { cancelled = true; };
    }, [item, sourceId, cachedRef, checkReference, isChecking, searchableLibraryIds]);

    // Update loading state when checking state changes
    useEffect(() => {
        const checking = isChecking(item);
        if (checking) {
            setIsLoading(true);
        } else if (cachedRef !== undefined) {
            // Checking completed and we have cached data
            setIsLoading(false);
        }
    }, [isChecking(item), cachedRef, item]);

    // Helper to render a button in different modes
    const renderButton = (
        mode: ExternalReferenceActionMode,
        tooltipContent: string,
        label: string,
        icon: React.ComponentType<{ className?: string }> | (() => React.ReactElement),
        onClick: () => void,
        disabled: boolean,
        ariaLabel?: string,
        iconClassName?: string,
    ) => {
        if (mode === 'none') return null;

        if (mode === 'icon-only') {
            return (
                <Tooltip content={tooltipContent} singleLine>
                    <IconButton
                        variant={buttonVariant}
                        icon={icon}
                        className={`font-color-secondary ${className}`}
                        ariaLabel={ariaLabel || label}
                        onClick={onClick}
                        disabled={disabled}
                        style={{ padding: '2px' }}
                        iconClassName={iconClassName}
                    />
                </Tooltip>
            );
        }

        // mode === 'full'
        return (
            <Tooltip content={tooltipContent} singleLine>
                <Button
                    variant={buttonVariant}
                    icon={icon}
                    className={`font-color-secondary truncate ${className}`}
                    style={{ padding: '1px 4px' }}
                    onClick={onClick}
                    disabled={disabled}
                >
                    {label}
                </Button>
            </Tooltip>
        );
    };

    const hasPdf = item.open_access_url || (itemExists && zoteroItemRef && bestAttachment);
    const showCitedBy = showCitationCount && item.citation_count != null && isOpenAlexWorkId(item.source_id);

    const buttons = (
        <div className="display-flex flex-row items-center gap-3">
            {/* Details button */}
            {renderButton(
                detailsButtonMode,
                'Show details',
                'Details',
                InformationCircleIcon,
                () => {
                    setSelectedReference(item);
                    setIsDetailsVisible(true);
                },
                !item.abstract && !trialDetails(item) && !workDetails(item),
                'Show details',
                detailsButtonMode=='icon-only' ? 'scale-90' : undefined
            )}

            {/* Web button */}
            {renderButton(
                webButtonMode,
                'Open website',
                'Web',
                ArrowUpRightIcon,
                () => websiteUrl ? Zotero.launchURL(websiteUrl) : undefined,
                !websiteUrl,
                'Open website'
            )}

            {/* PDF button - always rendered, disabled when no PDF available */}
            {renderButton(
                pdfButtonMode,
                hasPdf ? 'Open PDF' : 'No PDF available',
                'PDF',
                PdfIcon,
                () => {
                    if (bestAttachment) {
                        viewAttachment(bestAttachment.id);
                    } else if (item.open_access_url) {
                        Zotero.launchURL(item.open_access_url);
                    }
                },
                !hasPdf,
                'Open PDF'
            )}

            {/* Citation count: OpenAlex lists the citing works only for its own ids */}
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
                    Cited by {item.citation_count.toLocaleString()}
                </div>
            )}
            {((
                (itemExists && zoteroItemRef) && revealButtonMode !== 'none') ||
                (!itemExists && importButtonMode !== 'none')
            ) &&
                <div className="flex-1"/>
            }

            {/* Reveal button - shown when item exists in library */}
            {itemExists && zoteroItemRef && renderButton(
                revealButtonMode,
                'Reveal in Zotero',
                'Reveal',
                isLoading ? () => <Spinner className="scale-14 -mr-1" /> : () => <ZoteroIcon icon={ZOTERO_ICONS.SHOW_ITEM} size={9} />,
                () => revealSource(zoteroItemRef),
                isLoading,
                'Reveal in Zotero'
            )}

            {/* Import button - shown when item doesn't exist in library */}
            {!itemExists && renderButton(
                importButtonMode,
                'Import to Zotero',
                'Import',
                (isLoading || importing) ? () => <Spinner className="scale-14 -mr-1" /> : DownloadIcon,
                handleImport,
                isLoading || importing,
                'Import to Zotero'
            )}
        </div>
    );

    if (!importError) return buttons;
    return (
        <div className="display-flex flex-col gap-2">
            {buttons}
            <div className="text-sm font-color-red" role="alert">{importError}</div>
        </div>
    );
};

export default ActionButtons;
