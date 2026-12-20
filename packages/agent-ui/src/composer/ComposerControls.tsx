import React, { forwardRef } from 'react';
import { ArrowUpLineIcon, Icon, PlusSignIcon, StopIcon } from '../icons';
import IconButton from '../primitives/IconButton';
import Tooltip from '../primitives/Tooltip';

export function ComposerControls({ leading, children }: {
    leading?: React.ReactNode;
    children: React.ReactNode;
}) {
    return (
        <div className="composer-controls">
            {leading}
            <div className="flex-1" />
            {children}
        </div>
    );
}

/** The host positions the picker from this button and owns its open state. */
export const AddSourcesButton = forwardRef<HTMLButtonElement, {
    label?: string;
    expanded: boolean;
    disabled?: boolean;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
}>(function AddSourcesButton({ label, expanded, disabled, onClick }, ref) {
    return (
        <Tooltip content="Add Sources" showArrow singleLine>
            <button
                type="button"
                className={label ? "variant-ghost display-flex flex-row items-center gap-1" : "variant-ghost composer-add-sources"}
                ref={ref}
                onClick={onClick}
                aria-label={label ?? 'Add Sources'}
                aria-haspopup="menu"
                aria-expanded={expanded}
                disabled={disabled}
            >
                <Icon icon={PlusSignIcon} size={label ? 14 : 18} className={label ? undefined : 'scale-13'} />
                {label}
            </button>
        </Tooltip>
    );
});

interface ControlProps {
    onClick: React.MouseEventHandler;
    disabled?: boolean;
    hint?: string;
}

export function SendButton({ onClick, disabled, hint, describedBy }: ControlProps & { describedBy?: string }) {
    return (
        <Tooltip content={hint ?? ''} disabled={!hint} showArrow singleLine>
            <IconButton
                icon={ArrowUpLineIcon}
                variant="solid"
                className="composer-send"
                ariaLabel="Send message"
                ariaDescribedBy={describedBy}
                onClick={onClick}
                disabled={disabled}
            />
        </Tooltip>
    );
}

export function StopButton({ onClick, disabled, hint = 'Stop response', label = 'Stop response' }: ControlProps & { label?: string }) {
    return (
        <Tooltip content={hint} showArrow singleLine>
            <IconButton
                icon={StopIcon}
                variant="surface"
                className="composer-send composer-send-stop"
                ariaLabel={label}
                disabled={disabled}
                onClick={onClick}
            />
        </Tooltip>
    );
}
