import React, { useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import { actionIcon } from '@beaver/agent-ui/chat/actionPopup';
import {
    whereToStartOptionsAtom,
    whereToStartLoadingAtom,
    whereToStartSelectedActionIdAtom,
    whereToStartTopicAtom,
    whereToStartSubmittingAtom,
    canStartWhereToStartAtom,
    loadWhereToStartOptionsAtom,
    selectStartOptionAtom,
    startSelectedOptionAtom,
    skipWhereToStartAtom,
    StartOption,
} from '../../atoms/whereToStart';
import { libraryItemCountAtom } from '../../atoms/zoteroContext';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import { OnboardingFooter } from './onboarding';
import { Icon } from '../icons/icons';
import PopupOverlayContainer from '../PopupOverlayContainer';
import { logger } from '@beaver/agent-core/platform/logger';

/**
 * "Where should we start?" action launcher. The user selects a curated
 * built-in action derived from local library signals; topic-based actions
 * reveal an inline textarea before launch.
 */

const TOPIC_MAX_LENGTH = 500;

interface StartOptionRowProps {
    option: StartOption;
    isSelected: boolean;
    topic: string;
    disabled: boolean;
    onSelect: () => void;
    onTopicChange: (value: string) => void;
    onStart: () => void;
}

const StartOptionRow: React.FC<StartOptionRowProps> = ({
    option,
    isSelected,
    topic,
    disabled,
    onSelect,
    onTopicChange,
    onStart,
}) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const showTopicInput = isSelected && option.requiresTopic;

    // Focus the topic field when an input-required option is selected.
    useEffect(() => {
        if (showTopicInput) textareaRef.current?.focus();
    }, [showTopicInput]);

    // A topic can already be filled in when the sidebar reopens.
    useEffect(() => {
        const input = textareaRef.current;
        if (!input) return;
        input.style.height = 'auto';
        input.style.height = `${input.scrollHeight}px`;
    }, [showTopicInput, topic]);

    const handleRowKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        // Keys typed in the topic field bubble up here; it needs its own spaces and Enter.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            // A no-input option that is already selected starts on Enter; any
            // other case just (re)selects the row.
            if (isSelected && !option.requiresTopic) onStart();
            else onSelect();
        }
    };

    const handleTopicKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (isImeKeyEvent(e.nativeEvent)) return;
        // Enter starts the run, Shift+Enter inserts a newline (like the chat input).
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onStart();
        }
    };

    return (
        <div
            role="button"
            tabIndex={0}
            aria-pressed={isSelected}
            onClick={onSelect}
            onKeyDown={handleRowKeyDown}
            className={`where-to-start-row display-flex flex-row items-start gap-3 cursor-pointer${isSelected ? ' where-to-start-row-selected' : ''}`}
        >
            <div className="where-to-start-badge display-flex items-center justify-center font-color-secondary text-base">
                <Icon icon={actionIcon({ id: option.actionId, category: option.category })} aria-hidden="true" />
            </div>
            <div className="display-flex flex-col min-w-0 flex-1 where-to-start-row-copy">
                <div className="where-to-start-option-title font-semibold">{option.title}</div>
                {option.description && (
                    <div className="where-to-start-option-description font-color-secondary">{option.description}</div>
                )}
                {showTopicInput && (
                    <div className="where-to-start-topic-wrap user-message-display" onClick={(e) => e.stopPropagation()}>
                        <textarea
                            ref={textareaRef}
                            value={topic}
                            onChange={(event) => onTopicChange(event.target.value)}
                            onKeyDown={handleTopicKeyDown}
                            placeholder={option.argumentHintPlaceholder}
                            className="chat-input"
                            rows={2}
                            maxLength={TOPIC_MAX_LENGTH}
                            disabled={disabled}
                        />
                    </div>
                )}
            </div>
        </div>
    );
};

const WhereToStartPage: React.FC = () => {
    const options = useAtomValue(whereToStartOptionsAtom);
    const isLoading = useAtomValue(whereToStartLoadingAtom);
    const selectedActionId = useAtomValue(whereToStartSelectedActionIdAtom);
    const [topic, setTopic] = useAtom(whereToStartTopicAtom);
    const isSubmitting = useAtomValue(whereToStartSubmittingAtom);
    const canStart = useAtomValue(canStartWhereToStartAtom);
    const load = useSetAtom(loadWhereToStartOptionsAtom);
    const select = useSetAtom(selectStartOptionAtom);
    const start = useSetAtom(startSelectedOptionAtom);
    const skip = useSetAtom(skipWhereToStartAtom);
    const libraryItemCount = useAtomValue(libraryItemCountAtom);
    // Library exclusions change which paper color-code can offer.
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const [isSkipping, setIsSkipping] = useState(false);
    const [footerError, setFooterError] = useState<string | null>(null);

    // Re-run the loader once the library-count probe resolves so empty-library
    // detection (and the color-code target lookup) runs against a known count
    // rather than the pending `null` state.
    useEffect(() => {
        void load();
    }, [load, libraryItemCount, searchableLibraryIds]);

    // Keep the focused topic field mounted while Zotero refreshes library signals.
    const showLoading = options === null || (isLoading && !selectedActionId);

    const handleStart = async () => {
        setFooterError(null);
        try {
            await start();
        } catch (err) {
            logger(`WhereToStartPage: start failed: ${err}`, 1);
            setFooterError('Failed to start. Please try again.');
        }
    };

    const handleSkip = async () => {
        if (isSkipping) return;
        setIsSkipping(true);
        setFooterError(null);
        try {
            await skip();
        } catch (err) {
            logger(`WhereToStartPage: skip failed: ${err}`, 1);
            setFooterError('Failed to connect to Beaver. Please try again.');
        } finally {
            setIsSkipping(false);
        }
    };

    return (
        <div className="first-run-page display-flex flex-col flex-1 min-h-0 min-w-0">
            <style>
                {`
                .where-to-start-options {
                    display: flex;
                    flex-direction: column;
                    gap: 8px;
                }
                .where-to-start-row {
                    padding: 12px 12px;
                    border-radius: 10px;
                    border: 1px solid transparent;
                    transition: background-color 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
                }
                .where-to-start-row:hover {
                    background-color: var(--fill-quinary);
                    transform: translateY(-1px);
                    box-shadow: 0 4px 10px rgba(0,0,0,0.06);
                }
                .where-to-start-row:active {
                    transform: translateY(0);
                    box-shadow: none;
                }
                .where-to-start-row:focus-visible {
                    outline: 2px solid var(--fill-quarternary);
                    outline-offset: 2px;
                }
                .where-to-start-row-selected,
                .where-to-start-row-selected:hover {
                    background-color: var(--fill-quinary);
                    border-color: var(--fill-quarternary);
                    transform: none;
                    box-shadow: none;
                }
                .where-to-start-badge {
                    flex: 0 0 auto;
                    width: 24px;
                    height: 24px;
                    border-radius: 8px;
                    background-color: var(--fill-quinary);
                    font-size: 1.1rem;
                    margin-top: 1px;
                }
                .where-to-start-row-selected .where-to-start-badge {
                    background-color: var(--tag-blue-quarternary);
                    color: var(--tag-blue-primary) !important;
                }
                .where-to-start-row-copy {
                    gap: 4px;
                }
                .where-to-start-option-title {
                    font-size: 1.05rem;
                    line-height: 1.25;
                    color: var(--fill-primary);
                }
                .where-to-start-option-description {
                    font-size: 0.98rem;
                    line-height: 1.35;
                }
                .where-to-start-topic-wrap {
                    margin-top: 10px;
                }
                @media (max-width: 520px) {
                    .where-to-start-row {
                        padding: 11px 8px;
                    }
                    .where-to-start-option-title {
                        font-size: 1rem;
                    }
                    .where-to-start-option-description {
                        font-size: 0.95rem;
                    }
                }
                `}
            </style>

            <div className="first-run-scroll overflow-y-auto scrollbar flex-1 min-h-0">
                <div className="first-run-shell">
                    {/* Top spacer */}
                    <div className="flex-1" style={{ minHeight: '4vh', maxHeight: '6vh' }} />
                    
                    {/* Heading */}
                    <div className="first-run-heading">
                        <div className="first-run-title">Where should we start?</div>
                        <div className="first-run-subtitle">Choose a task to try or skip to chat.</div>
                    </div>

                    {/* Options */}
                    <div className="first-run-card">
                        {showLoading ? (
                            <div className="first-run-loader" aria-label="Loading starting points">
                                <div className="first-run-loader-row" />
                                <div className="first-run-loader-row" />
                                <div className="first-run-loader-row" />
                            </div>
                        ) : options.length === 0 ? (
                            <div className="font-color-secondary text-base p-3">
                                No starting points available.
                            </div>
                        ) : (
                            <div className="where-to-start-options" aria-label="First task options">
                                {options.map((opt) => (
                                    <StartOptionRow
                                        key={opt.actionId}
                                        option={opt}
                                        isSelected={selectedActionId === opt.actionId}
                                        topic={topic}
                                        disabled={isSubmitting || isSkipping}
                                        onSelect={() => select(opt.actionId)}
                                        onTopicChange={setTopic}
                                        onStart={() => void handleStart()}
                                    />
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            <div className="relative">
                <PopupOverlayContainer />
            </div>
            <OnboardingFooter
                message={footerError ?? undefined}
                buttonLabel="Start"
                onButtonClick={() => void handleStart()}
                isLoading={isSubmitting}
                disabled={!canStart || isSkipping}
                showBackButton
                onBackClick={() => void handleSkip()}
                backButtonLabel="Skip"
                backButtonDisabled={isSubmitting || isSkipping}
                backButtonLoading={isSkipping}
                hideBackIcon
            />
        </div>
    );
};

export default WhereToStartPage;
