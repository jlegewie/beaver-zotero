import React from 'react';
import Button from '../primitives/Button';
import IconButton from '../primitives/IconButton';
import MenuButton from '../primitives/MenuButton';
import { SettingsGroup } from '../primitives/SettingsElements';
import { Icon, ArrowUpIcon, ArrowDownIcon, CancelIcon, PlusSignIcon } from '../icons';
import { actionIcon } from './actionPopup';
import type { HomeShortcut, ShortcutEdit } from './homeShortcuts';

export function HomeShortcutEditor({ shortcuts, choices, limit, isDefault, onEdit }: {
    shortcuts: readonly HomeShortcut[];
    choices: readonly HomeShortcut[];
    limit: number;
    isDefault: boolean;
    onEdit: (edit: ShortcutEdit) => void;
}) {
    const ids = shortcuts.map(action => action.id);
    const addItems = choices
        .filter(action => !ids.includes(action.id))
        .map(action => ({
            label: action.shortTitle ?? action.title,
            icon: actionIcon(action),
            onClick: () => onEdit({ type: 'add', id: action.id }),
        }));

    return (
        <div className="display-flex flex-col gap-2">
            <SettingsGroup>
                {shortcuts.length === 0 && (
                    <div className="text-base font-color-tertiary" style={{ padding: '8px 12px' }}>
                        No actions on the home screen.
                    </div>
                )}
                {shortcuts.map((action, index) => {
                    const label = action.shortTitle ?? action.title;
                    return (
                        <div
                            key={action.id}
                            className={`display-flex flex-row items-center gap-2 ${index > 0 ? 'border-top-quinary' : ''}`}
                            style={{ padding: '4px 8px 4px 12px', minHeight: '34px' }}
                        >
                            <Icon icon={actionIcon(action)} className="font-color-secondary flex-shrink-0" />
                            <span className="text-base font-color-primary truncate">{label}</span>
                            {/* What the action does: its description, or for a
                                custom one without, the full title the short one
                                abbreviates. */}
                            {/* The row truncates it; hovering shows it whole. */}
                            <span className="text-base font-color-tertiary truncate" style={{ flex: 1 }} title={action.description || undefined}>
                                {action.description || (action.shortTitle ? action.title : '')}
                            </span>
                            <IconButton
                                icon={ArrowUpIcon}
                                variant="ghost-secondary"
                                ariaLabel={`Move ${label} up`}
                                disabled={index === 0}
                                onClick={() => onEdit({ type: 'move', id: action.id, offset: -1 })}
                            />
                            <IconButton
                                icon={ArrowDownIcon}
                                variant="ghost-secondary"
                                ariaLabel={`Move ${label} down`}
                                disabled={index === shortcuts.length - 1}
                                onClick={() => onEdit({ type: 'move', id: action.id, offset: 1 })}
                            />
                            <IconButton
                                icon={CancelIcon}
                                variant="ghost-secondary"
                                ariaLabel={`Remove ${label} from the home screen`}
                                onClick={() => onEdit({ type: 'remove', id: action.id })}
                            />
                        </div>
                    );
                })}
            </SettingsGroup>
            <div className="display-flex flex-row items-center flex-wrap gap-3" style={{ paddingLeft: '2px' }}>
                <span className="text-base font-color-tertiary">{ids.length} of {limit}</span>
                <div style={{ flex: 1 }} />
                {!isDefault && (
                    <Button
                        variant="ghost-secondary"
                        style={{ padding: '3px 8px' }}
                        onClick={() => onEdit({ type: 'reset' })}
                    >
                        Reset to default
                    </Button>
                )}
                <MenuButton
                    menuItems={addItems}
                    variant="outline"
                    icon={PlusSignIcon}
                    buttonLabel="Add to home screen"
                    ariaLabel="Add an action to the home screen"
                    disabled={ids.length >= limit || addItems.length === 0}
                    className="text-base"
                    style={{ padding: '3px 8px' }}
                    maxWidth="280px"
                    maxHeight="320px"
                    align="end"
                />
            </div>
        </div>
    );
}
