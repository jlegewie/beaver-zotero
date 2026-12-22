import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ocrOnReadStateAtom } from '../atoms/profile';
import { revalidateStagedItemsAtom } from '../atoms/messageComposition';

/**
 * Check the staged items and the open reader file again when OCR is turned on
 * or off, since that changes whether a scan is readable or pages only. Mount
 * once per renderer, where it stays mounted while panels replace the composer.
 */
export function useRevalidateOnOcrChange(): void {
    const ocrOnRead = useAtomValue(ocrOnReadStateAtom);
    const revalidateStagedItems = useSetAtom(revalidateStagedItemsAtom);
    const previous = useRef(ocrOnRead);
    useEffect(() => {
        if (previous.current === ocrOnRead) return;
        previous.current = ocrOnRead;
        void revalidateStagedItems();
    }, [ocrOnRead, revalidateStagedItems]);
}
