import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, AlertIcon } from '../icons/icons';
import { sendAtCapacityAtom } from '../../atoms/runActivity';
import { showAllChatsAtom } from '../../atoms/showAllChats';
import { BAR_BUTTON_STYLE } from './ThreadPresenceBar';

function capacityText(working: number): string {
    return working === 1
        ? 'Another chat is responding. You can send when it finishes.'
        : `${working} chats are responding. You can send when one finishes.`;
}

/**
 * Bar above the composer while a send would be refused because the limit on
 * concurrent responses is reached. "Show chats" opens the chat list even
 * when history last showed tables. The quick prompt omits the link
 * (`showChatsLink`) because opening the sidebar from it resets the composer.
 */
const CapacityBar: React.FC<{ showChatsLink?: boolean }> = ({ showChatsLink = true }) => {
    const atCapacity = useAtomValue(sendAtCapacityAtom);
    const openChats = useSetAtom(showAllChatsAtom);
    if (!atCapacity) return null;

    const showChats = (e: React.FormEvent | React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        openChats();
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
