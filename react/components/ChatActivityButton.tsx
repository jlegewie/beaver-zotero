import React from 'react';
import { useAtomValue } from 'jotai';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { useChatAttention } from '../hooks/useChatAttention';
import { chatAttentionSummary, historyUpdatesAtom } from '../atoms/runActivity';

interface ChatActivityButtonProps {
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    /** Tooltip text ("Chat history"). */
    label: string;
    /** Accessible name ("Show chat history"). */
    ariaLabel: string;
    onClick: () => void;
    className?: string;
    ariaPressed?: boolean;
    /** Show the other chats' state; false gives a plain icon button. */
    showActivity?: boolean;
}

/**
 * Chat-history button that marks the other chats' state: an animation while
 * one is responding, the attention dot while one waits for the user or has a
 * new response no window showed, as the rows' dot does.
 * Tooltip and accessible name give the counts, from the same derivation as
 * the chat lists (`useChatAttention`).
 */
const ChatActivityButton: React.FC<ChatActivityButtonProps> = ({
    icon,
    label,
    ariaLabel,
    onClick,
    className = '',
    ariaPressed,
    showActivity = true,
}) => {
    const { counts, attentionIds } = useChatAttention();
    const updates = useAtomValue(historyUpdatesAtom);
    const working = showActivity && counts.responding > 0;
    const attention = showActivity && counts.needsInput + counts.newResponses > 0;
    const summary = showActivity ? chatAttentionSummary(counts) : '';
    const classes = [
        className,
        'chat-activity-button',
        working ? 'chat-activity-working' : '',
        attention ? 'chat-activity-attention' : '',
        attention && attentionIds.some(id => updates[id]) ? 'chat-activity-fresh' : '',
    ].filter(Boolean).join(' ');
    return (
        <Tooltip
            content={label}
            secondaryContent={summary || undefined}
            contentKey={summary}
            showArrow
            singleLine={!summary}
        >
            <IconButton
                icon={icon}
                onClick={onClick}
                className={classes}
                ariaLabel={summary ? `${ariaLabel}, ${summary.replace(/ · /g, ', ')}` : ariaLabel}
                ariaPressed={ariaPressed}
            />
        </Tooltip>
    );
};

export default ChatActivityButton;
