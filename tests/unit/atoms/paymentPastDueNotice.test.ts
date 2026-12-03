import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { SafeProfileWithPlan } from '@beaver/agent-core/types/profile';

import {
    isPaymentPastDueAtom,
    paymentPastDueNoticeAtom,
    profileProjectionAtom,
} from '../../../react/atoms/profile';

const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function notice(fields: Partial<SafeProfileWithPlan>) {
    const store = createStore();
    store.set(profileProjectionAtom, { user_id: 'u', credit_plan: 'plus', ...fields } as SafeProfileWithPlan);
    return { notice: store.get(paymentPastDueNoticeAtom), pastDue: store.get(isPaymentPastDueAtom) };
}

describe('payment past-due notice', () => {
    it('counts down while a failed renewal keeps plan credits', () => {
        const endsAt = iso(5 * DAY);
        const periodEnd = iso(-2 * DAY);
        expect(notice({ payment_past_due: true, payment_grace_ends_at: endsAt, credit_period_end: periodEnd }))
            .toEqual({ notice: { kind: 'grace', endsAt }, pastDue: true });
    });

    it('says plan credits are paused once the grace is over', () => {
        expect(notice({ payment_past_due: true, payment_grace_ends_at: null, credit_period_end: iso(-9 * DAY) }).notice)
            .toEqual({ kind: 'paused' });
    });

    it('only asks for the payment while the period is still paid', () => {
        expect(notice({ payment_past_due: true, payment_grace_ends_at: null, credit_period_end: iso(10 * DAY) }).notice)
            .toEqual({ kind: 'pending' });
    });

    it('is empty for paid, canceled and older-server profiles', () => {
        expect(notice({ payment_past_due: false, credit_period_end: iso(-1 * DAY) })).toEqual({ notice: null, pastDue: false });
        expect(notice({}).notice).toBeNull();
    });
});
