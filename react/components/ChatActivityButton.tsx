import React from 'react';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { useChatAttention } from '../hooks/useChatAttention';
import { chatAttentionSummary } from '../atoms/runActivity';

interface ChatActivityButtonProps {
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    /** What the button does, as its tooltip says it ("Chat history"). */
    label: string;
    /** What the button does, as its accessible name says it ("Show chat history"). */
    ariaLabel: string;
    onClick: () => void;
    className?: string;
    ariaPressed?: boolean;
    /** Whether the button carries the state of the other chats; when false it is a plain icon button. */
    showActivity?: boolean;
}

/**
 * The button that opens the chat history, carrying the state of the chats
 * other than the one shown: a quiet animation while one is responding, the
 * awaiting-input dot while one waits for the user, both together when both
 * apply. The tooltip and the accessible name give the numbers. The state
 * comes from the same derivation as the history's groups
 * (`useChatAttention`).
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
    const { counts } = useChatAttention();
    const working = showActivity && counts.responding > 0;
    const needsInput = showActivity && counts.needsInput > 0;
    const summary = showActivity ? chatAttentionSummary(counts) : '';
    const classes = [
        className,
        'chat-activity-button',
        working ? 'chat-activity-working' : '',
        needsInput ? 'chat-activity-needs-input' : '',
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
                ariaLabel={summary ? `${ariaLabel}, ${summary.replace(' · ', ', ')}` : ariaLabel}
                ariaPressed={ariaPressed}
            />
        </Tooltip>
    );
};

export default ChatActivityButton;
