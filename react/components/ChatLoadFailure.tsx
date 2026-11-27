import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import type { ChatLoadError } from '../../src/services/threads/chatLoadError';

/**
 * Shared failure state for chat lists (empty, or retaining previously loaded
 * rows) and for a chat whose history could not be loaded (`subject: 'chat'`).
 */
export default function ChatLoadFailure({ error, retry, loading = false, subject = 'chats' }: {
    error: ChatLoadError;
    retry: () => void;
    loading?: boolean;
    subject?: 'chats' | 'chat';
}) {
    const what = subject === 'chat' ? 'this chat' : 'your chats';
    const title = error.kind === 'offline' ? "You're offline"
        : error.kind === 'session' ? 'Your session was rejected'
        : subject === 'chat' ? "Couldn't load this chat" : "Couldn't load chats";
    const message = error.kind === 'offline' ? `Reconnect to load ${what}.`
        : error.kind === 'session' ? 'Try again. If this continues, sign out and sign in again from Beaver settings.'
        : error.kind === 'transient' ? 'The server is temporarily unavailable. Try again shortly.'
        : `Something went wrong while loading ${what}. Please try again.`;
    return (
        <div role="alert" className="display-flex flex-col items-center gap-2 py-3 px-3 text-center">
            <span className="font-color-primary font-semibold text-sm">{title}</span>
            <span className="font-color-tertiary text-sm">{message}</span>
            <Button variant="outline" type="button" onClick={retry} disabled={loading}>Try again</Button>
        </div>
    );
}
