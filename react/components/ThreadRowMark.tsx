import React from 'react';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { AlertIcon, Icon } from './icons/icons';
import { unseenLabel, type ThreadRowMarks } from '../atoms/runActivity';
import { awaitingInputLabel } from '../../src/services/threads/awaitingInput';

/** The mark's kind (its class), tooltip and content; null for no mark. */
function rowMark({ status, unseen }: Pick<ThreadRowMarks, 'status' | 'unseen'>): { kind: string; label: string; content: React.ReactNode } | null {
    if (status?.kind === 'awaiting') {
        return { kind: 'thread-awaiting-input', label: awaitingInputLabel(status.awaiting), content: <span className="thread-awaiting-input-dot" /> };
    }
    if (status) return { kind: 'thread-run-indicator', label: 'Responding', content: <Spinner size={11} /> };
    if (unseen === 'finished') {
        return { kind: 'thread-new-response', label: unseenLabel(unseen), content: <span className="thread-new-response-dot" /> };
    }
    if (unseen) return { kind: 'thread-unseen-mark', label: unseenLabel(unseen), content: <Icon icon={AlertIcon} /> };
    return null;
}

/**
 * A thread row's one mark after its title, by what most needs the user: the
 * awaiting-input dot while the chat waits for them, a spinner while it
 * responds, then, until the chat is opened, how a response no window showed
 * ended: a dot for a new response, an alert when it failed or was stopped.
 * Hidden from screen readers; the row's label carries the same text
 * (`threadRowMarks`).
 */
const ThreadRowMark: React.FC<Pick<ThreadRowMarks, 'status' | 'unseen'>> = (marks) => {
    const mark = rowMark(marks);
    if (!mark) return null;
    return (
        <Tooltip content={mark.label} singleLine anchorDisplay="inline-flex">
            <span className={`thread-row-mark ${mark.kind}`} aria-hidden="true">{mark.content}</span>
        </Tooltip>
    );
};

export default ThreadRowMark;
