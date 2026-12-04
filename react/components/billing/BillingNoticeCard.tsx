import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import { Icon, AlertIcon, CancelIcon, ClockIcon } from '../icons/icons';

/** 'error' for something that blocks the plan, 'neutral' for a heads-up. */
export type BillingNoticeTone = 'error' | 'neutral';

const TONES = {
    error: {
        role: 'alert',
        icon: AlertIcon,
        surface: { background: 'var(--tag-red-quinary)', border: '1px solid var(--tag-red-quarternary)' },
        colorClass: 'font-color-red',
        titleClass: '',
        button: 'error',
    },
    neutral: {
        role: 'status',
        icon: ClockIcon,
        surface: { background: 'var(--fill-quinary)', border: '1px solid var(--fill-quarternary)' },
        colorClass: 'font-color-secondary',
        titleClass: 'font-color-primary',
        button: 'outline',
    },
} as const;

interface BillingNoticeCardProps {
    tone: BillingNoticeTone;
    /** Bold lead sentence. */
    title: string;
    /** Sentence after the title, if any. */
    detail?: string | null;
    actionLabel: string;
    onAction: () => void;
    loading?: boolean;
    /** Shows a close button when given. */
    onDismiss?: () => void;
}

/** Home-screen billing card: an icon, one or two sentences and one action. */
const BillingNoticeCard: React.FC<BillingNoticeCardProps> = ({
    tone, title, detail, actionLabel, onAction, loading = false, onDismiss,
}) => {
    const t = TONES[tone];
    return (
        <div
            role={t.role}
            className="display-flex flex-row items-center gap-3 rounded-md"
            style={{ ...t.surface, padding: '8px 10px' }}
        >
            <div className="display-flex flex-row items-start gap-2 flex-1 min-w-0">
                <div className={`display-flex mt-010 flex-none ${t.colorClass}`}>
                    <Icon icon={t.icon} />
                </div>
                <div className={`text-sm min-w-0 ${t.colorClass}`}>
                    <span className={`font-medium ${t.titleClass}`}>{title}</span>
                    {detail ? <>{' '}{detail}</> : null}
                </div>
            </div>
            <Button
                variant={t.button}
                className="flex-none whitespace-nowrap"
                onClick={onAction}
                loading={loading}
            >
                {actionLabel}
            </Button>
            {onDismiss && (
                <IconButton icon={CancelIcon} variant="ghost-secondary" className="flex-none -ml-1" ariaLabel="Dismiss" onClick={onDismiss} />
            )}
        </div>
    );
};

export default BillingNoticeCard;
