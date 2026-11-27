import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, AlertIcon } from '../icons/icons';
import { sendAtCapacityAtom } from '../../atoms/runActivity';
import { isThreadListViewAtom } from '../../atoms/ui';
import { windowNavCollapsedAtom } from '../../atoms/windowLayout';
import { tryGetWindowRuntime } from '../../runtime/windowRuntime';
import { BAR_BUTTON_STYLE } from './ThreadPresenceBar';

/** What the composer says while the limit on chats responding at once holds Send. */
export function capacityText(working: number): string {
    return `${working} other ${working === 1 ? 'chat is' : 'chats are'} responding. Send once one finishes.`;
}

/**
 * Bar docked above the composer while a message sent in this chat would be
 * refused: as many other chats are responding as the limit allows. The text
 * stays in the box; "Show chats" opens the history, where they are listed
 * first and can be stopped. Without `showChatsLink` (the quick prompt, whose
 * way into the sidebar starts the composer over) it only says why. Renders
 * nothing otherwise.
 */
const CapacityBar: React.FC<{ showChatsLink?: boolean }> = ({ showChatsLink = true }) => {
    const atCapacity = useAtomValue(sendAtCapacityAtom);
    const setThreadListView = useSetAtom(isThreadListViewAtom);
    const setNavCollapsed = useSetAtom(windowNavCollapsedAtom);
    if (!atCapacity) return null;

    const showChats = (e: React.FormEvent | React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        // The separate window lists the chats in its sidebar.
        if (tryGetWindowRuntime()?.kind === 'standalone') {
            setNavCollapsed(false);
            return;
        }
        setThreadListView(true);
    };

    return (
        <div className="composer-docked-bar capacity-bar display-flex flex-row items-center px-3 py-2 gap-2" role="status">
            <Icon icon={AlertIcon} className="font-color-secondary flex-none" size={15} />
            {/* Wraps rather than truncates: what to do is the point. */}
            <span className="font-color-primary text-sm min-w-0">{capacityText(atCapacity.working)}</span>
            <div className="flex-1" />
            {showChatsLink && (
                <Button variant="outline" onClick={showChats} style={BAR_BUTTON_STYLE} className="flex-none">
                    Show chats
                </Button>
            )}
        </div>
    );
};

export default CapacityBar;
