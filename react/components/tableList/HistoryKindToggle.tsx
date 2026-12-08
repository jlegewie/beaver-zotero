import React from 'react';
import type { HistoryKind } from '../../atoms/historyKind';
import { ChattingIcon, Icon, TableIcon } from '../icons/icons';

interface HistoryKindToggleProps {
    /** The selected kind; null selects neither (a search or filter listing both). */
    kind: HistoryKind | null;
    onChange: (kind: HistoryKind) => void;
    /** The chats option's label; a surface names its context here ("Related to this file"). */
    chatsLabel?: string;
    /** The tables option's label ("In 2 tables"). */
    tablesLabel?: string;
    /** Icons before the labels, for the history lists' tabs. */
    icons?: boolean;
    /** Shown after the options, e.g. a loading spinner. */
    trailing?: React.ReactNode;
    className?: string;
}

/**
 * `Chats · Tables`: the two histories a surface can list, as ghost-style
 * toggles. The home footer, the chat list and the separate window's sidebar
 * all use it, and only for a user who has a table.
 */
const HistoryKindToggle: React.FC<HistoryKindToggleProps> = ({
    kind,
    onChange,
    chatsLabel = 'Chats',
    tablesLabel = 'Tables',
    icons = false,
    trailing,
    className,
}) => {
    const option = (value: HistoryKind, label: string) => (
        <button
            type="button"
            className={`history-kind-option${icons ? ' history-kind-option-icon' : ''}${kind === value ? ' history-kind-option-active' : ''}`}
            aria-pressed={kind === value}
            onClick={() => onChange(value)}
        >
            {icons && <Icon icon={value === 'chats' ? ChattingIcon : TableIcon} aria-hidden="true" />}
            {label}
        </button>
    );
    return (
        <div className={`history-kind-toggle${className ? ` ${className}` : ''}`} role="group" aria-label="History">
            {option('chats', chatsLabel)}
            {option('tables', tablesLabel)}
            {trailing}
        </div>
    );
};

export default HistoryKindToggle;

/** The heading of one kind's results in a list that shows both. */
export const HistoryKindHeading: React.FC<{ kind: HistoryKind; className: string }> = ({ kind, className }) => (
    <div className={`${className} history-kind-heading`}>
        <Icon icon={kind === 'chats' ? ChattingIcon : TableIcon} aria-hidden="true" />
        {kind === 'chats' ? 'Chats' : 'Tables'}
    </div>
);
