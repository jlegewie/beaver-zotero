import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { AgentRunStatus, ToolCallPart } from '@beaver/agent-core/agents/types';
import { getToolCallStatusFromResult, toolResultAtom } from '@beaver/agent-core/run-state/atoms';
import {
    AgentAction,
    agentActionsForToolcallAtom,
    isAnnotationAgentAction,
    isNoteAnnotationAgentAction,
} from '../../../agents/agentActions';
import { AnnotationResultData } from '@beaver/agent-core/types/agentActions/annotations';
import { annotationPageIndexes } from '../../../utils/annotationActions';
import { getCurrentPage, getCurrentReader, navigateToAnnotation } from '../../../utils/readerUtils';
import { isLibraryEditable, shortItemTitle } from '../../../../src/utils/zoteroUtils';
import { ZoteroReader } from '../../../utils/annotationUtils';
import { logger } from '@beaver/agent-core/platform/logger';
import { resolveItemReference, resolveLibraryRef } from '../../../../src/utils/libraryIdentity';
import { notifyReferenceUnavailable } from '../sourceActions';
import { ZoteroIcon, ZOTERO_ICONS } from '../../../components/icons/ZoteroIcon';
import {
    Spinner,
    AlertIcon,
    ArrowDownIcon,
    ArrowRightIcon,
    Icon,
    TickIcon,
    CancelIcon,
    HighlighterIcon,
} from '../../../components/icons/icons';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { inFlightProgressMessage } from './agentActionViewHelpers';
import {
    annotationAttachmentTitleAtom,
    annotationPanelStateAtom,
    defaultAnnotationPanelState,
    setAnnotationAttachmentTitleAtom,
    setAnnotationPanelStateAtom,
    toggleAnnotationPanelVisibilityAtom
} from '../../../atoms/messageUIState';
import {
    actionInSession,
    applyAgentActionsAtom,
    agentActionsInProgressAtom,
    rejectAgentActionsAtom,
    undoAgentActionsAtom,
} from '../agentActionExecution';
import { getSessionPort } from '../../../../src/services/agentRuns/runSession';
import { isNoteAnnotationToolResult, isHighlightAnnotationToolResult } from '@beaver/agent-core/run-state/toolResultTypes';

// =============================================================================
// Types
// =============================================================================

type AnnotationAgentAction = AgentAction & {
    proposed_data: {
        title: string;
        comment?: string;
        color?: string;
        library_id: number;
        library_ref?: string;
        attachment_key: string;
        highlight_locations?: any[];
        note_position?: any;
    };
    result_data?: AnnotationResultData;
};

async function delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function navigateToNewlyAppliedAnnotation(
    reader: ZoteroReader | undefined,
    annotation: AnnotationAgentAction,
    result: Pick<AnnotationResultData, 'library_id' | 'zotero_key' | 'library_ref'>
): Promise<void> {
    try {
        if (reader) {
            const targetPageIndex = annotationPageIndexes(annotation as any)[0];
            const currentPageNumber = getCurrentPage(reader as any);
            const currentPageIndex = typeof currentPageNumber === 'number' ? currentPageNumber - 1 : null;
            const shouldPreNavigateToPage = typeof targetPageIndex === 'number'
                && (currentPageIndex === null || Math.abs(currentPageIndex - targetPageIndex) > 1);

            // Retry a few times to allow the internal reader to render/register the new annotation.
            for (let attempt = 0; attempt < 5; attempt++) {
                // Pre-navigate when we're far from the target page
                if (attempt === 1 && shouldPreNavigateToPage && typeof targetPageIndex === 'number') {
                    try {
                        (reader as any).navigate?.({ pageIndex: targetPageIndex });
                    } catch {
                        // Best-effort only
                    }
                }

                try {
                    await (reader as any)?.navigate?.({ annotationID: result.zotero_key });
                    return;
                } catch {
                    // fall through
                }
                try {
                    await (reader as any)?._internalReader?.navigate?.({ annotationID: result.zotero_key });
                    return;
                } catch {
                    // fall through
                }
                try {
                    await (reader as any)?._internalReader?.navigate?.({ annotationId: result.zotero_key });
                    return;
                } catch {
                    await delay(100);
                }
            }
        }
    } catch {
        // Fall back to DB-based navigation below
    }

    // Fallback: look up the annotation item and navigate using the existing helper
    try {
        const resolved = await resolveItemReference({
            library_ref: result.library_ref,
            library_id: result.library_id,
            zotero_key: result.zotero_key,
        });
        if (resolved.status === 'found') {
            await navigateToAnnotation(resolved.item);
        }
    } catch {
        // No-op: navigation is best-effort
    }
}

// =============================================================================
// AnnotationListItem Component
// =============================================================================

interface AnnotationListItemProps {
    annotation: AnnotationAgentAction;
    isBusy: boolean;
    onClick: (annotation: AnnotationAgentAction) => Promise<void>;
    onDelete: (annotation: AnnotationAgentAction) => Promise<void>;
    onReAdd: (annotation: AnnotationAgentAction) => Promise<void>;
    isHovered: boolean;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    className?: string;
}

const AnnotationListItem: React.FC<AnnotationListItemProps> = ({
    annotation,
    isBusy,
    onClick,
    onDelete,
    onReAdd,
    isHovered,
    onMouseEnter,
    onMouseLeave,
    className,
}) => {
    const handleClick = useCallback(() => {
        if (isBusy) return;
        onClick(annotation);
    }, [annotation, isBusy, onClick]);

    const handleReject = useCallback(
        (event: React.SyntheticEvent) => {
            event.stopPropagation();
            if (isBusy) return;
            onDelete(annotation);
        },
        [annotation, isBusy, onDelete]
    );

    const handleReAdd = useCallback(
        (event: React.SyntheticEvent) => {
            event.stopPropagation();
            if (isBusy) return;
            onReAdd(annotation);
        },
        [annotation, isBusy, onReAdd]
    );

    const icon = isNoteAnnotationAgentAction(annotation)
        ? ZOTERO_ICONS.ANNOTATION
        : ZOTERO_ICONS.ANNOTATE_HIGHLIGHT;

    const hasNoApplicationError = annotation.status !== 'error';

    // Determine icon color based on status and annotation color
    const getIconColor = () => {
        const isInactive = annotation.status === 'rejected' || 
                          annotation.status === 'pending' || 
                          annotation.status === 'undone';
        if (annotation.status === 'error') return 'font-color-secondary';
        if (isInactive) return 'font-color-tertiary';
        if (annotation.result_data?.color || annotation.proposed_data.color) {
            const color = annotation.result_data?.color ?? annotation.proposed_data.color;
            return `${color === 'yellow' ? 'opacity-100' : ''} font-color-${color}`;
        }
        return 'font-color-secondary';
    };

    const getTextClasses = () => {
        if (annotation.status === 'rejected' || annotation.status === 'undone') {
            return 'font-color-tertiary line-through';
        }
        if (annotation.status === 'pending') return 'font-color-tertiary';
        return 'font-color-secondary';
    };

    const isInactive = annotation.status === 'rejected' || 
                       annotation.status === 'undone' || 
                       annotation.status === 'error';

    const baseClasses = [
        'px-25',
        'py-15',
        'display-flex',
        'flex-col',
        'gap-1',
        'cursor-pointer',
        'rounded-sm',
        'transition',
        'user-select-none',
    ];

    if (isHovered) baseClasses.push('bg-quinary');
    if (isInactive) baseClasses.push('opacity-60');

    return (
        <div
            className={`${baseClasses.join(' ')} ${className || ''}`}
            onClick={handleClick}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
        >
            <div className="display-flex flex-row items-start gap-3">
                {hasNoApplicationError ? (
                    <ZoteroIcon
                        icon={icon}
                        size={13}
                        className={`flex-shrink-0 mt-020 ${getIconColor()}`}
                    />
                ) : (
                    <Icon
                        icon={AlertIcon}
                        className={`flex-shrink-0 mt-020 ${getIconColor()}`}
                    />
                )}
                <div className="flex-1 min-w-0">
                    <div className={getTextClasses()}>
                        {annotation.proposed_data.title || 'Annotation'}
                    </div>
                </div>

                {/* Applied: show delete button on hover */}
                {annotation.status === 'applied' && (
                    <div className={`display-flex flex-row items-center gap-2 ${isHovered ? 'opacity-100' : 'opacity-0'} transition-opacity`}>
                        <IconButton
                            variant="ghost-secondary"
                            onClick={handleReject}
                            className="p-1"
                            title="Delete annotation"
                            icon={CancelIcon}
                            loading={isBusy}
                        />
                    </div>
                )}

                {/* Rejected/Undone: show re-add button on hover */}
                {(annotation.status === 'rejected' || annotation.status === 'undone') && (
                    <div className={`display-flex flex-row items-center -mr-015 ${isHovered ? 'opacity-100' : 'opacity-0'} transition-opacity`}>
                        <IconButton
                            variant="ghost-secondary"
                            onClick={handleReAdd}
                            className="p-1 scale-13"
                            title="Add annotation"
                            icon={TickIcon}
                            loading={isBusy}
                        />
                    </div>
                )}

                {/* Pending: show both reject and accept buttons on hover */}
                {annotation.status === 'pending' && (
                    <div className={`display-flex flex-row items-center -mr-015 ${isHovered ? 'opacity-100' : 'opacity-0'} transition-opacity`}>
                        <IconButton
                            variant="ghost-tertiary"
                            onClick={handleReject}
                            className="p-1"
                            title="Reject annotation"
                            icon={CancelIcon}
                            loading={isBusy}
                        />
                        <IconButton
                            variant="ghost-tertiary"
                            onClick={handleReAdd}
                            className="p-1 scale-13"
                            title="Add annotation"
                            icon={TickIcon}
                            loading={isBusy}
                        />
                    </div>
                )}
            </div>
        </div>
    );
};

// =============================================================================
// AnnotationToolCallView Component
// =============================================================================

interface AnnotationToolCallViewProps {
    part: ToolCallPart;
    runId: string;
    runStatus: AgentRunStatus;
}

/**
 * Specialized view for annotation tool calls.
 * Combines the header (like ToolCallPartView) with the annotation list,
 * mirroring the design of the old AnnotationToolDisplay component.
 */
export const AnnotationToolCallView: React.FC<AnnotationToolCallViewProps> = ({ part, runId, runStatus }) => {
    const toolCallId = part.tool_call_id;
    const isHighlightAnnotationPart = isHighlightAnnotationToolResult(part.tool_name);
    const isNoteAnnotationPart = isNoteAnnotationToolResult(part.tool_name);

    // Get tool call status from this call's result. Scoped to the call so the
    // card does not re-render on every frame of a streaming response.
    const result = useAtomValue(useMemo(() => toolResultAtom(toolCallId), [toolCallId]));
    const status = getToolCallStatusFromResult(result, runStatus);
    const isInProgress = status === 'in_progress';
    const isCompleted = status === 'completed';
    const isError = status === 'error';

    // Get annotations from agent actions
    const toolcallActions = useAtomValue(useMemo(() => agentActionsForToolcallAtom(toolCallId), [toolCallId]));
    const annotations = useMemo(
        () => toolcallActions.filter(isAnnotationAgentAction) as AnnotationAgentAction[],
        [toolcallActions],
    );
    const totalAnnotations = annotations.length;

    const readOnlyLibrary = annotations.some((action) => {
        // Resolve through the device-portable library_ref (legacy library_id
        // fallback) so a cross-device group annotation is gated on the library it
        // actually targets, not a stale device-local id that may look read-only or
        // missing here. Unresolvable (group not on this device) is surfaced with a
        // clear message at apply time, so don't hide the button on that basis.
        const libraryId = resolveLibraryRef(action.proposed_data);
        return libraryId != null && !isLibraryEditable(libraryId);
    });

    // UI state from atoms (shared across panes)
    const panelStates = useAtomValue(annotationPanelStateAtom);
    const panelState = panelStates[toolCallId] ?? defaultAnnotationPanelState;
    const { resultsVisible } = panelState;
    // The annotations an operation is writing, from this window or another one.
    const inFlight = useAtomValue(agentActionsInProgressAtom);
    const isApplyingAnnotations = annotations.some((annotation) => inFlight.has(annotation.id));
    const attachmentTitle = useAtomValue(useMemo(() => annotationAttachmentTitleAtom(toolCallId), [toolCallId]));

    // State management atoms
    const applyAgentActions = useSetAtom(applyAgentActionsAtom);
    const undoAgentActions = useSetAtom(undoAgentActionsAtom);
    const rejectAgentActions = useSetAtom(rejectAgentActionsAtom);
    const toggleAnnotationPanelVisibility = useSetAtom(toggleAnnotationPanelVisibilityAtom);
    const setAnnotationPanelState = useSetAtom(setAnnotationPanelStateAtom);
    const setAnnotationAttachmentTitle = useSetAtom(setAnnotationAttachmentTitleAtom);

    // Local UI state
    const [isButtonHovered, setIsButtonHovered] = useState(false);
    const [hoveredAnnotationId, setHoveredAnnotationId] = useState<string | null>(null);

    // Computed annotation states
    const somePending = annotations.some((a) => a.status === 'pending');
    const someErrors = annotations.some((a) => a.status === 'error');
    const allErrors = annotations.every((a) => a.status === 'error');
    const appliedCount = annotations.filter((a) => a.status === 'applied').length;
    const rejectedCount = annotations.filter((a) => a.status === 'rejected' || a.status === 'undone').length;

    // Derived states for UI
    const hasAnnotationsToShow = totalAnnotations > 0;
    const canToggleResults = isCompleted && hasAnnotationsToShow && !allErrors;
    const showApplyButton = isCompleted && (somePending || someErrors) && !isApplyingAnnotations && !readOnlyLibrary;

    // Fetch attachment title. Keyed on the first annotation, the one it is read
    // from: `annotations` is a new array on every render.
    const firstAnnotation = annotations[0];
    useEffect(() => {
        const fetchTitle = async () => {
            if (!firstAnnotation) return;
            const resolved = await resolveItemReference({
                library_ref: firstAnnotation.proposed_data.library_ref,
                library_id: firstAnnotation.proposed_data.library_id,
                zotero_key: firstAnnotation.proposed_data.attachment_key,
            });
            if (resolved.status === 'found') {
                const title = await shortItemTitle(resolved.item);
                setAnnotationAttachmentTitle({ key: toolCallId, title });
            }
        };
        if (!attachmentTitle) {
            fetchTitle();
        }
    }, [firstAnnotation, attachmentTitle, toolCallId, setAnnotationAttachmentTitle]);

    // Toggle visibility
    const toggleResults = useCallback(() => {
        if (canToggleResults) {
            toggleAnnotationPanelVisibility(toolCallId);
        }
    }, [canToggleResults, toolCallId, toggleAnnotationPanelVisibility]);

    /**
     * Add annotations to the PDF, as an operation of the chat's session: this
     * window's reader places them (it opens their PDF first), and every window
     * shows them in progress. `annotationId` adds that one only.
     */
    const handleApplyAnnotations = useCallback(async (annotationId?: string) => {
        const toApply = annotations.filter((a) => a.status !== 'applied' && (!annotationId || a.id === annotationId));
        if (toApply.length === 0) return;
        const chat = getSessionPort();
        try {
            const { applied } = await applyAgentActions({ actions: toApply, runId, chat });
            setAnnotationPanelState({ key: toolCallId, updates: { resultsVisible: true } });
            // Show the annotation added: the one clicked, else the first.
            const target = annotations.find((a) => a.id === (annotationId ?? applied[0]));
            const result = target && applied.includes(target.id) ? actionInSession(chat, target.id)?.result_data : undefined;
            if (target && result?.zotero_key) {
                await navigateToNewlyAppliedAnnotation(getCurrentReader() as ZoteroReader | undefined, target, result as AnnotationResultData);
            }
        } catch (error) {
            logger(`AnnotationToolCallView: unexpected error: ${error}`, 1);
        }
    }, [annotations, runId, toolCallId, applyAgentActions, setAnnotationPanelState]);

    /**
     * Handle clicking on an annotation - navigate if applied, re-add if not
     */
    const handleAnnotationClick = useCallback(async (annotation: AnnotationAgentAction) => {
        if (annotation.status === 'applied' && annotation.result_data?.zotero_key) {
            const resolved = await resolveItemReference({
                library_ref: annotation.result_data.library_ref,
                library_id: annotation.result_data.library_id,
                zotero_key: annotation.result_data.zotero_key,
            });
            if (resolved.status === 'found') {
                await navigateToAnnotation(resolved.item);
            } else {
                notifyReferenceUnavailable('annotation', resolved.status === 'library_unavailable' ? 'library_unavailable' : 'missing');
            }
        } else if (annotation.status !== 'applied') {
            await handleApplyAnnotations(annotation.id);
        }
    }, [handleApplyAnnotations]);

    /**
     * Delete or reject an annotation
     */
    const handleDelete = useCallback(async (annotation: AnnotationAgentAction) => {
        if (annotation.status === 'applied' && annotation.result_data?.zotero_key) {
            await undoAgentActions({ actions: [annotation] }).catch((error) => {
                logger(`AnnotationToolCallView: undo failed: ${error}`, 1);
            });
        } else {
            rejectAgentActions({ actions: [annotation] });
        }
    }, [rejectAgentActions, undoAgentActions]);

    /**
     * Re-add an annotation
     */
    const handleReAdd = useCallback(async (annotation: AnnotationAgentAction) => {
        await handleApplyAnnotations(annotation.id);
    }, [handleApplyAnnotations]);

    /**
     * Reject all pending annotations
     */
    const handleRejectAll = useCallback(() => {
        rejectAgentActions({ actions: annotations.filter((a) => a.status === 'pending' || a.status === 'error') });
    }, [annotations, rejectAgentActions]);

    // Determine icon based on state
    const getIcon = () => {
        if (isInProgress || isApplyingAnnotations) return Spinner;
        if (isError || allErrors) return AlertIcon;
        if (isCompleted) {
            if (resultsVisible) return ArrowDownIcon;
            if (isButtonHovered && hasAnnotationsToShow) return ArrowRightIcon;
            if (!hasAnnotationsToShow) return AlertIcon;
            return HighlighterIcon;
        }
        return HighlighterIcon;
    };

    // Button text
    const getButtonText = () => {
        const annotationCount = status === 'completed' ? `${totalAnnotations} ` : "";
        if (isHighlightAnnotationPart) return isError ? 'Highlights: Error' : `${annotationCount}Highlight${totalAnnotations === 1 ? '' : 's'}`;
        if (isNoteAnnotationPart) return isError ? 'Notes: Error' : `${annotationCount}Note${totalAnnotations === 1 ? '' : 's'}`;
        if (isError) return 'Annotations: Error';
        return 'Annotations';
    };

    const isButtonDisabled = isInProgress || isError || (isCompleted && !hasAnnotationsToShow);

    // Backend-side wait on Zotero (a slow save), reported while the call is open.
    const progressMessage = inFlightProgressMessage(part.progress, isInProgress);

    return (
        <div
            id={`tool-${toolCallId}`}
            className="border-card rounded-card display-flex flex-col min-w-0"
        >
            {/* Header */}
            <div
                className={`
                    display-flex flex-row bg-senary py-15 px-25
                    ${resultsVisible && hasAnnotationsToShow ? 'border-bottom-quinary' : ''}
                `}
                onMouseEnter={() => setIsButtonHovered(true)}
                onMouseLeave={() => setIsButtonHovered(false)}
            >
                <button
                    type="button"
                    className={`variant-ghost-secondary display-flex flex-row py-15 gap-2 text-left min-w-0 ${canToggleResults ? 'cursor-pointer' : ''} ${isError ? 'font-color-warning' : ''}`}
                    style={{ fontSize: '0.95rem', background: 'transparent', border: 0, padding: 0 }}
                    aria-expanded={resultsVisible}
                    aria-controls={`annotation-list-${toolCallId}`}
                    onClick={toggleResults}
                    disabled={isButtonDisabled && !canToggleResults}
                >
                    <div className="display-flex flex-row gap-2 min-w-0">
                        <div className="flex-1 display-flex mt-010">
                            <Icon icon={getIcon()} />
                        </div>
                        <div className={`display-flex whitespace-nowrap ${isInProgress ? 'shimmer-text' : ''}`}>
                            {getButtonText()}
                        </div>
                        {progressMessage && (
                            <div className="two-line-header font-color-tertiary min-w-0 shimmer-text">
                                {progressMessage}
                            </div>
                        )}
                        {/* Annotation metrics */}
                        {isCompleted && hasAnnotationsToShow && (
                            <div className="display-flex flex-row items-center gap-1">
                                {appliedCount > 0 && (
                                    <div className="font-color-green text-sm">+{appliedCount}</div>
                                )}
                                {rejectedCount > 0 && (
                                    <div className="font-color-tertiary text-sm">-{rejectedCount}</div>
                                )}
                            </div>
                        )}
                    </div>
                </button>
                <div className="flex-1" />

                {readOnlyLibrary && (
                    <div className="text-sm font-color-tertiary mt-015">
                        Read-only library
                    </div>
                )}

                {showApplyButton && (
                    <div className="display-flex flex-row items-center gap-3 mr-015">
                        <Tooltip content={attachmentTitle} showArrow singleLine>
                            <div className="text-sm truncate font-color-tertiary" style={{ maxWidth: '135px' }}>
                                {attachmentTitle}
                            </div>
                        </Tooltip>
                        <Tooltip content="Reject all" showArrow singleLine>
                            <IconButton
                                icon={CancelIcon}
                                variant="ghost-secondary"
                                iconClassName="font-color-red"
                                onClick={handleRejectAll}
                            />
                        </Tooltip>
                        <Tooltip content="Add annotations" showArrow singleLine>
                            <IconButton
                                icon={TickIcon}
                                variant="ghost-secondary"
                                iconClassName="font-color-green scale-14"
                                onClick={() => handleApplyAnnotations()}
                            />
                        </Tooltip>
                    </div>
                )}

                {!showApplyButton && !readOnlyLibrary && attachmentTitle && (
                    <div className="text-sm truncate font-color-tertiary mt-015" style={{ maxWidth: '155px' }}>
                        {attachmentTitle}
                    </div>
                )}
            </div>

            {/* Annotation list */}
            {resultsVisible && hasAnnotationsToShow && isCompleted && (
                <div className="display-flex flex-col gap-1" id={`annotation-list-${toolCallId}`}>
                    {annotations.map((annotation, index) => (
                        <AnnotationListItem
                            key={annotation.id}
                            annotation={annotation}
                            isBusy={inFlight.has(annotation.id)}
                            onClick={handleAnnotationClick}
                            onDelete={handleDelete}
                            onReAdd={handleReAdd}
                            isHovered={hoveredAnnotationId === annotation.id}
                            onMouseEnter={() => setHoveredAnnotationId(annotation.id)}
                            onMouseLeave={() => setHoveredAnnotationId(null)}
                            className={index === 0 ? 'pt-2' : ''}
                        />
                    ))}
                </div>
            )}
        </div>
    );
};

export default AnnotationToolCallView;
