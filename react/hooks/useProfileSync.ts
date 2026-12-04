import { useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { store } from '../store';
import { isBeaverUIVisibleAtom, isPreferencePageVisibleAtom } from '../atoms/ui';
import { prefWindowFocusRefreshAtom, errorCreditCheckAtom } from '../atoms/profile';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';

export const triggerProfileRefresh = () => Zotero.Beaver.account?.refresh(true);

/**
 * Returns a function that makes a window refresh the profile each time it
 * regains focus, until `isPending` is false. For a change made on a billing
 * page: Stripe confirms it by webhook, which can land a little after the user
 * returns, so one refresh on return is not always enough. The listener lives
 * on the window, not a component, so a card that unmounts meanwhile still
 * clears; it goes with the renderer.
 */
export function refreshProfileOnReturnWhile(isPending: () => boolean): (win: Window) => void {
    const refreshingWindows = new WeakSet<Window>();
    return (win) => {
        if (refreshingWindows.has(win)) return;
        refreshingWindows.add(win);
        const onFocus = () => {
            // A closing renderer (window closed, plugin reloaded) no longer
            // receives profile updates, so `isPending` would never clear.
            if (!isPending() || !tryGetWindowRuntime()) {
                win.removeEventListener('focus', onFocus);
                refreshingWindows.delete(win);
                return;
            }
            void triggerProfileRefresh();
        };
        win.addEventListener('focus', onFocus);
    };
}

/**
 * Report whether this renderer shows Beaver, so the instance account can refresh
 * the profile often while Beaver is in use and rarely while it is hidden.
 */
export function useReportBeaverUIVisibility() {
    const visible = useAtomValue(isBeaverUIVisibleAtom);
    useEffect(() => {
        const key = tryGetWindowRuntime()?.id;
        const account = Zotero.Beaver.account;
        if (!key || !account) return;
        account.setUIVisible(key, visible);
        return () => account.setUIVisible(key, false);
    }, [visible]);
}

/** Window visibility and explicit UI signals request the instance's single pipeline. */
export function useProfileSync() {
    useReportBeaverUIVisibility();

    const preferences = useAtomValue(isPreferencePageVisibleAtom);
    useEffect(() => {
        if (preferences) void triggerProfileRefresh();
    }, [preferences]);

    // One-shot signals: clearing a flag re-runs this effect with every flag false,
    // so each signal requests exactly one refresh.
    const focus = useAtomValue(prefWindowFocusRefreshAtom);
    const credit = useAtomValue(errorCreditCheckAtom);
    useEffect(() => {
        if (!focus && !credit) return;
        if (focus) store.set(prefWindowFocusRefreshAtom, false);
        if (credit) store.set(errorCreditCheckAtom, false);
        void triggerProfileRefresh();
    }, [focus, credit]);

    return { refreshProfile: (force = false) => Zotero.Beaver.account?.refresh(force) };
}
