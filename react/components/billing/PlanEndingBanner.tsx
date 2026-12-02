import React, { useCallback } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { PlanEndingNotice, creditPlanAtom, planEndingNoticeAtom } from '../../atoms/profile';
import { planEndingNoticeDismissedAtom } from '../../atoms/preferences';
import { useBilling } from '../../hooks/useBilling';
import { refreshProfileOnReturnWhile } from '../../hooks/useProfileSync';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { formatPlanTier } from '../../utils/billingPlans';
import { store } from '../../store';
import BillingNoticeCard from './BillingNoticeCard';

/** Below this many unused plan credits the card leaves the count out. */
const MIN_CREDITS_TO_MENTION = 5;

/** "Your Plus plan ends Dec 8." and, unless almost nothing is left, the plan credits lost then. */
export function planEndingCopy(notice: PlanEndingNotice): { title: string; detail: string | null } {
    const date = new Date(notice.endsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const credits = notice.unusedPlanCredits;
    return {
        title: `Your ${formatPlanTier(notice.plan)} plan ends ${date}.`,
        detail: credits >= MIN_CREDITS_TO_MENTION
            ? `Your ${credits.toLocaleString()} unused plan credits expire then.`
            : null,
    };
}

const refreshOnReturn = refreshProfileOnReturnWhile(() => store.get(creditPlanAtom).cancelAtPeriodEnd);

/**
 * Home-screen card in the last days of a canceled plan. "Keep my plan" opens
 * the Stripe customer portal, where the cancellation can be undone. A
 * dismissal lasts until this plan ends.
 */
const PlanEndingBanner: React.FC = () => {
    const notice = useAtomValue(planEndingNoticeAtom);
    const [dismissedKey, setDismissedKey] = useAtom(planEndingNoticeDismissedAtom);
    const { manageSubscription, isLoading, error } = useBilling();
    const win = useSurfaceWindow();

    const keepPlan = useCallback(async () => {
        if (await manageSubscription()) refreshOnReturn(win);
    }, [manageSubscription, win]);

    if (!notice || notice.dismissKey === dismissedKey) return null;
    const { title, detail } = planEndingCopy(notice);

    return (
        <BillingNoticeCard
            tone="neutral"
            title={title}
            detail={error ?? detail}
            actionLabel="Keep my plan"
            onAction={keepPlan}
            loading={isLoading}
            onDismiss={() => setDismissedKey(notice.dismissKey)}
        />
    );
};

export default PlanEndingBanner;
