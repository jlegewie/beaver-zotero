import { useCallback } from 'react';
import { useBilling } from './useBilling';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';
import { triggerProfileRefresh } from './useProfileSync';
import { isPaymentPastDueAtom } from '../atoms/profile';
import { store } from '../store';

const refreshingWindows = new WeakSet<Window>();

/**
 * Refresh the profile each time `win` regains focus, until no payment is past
 * due. Stripe confirms a payment by webhook, which can land a little after the
 * user returns, so one refresh on return is not always enough. Lives on the
 * window, not the component, so a card that unmounts meanwhile still clears.
 */
function refreshOnReturn(win: Window): void {
    if (refreshingWindows.has(win)) return;
    refreshingWindows.add(win);
    const onFocus = () => {
        if (!store.get(isPaymentPastDueAtom)) {
            win.removeEventListener('focus', onFocus);
            refreshingWindows.delete(win);
            return;
        }
        void triggerProfileRefresh();
    };
    win.addEventListener('focus', onFocus);
}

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
