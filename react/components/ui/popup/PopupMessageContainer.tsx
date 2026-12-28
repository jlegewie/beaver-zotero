import React from 'react';
import { useAtomValue } from 'jotai';
import { panelPopupMessagesAtom } from '../../../atoms/ui';
import PopupMessageItem from './PopupMessageItem';

interface PopupMessageContainerProps {
    className?: string;
}

const MAX_MESSAGES = 3;

const PopupMessageContainer: React.FC<PopupMessageContainerProps> = ({ className }) => {
    const messages = useAtomValue(panelPopupMessagesAtom);

    if (!messages.length) {
        return null;
    }

    return (
        // The newest message comes first, on top. Each card's own margin spaces the stack.
        <div className={className}>
            {messages.slice(0, MAX_MESSAGES).map((message) => (
                <PopupMessageItem key={message.id} message={message} />
            ))}
        </div>
    );
};

export default PopupMessageContainer;
