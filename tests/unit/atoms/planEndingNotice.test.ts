import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { SafeProfileWithPlan } from '@beaver/agent-core/types/profile';

import { planEndingNoticeAtom, profileProjectionAtom } from '../../../react/atoms/profile';
import { planEndingCopy } from '../../../react/components/billing/PlanEndingBanner';

const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

/**
 * A canceled plan that is still active. `available_subscription_credits` is
 * what the backend computes for the raw fields next to it: monthly allotment
 * plus rollover minus plan usage, floored at 0, purchased credits apart.
 */
function canceledPlan(fields: Partial<SafeProfileWithPlan>): Partial<SafeProfileWithPlan> {
    return {
        user_id: 'u1',
        credit_plan: 'plus',
        credit_plan_status: 'active',
        credit_cancel_at_period_end: true,
        credit_period_end: iso(3 * DAY),
        credit_monthly_reset_at: null,
        payment_past_due: false,
        purchased_chat_credits: 0,
        available_purchased_credits: 0,
        ...fields,
    };
}

function notice(fields: Partial<SafeProfileWithPlan>) {
    const store = createStore();
    store.set(profileProjectionAtom, fields as SafeProfileWithPlan);
    return store.get(planEndingNoticeAtom);
}

describe('unused plan credits on the plan-ending notice', () => {
    it('counts this period and the rollover, minus usage, on a monthly plan', () => {
        expect(notice(canceledPlan({
            credit_plan_monthly_credits: 300, rolled_over_credits: 120, chat_credits_used: 170,
            available_subscription_credits: 250,
        }))?.unusedPlanCredits).toBe(250);
    });

    it('counts only the current month of an annual plan, not the rest of the year', () => {
        expect(notice(canceledPlan({
            credit_plan: 'plus_annual', credit_period_end: iso(10 * DAY),
            credit_plan_monthly_credits: 300, rolled_over_credits: 300, chat_credits_used: 100,
            available_subscription_credits: 500,
        }))?.unusedPlanCredits).toBe(500);
    });

    it('leaves out purchased credits, which outlive the plan', () => {
        expect(notice(canceledPlan({
            credit_plan_monthly_credits: 300, rolled_over_credits: 0, chat_credits_used: 100,
            purchased_chat_credits: 500, available_purchased_credits: 500,
            available_subscription_credits: 200,
        }))?.unusedPlanCredits).toBe(200);
    });

    it('is 0 when usage went past the plan pool into purchased credits', () => {
        expect(notice(canceledPlan({
            credit_plan_monthly_credits: 300, rolled_over_credits: 100, chat_credits_used: 450,
            purchased_chat_credits: 40, available_purchased_credits: 40,
            available_subscription_credits: 0,
        }))?.unusedPlanCredits).toBe(0);
    });

    it('is 0 when the plan credits are used up', () => {
        expect(notice(canceledPlan({
            credit_plan_monthly_credits: 300, rolled_over_credits: 0, chat_credits_used: 300,
            available_subscription_credits: 0,
        }))?.unusedPlanCredits).toBe(0);
    });

    it('rounds a fractional balance down', () => {
        expect(notice(canceledPlan({ available_subscription_credits: 250.5 }))?.unusedPlanCredits).toBe(250);
    });
});

describe('when the plan-ending notice shows', () => {
    it('shows in the last 7 days of a monthly plan', () => {
        expect(notice(canceledPlan({ credit_period_end: iso(6.9 * DAY) }))).not.toBeNull();
        expect(notice(canceledPlan({ credit_period_end: iso(7.1 * DAY) }))).toBeNull();
    });

    it('shows in the last 14 days of an annual plan', () => {
        expect(notice(canceledPlan({ credit_plan: 'plus_annual', credit_period_end: iso(13.9 * DAY) }))).not.toBeNull();
        expect(notice(canceledPlan({ credit_plan: 'plus_annual', credit_period_end: iso(14.1 * DAY) }))).toBeNull();
    });

    it('does not show in the middle of an annual plan', () => {
        expect(notice(canceledPlan({
            credit_plan: 'plus_annual', credit_period_end: iso(200 * DAY), credit_monthly_reset_at: iso(20 * DAY),
            available_subscription_credits: 330,
        }))).toBeNull();
    });

    it('does not show once the plan ended, or for a plan that renews', () => {
        expect(notice(canceledPlan({ credit_period_end: iso(-1 * DAY) }))).toBeNull();
        expect(notice(canceledPlan({ credit_cancel_at_period_end: false }))).toBeNull();
        expect(notice(canceledPlan({ credit_plan_status: 'canceled' }))).toBeNull();
    });

    it('gives way to the past-due notice while a payment is failing', () => {
        expect(notice(canceledPlan({ payment_past_due: true }))).toBeNull();
        expect(notice(canceledPlan({ credit_plan_status: 'past_due' }))).toBeNull();
    });

    it('is keyed by user and plan end, so a dismissal lasts until that plan ends', () => {
        const end = new Date(Date.now() + 3 * DAY);
        end.setUTCMilliseconds(0);
        const key = `u1:${end.getTime()}`;
        expect(notice(canceledPlan({ credit_period_end: end.toISOString() }))?.dismissKey).toBe(key);
        // The same instant written another way keeps the dismissal.
        expect(notice(canceledPlan({ credit_period_end: end.toISOString().replace('.000Z', '+00:00') }))?.dismissKey).toBe(key);
    });
});

describe('plan-ending copy', () => {
    const endsAt = iso(3 * DAY);
    const date = new Date(endsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

    it('names the plan tier, the date and the plan credits lost', () => {
        expect(planEndingCopy({ plan: 'plus_max_annual', endsAt, unusedPlanCredits: 1250, dismissKey: 'k' })).toEqual({
            title: `Your Plus Max plan ends ${date}.`,
            detail: `Your ${(1250).toLocaleString()} unused plan credits expire then.`,
        });
    });

    it('drops the credit sentence when almost nothing is left', () => {
        expect(planEndingCopy({ plan: 'plus', endsAt, unusedPlanCredits: 4, dismissKey: 'k' }).detail).toBeNull();
        expect(planEndingCopy({ plan: 'plus', endsAt, unusedPlanCredits: 0, dismissKey: 'k' }).detail).toBeNull();
        expect(planEndingCopy({ plan: 'plus', endsAt, unusedPlanCredits: 5, dismissKey: 'k' }).detail)
            .toBe('Your 5 unused plan credits expire then.');
    });
});
