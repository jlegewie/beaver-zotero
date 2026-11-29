import React from 'react';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { AlertIcon, Icon, StopIcon } from './icons/icons';
import { stopChatFromList } from '../utils/threadActions';
import AwaitingInputDot from './AwaitingInputDot';
import { unseenLabel, type ThreadRunStatus } from '../atoms/runActivity';
import type { UnseenOutcome } from '../../src/services/agentRuns/runActivity';

/**
 * A thread row's run mark: a spinner while responding, the awaiting-input dot
 * while waiting for the user. Hidden from screen readers; the row's label
 * carries the same text (`threadRunStatusLabel`).
 */
const ThreadRunIndicator: React.FC<{ status: ThreadRunStatus | null }> = ({ status }) => {
    if (!status) return null;
    if (status.kind === 'awaiting') return <AwaitingInputDot awaiting={status.awaiting} />;
    return (
        <Tooltip content="Responding" singleLine anchorDisplay="inline-flex">
            <span className="thread-run-indicator" aria-hidden="true">
                <Spinner size={9} />
            </span>
        </Tooltip>
    );
};

/**
 * Marks an unseen chat whose response failed or was stopped (an unseen
 * finished one is marked only by its bold title). Hidden from screen readers;
 * the row's label says how it ended (`unseenLabel`).
 */
export const UnseenMark: React.FC<{ outcome: UnseenOutcome }> = ({ outcome }) => {
    if (outcome === 'finished') return null;
    return (
        <Tooltip content={unseenLabel(outcome)} singleLine anchorDisplay="inline-flex">
            <span className="thread-unseen-mark" aria-hidden="true">
                <Icon icon={AlertIcon} />
            </span>
        </Tooltip>
    );
};

/** Stop button on a responding chat's row; stops the chat without opening it. */
export const StopChatButton: React.FC<{ threadId: string; name: string; className?: string }> = ({ threadId, name, className = '' }) => (
    <Tooltip content="Stop response" showArrow singleLine>
        <IconButton
            icon={StopIcon}
            variant="ghost-secondary"
            onClick={(e) => {
                e.stopPropagation();
                stopChatFromList(threadId);
            }}
            className={`thread-row-stop ${className}`}
            ariaLabel={`Stop response in ${name}`}
        />
    </Tooltip>
);

export default ThreadRunIndicator;
