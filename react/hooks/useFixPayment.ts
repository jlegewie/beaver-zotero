import { useCallback } from 'react';
import { useBilling } from './useBilling';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';
import { refreshProfileOnReturnWhile } from './useProfileSync';
import { isPaymentPastDueAtom } from '../atoms/profile';
import { store } from '../store';

const refreshOnReturn = refreshProfileOnReturnWhile(() => store.get(isPaymentPastDueAtom));

/** Opens the page that pays a failed subscription payment. */
export function useFixPayment() {
    const { fixPayment, isLoading, error, errorAction } = useBilling();
    const win = useSurfaceWindow();

    const open = useCallback(async () => {
        if (await fixPayment()) refreshOnReturn(win);
    }, [fixPayment, win]);

    return {
        fixPayment: open,
        isLoading,
        error: errorAction === 'fixPayment' ? error : null,
    };
}
