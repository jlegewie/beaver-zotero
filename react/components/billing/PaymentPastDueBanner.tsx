import React from 'react';
import { useAtomValue } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, AlertIcon } from '../icons/icons';
import { PaymentPastDueNotice, paymentPastDueNoticeAtom } from '../../atoms/profile';
import { useFixPayment } from '../../hooks/useFixPayment';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days of plan credits left in a grace notice (at least 1 while it runs), or 0 once it ended. */
function graceDaysLeft(notice: PaymentPastDueNotice, now: number): number {
    if (notice.kind !== 'grace') return 0;
    return Math.max(0, Math.ceil((Date.parse(notice.endsAt) - now) / DAY_MS));
}

const moreDays = (days: number) => `${days} more day${days === 1 ? '' : 's'}`;

/** The sentence after "Payment failed." in the home card and the billing settings. */
export function paymentPastDueDetail(notice: PaymentPastDueNotice, now = Date.now()): string {
    const days = graceDaysLeft(notice, now);
    if (days > 0) return `Your plan credits stay available for ${moreDays(days)}.`;
    if (notice.kind === 'pending') return 'Update your payment method to keep your plan.';
    return 'Your plan credits are paused until your payment goes through.';
}

/**
 * The line under the chat composer. Short enough to stay on one row next to
 * "Update payment"; the home card carries the countdown.
 */
function paymentPastDueShort(notice: PaymentPastDueNotice, now: number): string {
    return notice.kind === 'paused' || (notice.kind === 'grace' && graceDaysLeft(notice, now) === 0)
        ? 'Your plan is paused'
        : 'Your payment failed';
}

/**
 * Home-screen card while a subscription payment is failing. It cannot be
 * dismissed: it only shows until the payment goes through or the subscription
 * ends. Its button opens the open invoice's payment page.
 */
const PaymentPastDueBanner: React.FC = () => {
    const notice = useAtomValue(paymentPastDueNoticeAtom);
    const { fixPayment, isLoading, error } = useFixPayment();
    if (!notice) return null;

    return (
        <div
            role="alert"
            className="display-flex flex-row items-center gap-3 rounded-md"
            style={{
                background: 'var(--tag-red-quinary)',
                border: '1px solid var(--tag-red-quarternary)',
                padding: '8px 10px',
            }}
        >
            <div className="display-flex flex-row items-start gap-2 flex-1 min-w-0">
                <div className="display-flex mt-010 font-color-red flex-none">
                    <Icon icon={AlertIcon} />
                </div>
                <div className="text-sm font-color-red min-w-0">
                    <span className="font-medium">Payment failed.</span>{' '}
                    {error ?? paymentPastDueDetail(notice)}
                </div>
            </div>
            <Button
                variant="error"
                className="flex-none"
                style={{ whiteSpace: 'nowrap' }}
                onClick={fixPayment}
                loading={isLoading}
                disabled={isLoading}
            >
                Update payment
            </Button>
        </div>
    );
};

/**
 * One line under the chat composer while a subscription payment is failing,
 * in the slot of the low-credit info bar. Clicking it opens the payment page.
 */
export const PaymentPastDueLine: React.FC<{ notice: PaymentPastDueNotice }> = ({ notice }) => {
    const { fixPayment, isLoading, error } = useFixPayment();
    return (
        <button
            type="button"
            className="credit-info-bar display-flex flex-row items-center gap-1 cursor-pointer w-full text-left"
            style={{ border: 0 }}
            onClick={fixPayment}
            disabled={isLoading}
        >
            <Icon icon={AlertIcon} className="font-color-red scale-90 flex-none" />
            <span className="font-color-red text-xs flex-1 min-w-0 truncate">
                {error ?? paymentPastDueShort(notice, Date.now())}
            </span>
            <span className="font-color-red text-xs font-medium flex-none" style={{ textDecoration: 'underline' }}>
                Update payment
            </span>
        </button>
    );
};

export default PaymentPastDueBanner;
