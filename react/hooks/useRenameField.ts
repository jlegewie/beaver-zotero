import { useCallback, useRef } from 'react';

export interface RenameField {
    readonly draft: string;
    /** Ref callback: a remounted field regains focus and caret; a new one selects the whole name. */
    ref: (input: HTMLInputElement | null) => void;
    /** Record the caret; call from `onSelect` and `onChange`. */
    track: (input: HTMLInputElement) => void;
    /** Call when a rename starts. */
    begin: (name: string) => void;
}

/**
 * Keeps focus and caret of a chat list's rename field across remounts (a row
 * moves group when a response starts or ends). The draft follows the field.
 */
export function useRenameField(): RenameField {
    const draft = useRef('');
    const selection = useRef<[number, number] | null>(null);
    // Stable, so React calls it only on mount and unmount.
    const ref = useCallback((input: HTMLInputElement | null) => {
        if (!input) return;
        input.focus();
        if (selection.current) input.setSelectionRange(...selection.current);
        else input.select();
    }, []);
    const track = useCallback((input: HTMLInputElement) => {
        draft.current = input.value;
        selection.current = [input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length];
    }, []);
    const begin = useCallback((name: string) => {
        draft.current = name;
        selection.current = null;
    }, []);
    return { ref, track, begin, get draft() { return draft.current; } };
}
