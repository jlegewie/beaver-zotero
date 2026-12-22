import React from 'react';

/** Section label displayed above a settings group. `actions` sits on its
 *  right, for buttons that act on the section (e.g. Import / New Action). */
export const SectionLabel: React.FC<{ children: React.ReactNode; actions?: React.ReactNode }> = ({ children, actions }) => (
    <div className="display-flex flex-row items-center justify-between gap-4 flex-wrap" style={{ marginTop: '20px', marginBottom: '6px', paddingLeft: '2px' }}>
        <div role="heading" aria-level={2} className="text-lg font-color-primary font-bold">
            {children}
        </div>
        {actions}
    </div>
);

/**
 * Title row at the top of a settings page. `children` render as a lead
 * paragraph under it.
 */
export const PageHeader: React.FC<{ title: string; children?: React.ReactNode }> = ({ title, children }) => (
    <div className="display-flex flex-col gap-1" style={{ marginBottom: '12px' }}>
        <div className="display-flex flex-row items-center" style={{ minHeight: '30px' }}>
            <h1 className="text-2xl font-semibold font-color-primary" style={{ marginBlock: 0, paddingLeft: '2px' }}>
                {title}
            </h1>
        </div>
        {children && (
            <div className="font-color-secondary text-base" style={{ paddingLeft: '2px' }}>
                {children}
            </div>
        )}
    </div>
);

export const SectionDescription: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <div className="display-flex flex-col gap-05 flex-1 min-w-0 py-1 mb-2" style={{ paddingLeft: '4px' }}>
        <div className="font-color-secondary text-base">
            {children}
        </div>
    </div>
);

/** Card container for grouping related settings */
export const SettingsGroup: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
    <div className={`display-flex flex-col rounded-card border-card overflow-hidden ${className}`}>
        {children}
    </div>
);

interface SettingsRowProps {
    title: string;
    description?: React.ReactNode;
    control?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    tooltip?: string;
    hasBorder?: boolean;
    className?: string;
    /**
     * Keep the description reachable by assistive tech even though the row
     * has a control. For descriptions that carry status or an alert, which the
     * default (hidden, to keep keyboard navigation quiet) would swallow.
     */
    announceDescription?: boolean;
}

function hasInteractiveContent(node: React.ReactNode): boolean {
    return React.Children.toArray(node).some((child) => {
        if (!React.isValidElement(child)) {
            return false;
        }

        const type = child.type;
        if (typeof type === 'string' && ['a', 'button', 'input', 'select', 'textarea'].includes(type)) {
            return true;
        }
        if (typeof type !== 'string' && 'path' in (child.props as Record<string, unknown>)) {
            return true;
        }

        return hasInteractiveContent((child.props as { children?: React.ReactNode }).children);
    });
}

/** Individual setting row with title, description, and optional control */
export const SettingsRow: React.FC<SettingsRowProps> = ({
    title, description, control, onClick, disabled, hasBorder = false, className = '', announceDescription = false,
}) => {
    const titleId = React.useId();

    // Give the control an accessible name from the visible title so screen
    // readers announce what each checkbox/select/etc. controls. Avoid attaching
    // the full row description by default because it makes keyboard navigation noisy.
    const controlProps = React.isValidElement(control) ? (control.props as Record<string, unknown>) : null;
    const controlHasLabel = !!controlProps && (controlProps['aria-label'] != null || controlProps['aria-labelledby'] != null || controlProps.ariaLabel != null);
    const labelledControl = React.isValidElement(control) && !controlHasLabel
        ? React.cloneElement(control as React.ReactElement<Record<string, unknown>>, {
            'aria-labelledby': titleId,
        })
        : control;
    const hideDescriptionFromScreenReaders = !announceDescription && !!control && !!description && !hasInteractiveContent(description);

    return (
        <div
            className={`
                display-flex flex-row items-center justify-between gap-4 flex-wrap
                ${hasBorder ? 'border-top-quinary' : ''}
                ${onClick && !disabled ? 'cursor-pointer' : ''}
                ${disabled ? 'opacity-60 cursor-not-allowed' : ''}
                ${className}
            `}
            style={{ padding: '8px 12px', minHeight: '38px' }}
            onClick={(e) => {
                if (disabled || !onClick) return;
                const target = e.target as HTMLElement;
                if (target.tagName === 'A' || target.closest('a')) return;
                onClick();
            }}
        >
            <div className="display-flex flex-col gap-05 flex-1 min-w-0" style={{ flexBasis: '10rem', overflowWrap: 'anywhere' }}>
                <div id={titleId} className="font-color-primary text-base font-medium">{title}</div>
                {description && (
                    <div
                        className="font-color-secondary text-base"
                        aria-hidden={hideDescriptionFromScreenReaders ? true : undefined}
                    >
                        {description}
                    </div>
                )}
            </div>
            {control && (
                <div className="display-flex flex-row items-center min-w-0" style={{ maxWidth: '100%' }}>
                    {labelledControl}
                </div>
            )}
        </div>
    );
};
