import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import ChatLoadFailure from './ChatLoadFailure';
import { loadThreadAtom, shownThreadLoadFailureAtom } from '../atoms/threads';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';

/**
 * Replaces a chat whose history failed to load. No message box: a message
 * sent there would continue a conversation the window does not show. Try
 * again repeats the failed load.
 */
export default function ChatHistoryLoadFailure() {
    const failure = useAtomValue(shownThreadLoadFailureAtom);
    const loadThread = useSetAtom(loadThreadAtom);
    const surfaceWindow = useSurfaceWindow();
    if (!failure) return null;
    const retry = () => {
        void loadThread({ ...failure.request, window: surfaceWindow });
    };
    return (
        <div className="display-flex flex-1 items-center justify-center px-4 beaver-content-column">
            <ChatLoadFailure subject="chat" error={failure.error} retry={retry} />
        </div>
    );
}
