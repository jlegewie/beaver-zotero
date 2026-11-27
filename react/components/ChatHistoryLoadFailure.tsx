import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import ChatLoadFailure from './ChatLoadFailure';
import { loadThreadAtom, shownThreadLoadFailureAtom } from '../atoms/threads';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';

/**
 * Shown in place of a chat whose history could not be loaded, with no
 * message box: a message sent there would continue a conversation the
 * window does not show. Try again repeats the load that failed.
 */
export default function ChatHistoryLoadFailure() {
    const failure = useAtomValue(shownThreadLoadFailureAtom);
    const loadThread = useSetAtom(loadThreadAtom);
    const surfaceWindow = useSurfaceWindow();
    if (!failure) return null;
    // While it loads, the sidebar shows its loading state in place of this.
    const retry = () => {
        void loadThread({ ...failure.request, window: surfaceWindow });
    };
    return (
        <div className="display-flex flex-1 items-center justify-center px-4 beaver-content-column">
            <ChatLoadFailure subject="chat" error={failure.error} retry={retry} />
        </div>
    );
}
