import { useCallback, useRef } from 'react';

export interface RenameField {
    /** The field's ref: a field mounted again takes focus with the caret where it was; the first selects the whole name. */
    ref: (input: HTMLInputElement | null) => void;
    /** Follow the caret: from the field's `onSelect` and `onChange`. */
    track: (input: HTMLInputElement) => void;
    /** A rename starts. */
    begin: () => void;
}

/**
 * A chat list's rename field. Its row may be mounted again while it is
 * renamed (it moves to another group when a response starts or ends): the
 * list keeps what was typed, and this keeps focus and the caret.
 */
export function useRenameField(): RenameField {
    const selection = useRef<[number, number] | null>(null);
    // Stable, so React calls it only as a field mounts (and with null as it goes).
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
