import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * The shimmering status line, cut with a visible ellipsis.
 *
 * Drawn by hand because the shimmer paints its text through a transparent
 * fill, and Gecko paints `text-overflow`'s marker the same way — the line
 * looked cut off. The text itself is clipped, and a plain "…" in the line's
 * own color follows it whenever the text does not fit.
 */
const StatusLine: React.FC<{ text: string }> = ({ text }) => {
    const textRef = useRef<HTMLSpanElement>(null);
    const [clipped, setClipped] = useState(false);

    useLayoutEffect(() => {
        const el = textRef.current;
        const win = el?.ownerDocument.defaultView;
        if (!el || !win) return;
        const measure = () => setClipped(el.scrollWidth > el.clientWidth + 1);
        measure();
        const observer = new win.ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [text]);

    return (
        <span className="beaver-run-status-popup__status" title={text}>
            <span ref={textRef} className="shimmer-text beaver-run-status-popup__status-text">{text}</span>
            {clipped && <span aria-hidden="true">…</span>}
        </span>
    );
};
import { useAtomValue } from 'jotai';
import { isQuickPromptOpenAtom, isSidebarVisibleAtom, isThreadListViewAtom } from '../../atoms/ui';
import { historyKindAtom } from '../../atoms/historyKind';
import { tryGetWindowRuntime } from '../../runtime/windowRuntime';
import { runStatusPopupForceVisibleAtom } from '../../atoms/runStatusPopup';
import { eventManager } from '../../events/eventManager';
import { store } from '../../store';
import {
    AlertIcon,
    ArrowUpRightIcon,
    ArrowRightIcon,
    CancelIcon,
    ArrowDownIcon,
    DocumentValidationIcon,
    DollarCircleIcon,
    HelpCircleIcon,
    Icon,
    LibraryIcon,
} from '../icons/icons';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import RunPermissionButton from '../ui/buttons/RunPermissionButton';
import AskUserQuestionCard from '@beaver/agent-ui/chat/AskUserQuestionCard';
import BatchApprovalCard from '@beaver/agent-ui/chat/BatchApprovalCard';
import { LayersIcon, TableIcon } from '@beaver/agent-ui/icons';
import { RECONNECT_HELD_CAPTION, RECONNECT_UNAVAILABLE_TOOLTIP } from '@beaver/agent-core/transport/connectionFailure';
import BatchProgressPanel from '../input/BatchProgressPanel';
import { getAgentActionToolIcon } from '../../host/zotero/components/agentActionViewHelpers';
import RunPulse from './RunPulse';
import { useRunStatusStack } from './useRunStatusStack';
import { useOtherChatCard } from './useOtherChatCard';
import { applyFrozenOrder, fanStack, foldStack, hasAttentionDot, type StackCard, type StackChip } from './runStatusStack';
import type {
    ApprovalCard,
    BackgroundCard,
    BackgroundState,
    BatchCard,
    CompletedCard,
    CreditCard,
    QuestionCard,
    RunningCard,
    RunStatusPopupCard,
    TableReviewCard,
} from './runStatusPopupModel';

/** The compact control sizing the card's footer buttons share. */
const FOOTER_BUTTON_STYLE: React.CSSProperties = { padding: '2px 10px', fontSize: '0.875rem', whiteSpace: 'nowrap' };

/** Every state's mark shares one footprint, the pulse included. */
const MARK_SIZE = 16;

const Mark: React.FC<{ icon: React.FC<React.SVGProps<SVGSVGElement>>; className?: string }> = ({ icon, className = '' }) => (
    <Icon icon={icon} size={MARK_SIZE} className={className} />
);

/** The chat lists' attention dot: a chat that waits on the user, or has a response they have not seen. */
const AttentionDot: React.FC = () => <span className="thread-attention-dot" aria-hidden="true" />;

/**
 * Whether a click on the card should open Beaver. Buttons, menus and the
 * artifact rows carry their own actions, so a click that lands on one of
 * them — or inside a menu they opened — is theirs.
 */
function isCardBackgroundClick(event: React.MouseEvent<HTMLElement>): boolean {
    const target = event.target as Element | null;
    return !target?.closest(
        'button, a, input, textarea, label, [role="menu"], [role="menuitem"], [role="menuitemradio"], [data-run-status-popup-interactive]',
    );
}

/** Keep short errors fully visible; fade only text that exceeds three lines. */
const ErrorPreview: React.FC<{ text: string }> = ({ text }) => {
    const ref = useRef<HTMLDivElement>(null);
    const [clipped, setClipped] = useState(false);
    useLayoutEffect(() => {
        const el = ref.current;
        const win = el?.ownerDocument.defaultView;
        if (!el || !win) return;
        const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
        measure();
        const observer = new win.ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [text]);
    return (
        <div ref={ref} title={text} className={`beaver-run-status-popup__error-preview${clipped ? ' beaver-run-status-popup__error-preview--clipped' : ''}`}>
            {text}
        </div>
    );
};

/**
 * A card's second line as text: what it waits on or how it ended ("Create
 * Collection · School choice"). Up to two lines, so the part that names the
 * thing survives; the whole text is the tooltip.
 */
const DetailText: React.FC<{ text: string }> = ({ text }) => (
    <span className="beaver-run-status-popup__detail-text" title={text}>{text}</span>
);

const Header: React.FC<{
    card: RunStatusPopupCard;
    title?: string;
    leading: React.ReactNode;
    /** The second line; null for a card whose title is the whole story. */
    detail: React.ReactNode;
    detailClassName?: string;
    /** Offer the close button; off for a card whose own controls are the way out. */
    closable?: boolean;
}> = ({ card, title = card.threadName, leading, detail, detailClassName = 'font-color-secondary', closable = true }) => (
    <div className="beaver-run-status-popup__header">
        <div className="beaver-run-status-popup__leading">{leading}</div>
        <div className="beaver-run-status-popup__text">
            <div className="beaver-run-status-popup__title font-color-primary" title={title} dir="auto">
                {title}
            </div>
            {detail !== null && (
                <div className={`beaver-run-status-popup__detail ${detailClassName}`}>{detail}</div>
            )}
        </div>
        {/* Shown on hover so the card stays quiet; closing is remembered for
            this card only (see the hook), so the run's next request still
            gets through. */}
        {closable && (
            <div className="beaver-run-status-popup__trailing beaver-run-status-popup__dismiss">
                <IconButton
                    icon={CancelIcon}
                    variant="ghost-secondary"
                    onClick={card.onDismiss}
                    ariaLabel="Close"
                />
            </div>
        )}
    </div>
);

/** The one button of a card that sends the user to its chat, named for what waits there. */
const OpenChatFooter: React.FC<{ label: string; onOpen: () => void }> = ({ label, onOpen }) => (
    <div className="beaver-run-status-popup__footer">
        <div className="flex-1" />
        <Button variant="outline" style={FOOTER_BUTTON_STYLE} rightIcon={ArrowRightIcon} onClick={onOpen}>
            {label}
        </Button>
    </div>
);

/** Why a decision card's buttons are held back: the run's connection is being recovered. */
const ReconnectingLine: React.FC<{ text: string }> = ({ text }) => (
    <div className="beaver-run-status-popup__reconnecting font-color-secondary">
        <StatusLine text={text} />
    </div>
);

/** Live batch progress, drawn under the header of the cards that keep the run's work visible. */
interface WithBatchProgress {
    batchProgress: React.ReactNode;
}

/**
 * The run at work, or the table it proposes: reviewed and edited in the
 * sidebar, so that card points there. One view for both keeps the batch
 * progress mounted as the run moves on to a table, with the summary of a
 * batch it just finished still open.
 */
const RunningView: React.FC<{ card: RunningCard | TableReviewCard } & WithBatchProgress> = ({ card, batchProgress }) => (
    <>
        {card.kind === 'table' ? (
            <Header
                card={card}
                leading={<Mark icon={TableIcon} className="font-color-secondary" />}
                detail={<DetailText text={card.label} />}
                detailClassName="font-color-primary"
            />
        ) : (
            <Header
                card={card}
                leading={<RunPulse />}
                detail={<StatusLine text={card.statusLine} />}
            />
        )}
        {batchProgress}
        {card.kind === 'table' && <OpenChatFooter label="Review in chat" onOpen={card.onOpen} />}
    </>
);

const ApprovalView: React.FC<{ card: ApprovalCard } & WithBatchProgress> = ({ card, batchProgress }) => (
    <>
        <Header
            card={card}
            leading={(
                <Mark
                    icon={card.actionType ? getAgentActionToolIcon(card.actionType) : LibraryIcon}
                    className="font-color-secondary"
                />
            )}
            detail={<DetailText text={card.label} />}
            detailClassName="font-color-primary"
        />
        {batchProgress}
        <div className="beaver-run-status-popup__footer">
            {card.reconnectingLine ? (
                <ReconnectingLine text={card.reconnectingLine} />
            ) : card.permission && (
                <div className="beaver-run-status-popup__permission">
                    <RunPermissionButton
                        mode={card.permission.mode}
                        onChange={card.permission.onChange}
                        pendingCoveredCount={card.permission.pendingCoveredCount}
                        disabled={card.decideDisabled}
                    />
                </div>
            )}
            <div className="flex-1" />
            <Button
                variant="outline"
                style={FOOTER_BUTTON_STYLE}
                onClick={() => card.onDecide(false)}
                disabled={card.decideDisabled}
                title={card.reconnectingLine ? RECONNECT_UNAVAILABLE_TOOLTIP : undefined}
            >
                {card.rejectLabel}
            </Button>
            <Button
                data-run-status-approve
                variant="solid"
                style={FOOTER_BUTTON_STYLE}
                onClick={() => card.onDecide(true)}
                disabled={card.decideDisabled}
                title={card.reconnectingLine ? RECONNECT_UNAVAILABLE_TOOLTIP : undefined}
            >
                {card.approveLabel}
            </Button>
        </div>
    </>
);

const CreditView: React.FC<{ card: CreditCard }> = ({ card }) => (
    <>
        <Header
            card={card}
            leading={<Mark icon={DollarCircleIcon} className="font-color-secondary" />}
            detail={<DetailText text={card.title} />}
            detailClassName="font-color-primary"
        />
        <div className="beaver-run-status-popup__body font-color-secondary">{card.message}</div>
        <div className="beaver-run-status-popup__footer">
            {card.reconnectingLine && <ReconnectingLine text={card.reconnectingLine} />}
            <div className="flex-1" />
            <Button
                variant="outline"
                style={FOOTER_BUTTON_STYLE}
                onClick={() => card.onDecide(false)}
                disabled={card.decideDisabled}
                title={card.reconnectingLine ? RECONNECT_UNAVAILABLE_TOOLTIP : undefined}
            >
                {card.declineLabel}
            </Button>
            <Button
                data-run-status-approve
                variant="solid"
                style={FOOTER_BUTTON_STYLE}
                onClick={() => card.onDecide(true)}
                disabled={card.decideDisabled}
                title={card.reconnectingLine ? RECONNECT_UNAVAILABLE_TOOLTIP : undefined}
            >
                {card.approveLabel}
            </Button>
        </div>
    </>
);

/**
 * A card whose request is too large for a card behind the front one (a
 * batch to start, a question to answer), or is made in the sidebar only (a
 * proposed table): what it waits on, and a button that opens the chat, where
 * the request is answered in full. The front card draws a batch or a
 * question itself.
 */
const AnswerInChatView: React.FC<{ card: RunStatusPopupCard; icon: React.FC<React.SVGProps<SVGSVGElement>>; detail: string; action: string }> = ({ card, icon, detail, action }) => (
    <>
        <Header
            card={card}
            leading={<Mark icon={icon} className="font-color-secondary" />}
            detail={<DetailText text={detail} />}
            detailClassName="font-color-primary"
        />
        <OpenChatFooter label={action} onOpen={card.onOpen} />
    </>
);

/**
 * The batch is approved right here, with the same card the composer shows
 * for it: the backend's title, scope, goal and warnings, the coverage choice,
 * and a field for instructions. Under the popup's header, which names the
 * chat, without a close button: the run is blocked on this decision, and
 * Cancel is the way out of it. While the run's connection is recovered both
 * answers are held back, and the card offers Stop instead. Keyed on the
 * request so a new one starts from a fresh draft. Behind the front card
 * (`compact`), it only names the batch.
 *
 * Its controls are all buttons, links and fields, which the card's click
 * handler leaves alone on its own, so the copy around them still opens
 * Beaver like any other card's background.
 */
const BatchView: React.FC<{ card: BatchCard; compact: boolean }> = ({ card, compact }) => compact ? (
    <AnswerInChatView card={card} icon={LayersIcon} detail={`Start Batch · ${card.approval.title}`} action="Review in chat" />
) : (
    <>
        <Header
            card={card}
            leading={<Mark icon={LayersIcon} className="font-color-secondary" />}
            detail={null}
            closable={false}
        />
        <div className="beaver-run-status-popup__embedded">
            <BatchApprovalCard
                key={card.approval.approvalId}
                approval={card.approval}
                onSubmit={card.onSubmit}
                disabled={card.disabled}
                heldCaption={card.disabled ? RECONNECT_HELD_CAPTION : undefined}
                onStop={card.onStop}
                hideIcon
            />
        </div>
    </>
);

/** What a question card behind the front one says it asks. */
function questionSummary(question: QuestionCard['question']): string {
    const asked = question.title || question.questions[0]?.question;
    return asked || 'Waiting for your answer to a question';
}

/**
 * The question is answered right here, with the same card the composer shows
 * for it. Without Stop: a corner popup is not the place to abandon a run.
 * Behind the front card (`compact`), it only says what it asks.
 */
const QuestionView: React.FC<{ card: QuestionCard; compact: boolean }> = ({ card, compact }) => compact ? (
    <AnswerInChatView card={card} icon={HelpCircleIcon} detail={questionSummary(card.question)} action="Answer in chat" />
) : (
    <>
        <Header
            card={card}
            leading={<Mark icon={HelpCircleIcon} className="font-color-secondary" />}
            detail={null}
        />
        <div className="beaver-run-status-popup__embedded beaver-run-status-popup__embedded--own-clicks" data-run-status-popup-interactive>
            <AskUserQuestionCard
                key={card.question.questionId}
                pendingQuestion={card.question}
                onSubmit={card.onSubmit}
                disabled={card.disabled}
                heldCaption={card.disabled ? RECONNECT_HELD_CAPTION : undefined}
            />
        </div>
    </>
);

/** The run error display's icon for a response that did not finish; a clean finish wears the attention dot. */
const ENDED_MARK: Record<Exclude<CompletedCard['outcome'], 'completed'>, { icon: React.FC<React.SVGProps<SVGSVGElement>>; className: string }> = {
    error: { icon: AlertIcon, className: 'font-color-red' },
    canceled: { icon: AlertIcon, className: 'font-color-secondary' },
};

/**
 * The chat's finished response: how it ended, what it made (its artifact
 * rows, imports and changes, in front only), and the button that opens it. A
 * clean finish wears the attention dot, as every response the user has not
 * seen does in the popup.
 */
const CompletedView: React.FC<{ card: CompletedCard; compact: boolean }> = ({ card, compact }) => {
    const hasRows = !compact && (card.artifacts.length > 0 || card.imports !== null || card.changes !== null);
    return (
        <>
            <Header
                card={card}
                leading={card.outcome === 'completed'
                    ? <AttentionDot />
                    : <Mark icon={ENDED_MARK[card.outcome].icon} className={ENDED_MARK[card.outcome].className} />}
                detail={<DetailText text={card.detail} />}
                detailClassName={card.outcome === 'error' ? 'font-color-primary' : 'font-color-secondary'}
            />
            {card.outcome === 'error' && card.errorMessage && (
                <div className="beaver-run-status-popup__error-body font-color-secondary">
                    <ErrorPreview text={card.errorMessage} />
                </div>
            )}
            {hasRows && (
                <div className="beaver-run-status-popup__rows">
                    {card.artifacts.map((artifact) => (
                        <button
                            key={artifact.key}
                            type="button"
                            className="beaver-run-status-popup__row"
                            onClick={artifact.open ?? card.onOpen}
                            title={artifact.title ?? artifact.label}
                        >
                            <Icon icon={getAgentActionToolIcon(artifact.actionType)} className="font-color-secondary" />
                            <span className="beaver-run-status-popup__row-text">
                                <span className="font-color-primary font-medium">{artifact.label}</span>
                                {artifact.title && <span className="font-color-secondary"> {artifact.title}</span>}
                            </span>
                            <Icon icon={ArrowUpRightIcon} className="font-color-tertiary beaver-run-status-popup__row-arrow" />
                        </button>
                    ))}
                    {card.hiddenArtifactCount > 0 && (
                        <button type="button" className="beaver-run-status-popup__row" onClick={card.onOpen}>
                            <span className="beaver-run-status-popup__row-text font-color-secondary">
                                {`+${card.hiddenArtifactCount} more`}
                            </span>
                        </button>
                    )}
                    {card.imports !== null && (
                        <button type="button" className="beaver-run-status-popup__row" onClick={card.onReviewImports}>
                            <Icon icon={DocumentValidationIcon} className="font-color-secondary" />
                            <span className="beaver-run-status-popup__row-text beaver-run-status-popup__row-text--fixed font-color-primary">Review imports</span>
                            <span className="beaver-run-status-popup__row-trail font-color-tertiary" title={card.imports}>
                                {card.imports}
                            </span>
                        </button>
                    )}
                    {card.changes !== null && (
                        <button type="button" className="beaver-run-status-popup__row" onClick={card.onReviewChanges}>
                            <Icon icon={LibraryIcon} className="font-color-secondary" />
                            <span className="beaver-run-status-popup__row-text beaver-run-status-popup__row-text--fixed font-color-primary">Review library changes</span>
                            {card.changes && (
                                <span className="beaver-run-status-popup__row-trail font-color-tertiary" title={card.changes}>
                                    {card.changes}
                                </span>
                            )}
                        </button>
                    )}
                </div>
            )}
            <OpenChatFooter label="Open chat" onOpen={card.onOpen} />
        </>
    );
};

/** Another chat's mark for a response that did not finish, in the slot the shown chat's marks use. */
const BACKGROUND_MARK: Record<Exclude<BackgroundState, 'responding' | 'needs-input' | 'finished'>, { icon: React.FC<React.SVGProps<SVGSVGElement>>; className: string }> = {
    failed: ENDED_MARK.error,
    interrupted: ENDED_MARK.canceled,
};

/**
 * Another chat: what it is doing, in the chat lists' words, for a chat whose
 * session is not reachable here (its run ended or parked on its cards). Its
 * button, named for what waits in the chat, opens it in the sidebar, as the
 * card does; a chat that is responding needs nothing and has none. A chat
 * with a run going gets the full card instead (`OtherChatCard`).
 */
const BackgroundView: React.FC<{ card: BackgroundCard }> = ({ card }) => {
    // The chat lists' marks: the dot for a chat waiting on the user and for a
    // new response, an alert for one that failed or was stopped.
    const leading = card.state === 'responding'
        ? <RunPulse />
        : card.state === 'needs-input' || card.state === 'finished'
            ? <AttentionDot />
            : <Mark icon={BACKGROUND_MARK[card.state].icon} className={BACKGROUND_MARK[card.state].className} />;
    return (
        <>
            <Header
                card={card}
                leading={leading}
                detail={<DetailText text={card.label} />}
                detailClassName={card.state === 'needs-input' ? 'font-color-primary' : 'font-color-secondary'}
            />
            {card.action && <OpenChatFooter label={card.action} onOpen={card.onOpen} />}
        </>
    );
};

/** The cards that draw the run's batch progress: the run is working, or waiting on one of its changes or its table. */
function showsBatchProgress(card: RunStatusPopupCard): boolean {
    return card.kind === 'running' || card.kind === 'table' || card.kind === 'approval';
}

const CardView: React.FC<{ card: RunStatusPopupCard; compact: boolean } & WithBatchProgress> = ({ card, compact, batchProgress }) => {
    switch (card.kind) {
        case 'running':
        case 'table': return <RunningView card={card} batchProgress={batchProgress} />;
        case 'approval': return <ApprovalView card={card} batchProgress={batchProgress} />;
        case 'credit': return <CreditView card={card} />;
        case 'batch': return <BatchView card={card} compact={compact} />;
        case 'question': return <QuestionView card={card} compact={compact} />;
        case 'completed': return <CompletedView card={card} compact={compact} />;
        case 'background': return <BackgroundView card={card} />;
    }
};

/**
 * The card's frame, sized to its content through a measured height so a
 * change of state grows or shrinks it smoothly rather than snapping. The
 * first paint is not animated: a card appearing should not unfold from zero.
 */
const AnimatedCard: React.FC<{ card: RunStatusPopupCard; shown: boolean; children: React.ReactNode }> = ({ card, shown, children }) => {
    const cardRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const element = cardRef.current;
        if (element?.ownerDocument.hasFocus() && element.ownerDocument.activeElement === element) {
            element.querySelector<HTMLElement>('[data-run-status-approve]:not(:disabled)')?.focus();
        }
    }, [card.kind]);
    const [height, setHeight] = useState<number | null>(null);
    // The height as last measured, so a measurement that finds it unchanged
    // does not reach the setter: a setter called with the current value still
    // schedules a re-render while the component has a store update pending.
    const heightRef = useRef<number | null>(null);
    const [settled, setSettled] = useState(false);
    const observed = useRef<{ element: HTMLElement; disconnect: () => void } | null>(null);

    // Measurement is subscribed to the content element: its size changes with
    // every state the card moves through and with content arriving on its own
    // (a tool label's item name), and the observer reports both from the
    // browser's layout pass rather than after each render. The first
    // measurement is taken as the element attaches, so the card is drawn at
    // its height from the start.
    const innerRef = useCallback((inner: HTMLDivElement | null) => {
        if (observed.current?.element === inner) return;
        observed.current?.disconnect();
        observed.current = null;
        if (!inner) return;
        const win = inner.ownerDocument.defaultView;
        if (!win) return;
        const measure = () => {
            const next = inner.getBoundingClientRect().height;
            if (next === heightRef.current) return;
            heightRef.current = next;
            setHeight(next);
        };
        measure();
        // Second frame: the first measurement is drawn without a transition,
        // and every change after it is animated.
        const frame = win.requestAnimationFrame(() => setSettled(true));
        const observer = new win.ResizeObserver(measure);
        observer.observe(inner);
        observed.current = {
            element: inner,
            disconnect: () => {
                win.cancelAnimationFrame(frame);
                observer.disconnect();
            },
        };
    }, []);

    const handleClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
        if (isCardBackgroundClick(event)) card.onOpen();
    }, [card]);

    const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
        if (event.target !== event.currentTarget || event.defaultPrevented || isImeKeyEvent(event.nativeEvent) || event.repeat) return;
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            card.onOpen();
        }
    }, [card]);

    return (
        <div
            ref={cardRef}
            className={`beaver-run-status-popup__card beaver-run-status-popup__card--${card.kind} ${settled ? 'beaver-run-status-popup__card--settled' : ''}`}
            style={{ height: height ?? undefined }}
            role="button"
            tabIndex={0}
            aria-label={`Open chat: ${card.threadName}`}
            data-run-status-shown={shown ? '' : undefined}
            onClick={handleClick}
            onKeyDown={handleKeyDown}
        >
            <div ref={innerRef} className="beaver-run-status-popup__content">
                {children}
            </div>
        </div>
    );
};

/**
 * Another chat's card while its run goes on: the card the shown chat would
 * get, read from that chat's session and answered here, or `summary` while
 * the session cannot be reached.
 */
const OtherChatCard: React.FC<{ live: { sessionId: string; threadId: string }; summary: BackgroundCard; compact: boolean }> = ({ live, summary, compact }) => {
    const card = useOtherChatCard(live.sessionId, live.threadId, summary);
    return (
        <AnimatedCard card={card} shown={false}>
            <CardView card={card} compact={compact} batchProgress={null} />
        </AnimatedCard>
    );
};

/**
 * Keeps the order the user sees while the pointer is over the popup or
 * focus is in it, so a card does not move under a click: cards keep their
 * places, new ones join behind. The order catches up once both leave, and
 * whenever `composing` changes: the composer's own send or close is not a
 * reason to hold the stack (the run it starts takes the front).
 */
function useFrozenOrder(cards: StackCard[], visible: boolean, composing: boolean) {
    const [frozen, setFrozen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const pointerInside = useRef(false);
    // The order last drawn: while frozen, each draw starts from it.
    const shownOrder = useRef<string[] | null>(null);
    const ordered = applyFrozenOrder(cards, frozen ? shownOrder.current : null);
    shownOrder.current = ordered.map((card) => card.id);

    // Focus is read from the document rather than tracked by events: a
    // control removed while focused (a card's close button) sends no blur.
    const update = useCallback(() => {
        const root = rootRef.current;
        const focusInside = !!root && root.contains(root.ownerDocument.activeElement);
        setFrozen(pointerInside.current || focusInside);
    }, []);
    // Hence also checked after every change while frozen: a card closed from
    // the keyboard takes the focus with it, and nothing else reports that.
    useEffect(() => {
        if (frozen) update();
    });

    useEffect(() => {
        setFrozen(false);
    }, [composing]);

    // A popup that stops drawing (the sidebar opened, nothing to say) loses
    // the pointer without telling: start over.
    useEffect(() => {
        if (visible) return;
        pointerInside.current = false;
        setFrozen(false);
    }, [visible]);

    const handlers = {
        ref: rootRef,
        onMouseEnter: () => { pointerInside.current = true; update(); },
        onMouseLeave: () => { pointerInside.current = false; update(); },
        onFocus: update,
        // Focus moves on after blur; read where it went once it has.
        onBlur: () => { rootRef.current?.ownerDocument.defaultView?.setTimeout(update, 0); },
    };
    return { ordered, handlers };
}

/** Opens the sidebar's chat history, where every chat is listed. */
function openChatHistory(): void {
    eventManager.dispatch('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
    store.set(historyKindAtom, 'chats');
    store.set(isThreadListViewAtom, true);
}

/**
 * The edges behind a folded stack's front card, one per card behind it up
 * to two: one button that fans the stack out. The top edge carries the
 * attention dot when any chat behind the front card waits on the user or has
 * a new response.
 */
const StackEdges: React.FC<{ edges: StackCard[]; needsYou: boolean; total: number; onExpand: () => void; buttonRef: React.Ref<HTMLButtonElement> }> = ({ edges, needsYou, total, onExpand, buttonRef }) => {
    return (
        <button
            ref={buttonRef}
            type="button"
            className="beaver-run-status-popup__stack-toggle"
            aria-label={total === 1 ? 'Show 1 chat' : `Show all ${total} chats`}
            aria-expanded={false}
            onClick={onExpand}
        >
            {/* Farthest first, so the nearer edge paints over it. */}
            {edges.map((card, index) => (
                <span
                    key={card.id}
                    className="beaver-run-status-popup__layer"
                    style={{ '--beaver-stack-depth': index + 1 } as React.CSSProperties}
                    aria-hidden="true"
                >
                    {needsYou && index === edges.length - 1 && <AttentionDot />}
                </span>
            )).reverse()}
        </button>
    );
};

const StackChips: React.FC<{ chips: StackChip[] }> = ({ chips }) => (
    <div className="beaver-run-status-popup__stack-chips">
        {chips.map((chip) => (
            <button
                key={chip.group}
                type="button"
                className="beaver-run-status-popup__stack-chip"
                onClick={openChatHistory}
                title="Show the chat history"
            >
                {chip.attention && <AttentionDot />}
                {chip.label}
            </button>
        ))}
    </div>
);

/**
 * The closed-sidebar status popup, in the corner of the main window: the
 * card of the chat the sidebar shows (what its run is doing, the decision
 * it waits on with the controls to make it, or what it finished with),
 * stacked with the other chats that are responding, waiting on the user,
 * or have a response no window has shown yet. The newest event
 * is in front (`runStatusStack.ts`); the edges behind it fan the stack out.
 * Only the front card draws a large request (a batch to start, a question)
 * in full; behind it, such a card names the request and opens its chat.
 * While the quick prompt is open, its composer (`composer`) is the front
 * card and every chat's card is behind it.
 *
 * Always mounted, so the completion tracking in the hook sees a run finish
 * whether or not a card is up, and so is the composer, which listens for
 * its shortcut; standalone windows already show the chat.
 */
const RunStatusPopup: React.FC<{ composer?: React.ReactNode }> = ({ composer = null }) => {
    const cards = useRunStatusStack();
    const isSidebarVisible = useAtomValue(isSidebarVisibleAtom);
    const forceVisible = useAtomValue(runStatusPopupForceVisibleAtom);
    const composing = useAtomValue(isQuickPromptOpenAtom) && !isSidebarVisible;
    const visible = tryGetWindowRuntime()?.kind !== 'standalone' && cards.length > 0 && (!isSidebarVisible || forceVisible);
    const { ordered, handlers } = useFrozenOrder(cards, visible, composing);
    const [expanded, setExpanded] = useState(false);
    const toggleRef = useRef<HTMLButtonElement>(null);
    const lessRef = useRef<HTMLButtonElement>(null);

    // Expansion of the batch progress lives here rather than in the panel:
    // the card that holds the panel is swapped as the run moves between
    // working and waiting on a change, and the panel with it. It is kept
    // for the run it was opened on, so the next run starts collapsed.
    const [batchExpansion, setBatchExpansion] = useState<{ runId: string; expanded: boolean } | null>(null);

    // The front card: the composer while it is open, else the newest card.
    const front = visible && !composing ? ordered[0] ?? null : null;
    const behind = visible ? (composing ? ordered : ordered.slice(1)) : [];
    // The stack folds again whenever the popup goes away, has nothing behind
    // its front card, or the composer opens or closes in front.
    const stacked = behind.length > 0;
    useEffect(() => {
        if (!visible || !stacked) setExpanded(false);
    }, [visible, stacked]);
    useEffect(() => {
        setExpanded(false);
    }, [composing]);
    const isExpanded = expanded && stacked;

    // Keyboard focus follows the control that replaced the one it was on;
    // before the frozen order's check, so the switch does not read as focus
    // leaving the popup.
    const focusAfterToggle = useRef<'less' | 'toggle' | null>(null);
    useLayoutEffect(() => {
        const target = focusAfterToggle.current === 'less' ? lessRef.current : focusAfterToggle.current === 'toggle' ? toggleRef.current : null;
        focusAfterToggle.current = null;
        target?.focus();
    }, [isExpanded]);

    const renderCard = (stackCard: StackCard) => {
        const { card } = stackCard;
        if (stackCard.live && card.kind === 'background') {
            return <OtherChatCard key={stackCard.id} live={stackCard.live} summary={card} compact={stackCard !== front} />;
        }
        // The panel draws nothing without a batch in flight, and the wrapper is
        // hidden with it (see the stylesheet), so a run without a batch does not
        // pay for the slot.
        const batchExpanded = batchExpansion?.runId === card.runId && batchExpansion.expanded;
        const batchProgress = stackCard.shown && showsBatchProgress(card) ? (
            <div className="beaver-run-status-popup__batch-progress" data-run-status-popup-interactive>
                <BatchProgressPanel
                    expanded={batchExpanded}
                    onExpandedChange={(next) => setBatchExpansion({ runId: card.runId, expanded: next })}
                />
            </div>
        ) : null;
        return (
            <AnimatedCard key={stackCard.id} card={card} shown={stackCard.shown}>
                <CardView card={card} compact={stackCard !== front} batchProgress={batchProgress} />
            </AnimatedCard>
        );
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
        if (!isExpanded || event.key !== 'Escape' || event.defaultPrevented || isImeKeyEvent(event.nativeEvent)) return;
        // Only the stack's own controls and cards: the composer and the menus
        // it portals elsewhere handle their own Escape.
        const target = event.target as Element;
        if (!event.currentTarget.contains(target) || target.closest('.beaver-quick-prompt')) return;
        event.preventDefault();
        // Zotero's document listener would otherwise move focus to an open reader.
        event.stopPropagation();
        focusAfterToggle.current = 'toggle';
        setExpanded(false);
    };

    const edges = foldStack(behind);
    const { drawn, chips } = fanStack(behind);
    // One keyed list either way, so a card that stays drawn keeps its state
    // (an answer being typed) as the stack fans out, folds or reorders.
    // Fanned out, farthest first, so the next newest sits right above the front card.
    const drawnCards = [...(isExpanded ? [...drawn].reverse() : []), ...(front ? [front] : [])];
    const shows = drawnCards.length > 0 || composing;
    // The composer keeps its place in the tree whatever the stack shows, so
    // cards coming and going do not remount it (and drop focus or a draft).
    return (
        <div
            className={shows ? `beaver-run-status-popup${isExpanded ? ' beaver-run-status-popup--expanded' : ''}` : undefined}
            data-stack-depth={shows && !isExpanded ? edges.length : undefined}
            {...handlers}
            onKeyDown={onKeyDown}
        >
            {isExpanded && (
                <div className="beaver-run-status-popup__stack-head">
                    <span className="font-color-secondary">{ordered.length === 1 ? '1 chat' : `${ordered.length} chats`}</span>
                    <div className="flex-1" />
                    <button
                        ref={lessRef}
                        type="button"
                        className="beaver-run-status-popup__stack-less"
                        aria-expanded={true}
                        onClick={() => { focusAfterToggle.current = 'toggle'; setExpanded(false); }}
                    >
                        Show less
                        <Icon icon={ArrowDownIcon} />
                    </button>
                </div>
            )}
            {isExpanded && chips.length > 0 && <StackChips chips={chips} />}
            {!isExpanded && edges.length > 0 && (
                <StackEdges
                    edges={edges}
                    needsYou={behind.some(hasAttentionDot)}
                    total={ordered.length}
                    buttonRef={toggleRef}
                    onExpand={() => { focusAfterToggle.current = 'less'; setExpanded(true); }}
                />
            )}
            {drawnCards.map(renderCard)}
            {composer}
        </div>
    );
};

export default RunStatusPopup;
