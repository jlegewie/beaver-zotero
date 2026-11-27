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
 * Marks a chat in a thread list by its run: a spinner while a response is
 * going, the awaiting-input dot while it waits for the user. Hidden from
 * screen readers: the row's label carries the same text
 * (`threadRunStatusLabel`).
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
 * Marks a chat whose response ended while no window showed it and that did
 * not finish: it failed or was stopped before it finished. The row's title
 * is bold either way; a finished one needs no other mark. Hidden from screen
 * readers: the row's label says how it ended (`unseenLabel`).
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

/**
 * Stop on a responding chat's row: stops that chat as the Stop button in it
 * would, without opening it. `className` places it among the row's actions.
 */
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
