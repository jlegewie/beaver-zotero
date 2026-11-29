import { useCallback, useRef } from 'react';

export interface RenameField {
    /** Ref callback: a remounted field regains focus and caret; a new one selects the whole name. */
    ref: (input: HTMLInputElement | null) => void;
    /** Record the caret; call from `onSelect` and `onChange`. */
    track: (input: HTMLInputElement) => void;
    /** Call when a rename starts. */
    begin: () => void;
}

/**
 * Keeps focus and caret of a chat list's rename field across remounts (a row
 * moves group when a response starts or ends). The list keeps the typed text.
 */
export function useRenameField(): RenameField {
    const selection = useRef<[number, number] | null>(null);
    // Stable, so React calls it only on mount and unmount.
    const ref = useCallback((input: HTMLInputElement | null) => {
        if (!input) return;
        input.focus();
        if (selection.current) input.setSelectionRange(...selection.current);
        else input.select();
    }, []);
    const track = useCallback((input: HTMLInputElement) => {
        selection.current = [input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length];
    }, []);
    const begin = useCallback(() => {
        selection.current = null;
    }, []);
    return { ref, track, begin };
}
