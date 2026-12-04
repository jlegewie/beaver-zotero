import React from "react";
import { useAtom, useAtomValue } from "jotai";
import Button from "@beaver/agent-ui/primitives/Button";
import IconButton from "@beaver/agent-ui/primitives/IconButton";
import MenuButton from "@beaver/agent-ui/primitives/MenuButton";
import { MenuItem } from "@beaver/agent-ui/primitives/ContextMenu";
import PlusSignIcon from "@beaver/agent-ui/icons/PlusSignIcon";
import { Icon, ArrowUpIcon, ArrowDownIcon, CancelIcon } from "../icons/icons";
import { actionIcon } from "../icons/categoryIcons";
import { actionsAtom, homeActionIdsAtom, homeActionsAtom } from "../../atoms/actions";
import { DEFAULT_HOME_ACTION_IDS, MAX_HOME_ACTIONS, serializeHomeActionIds } from "../../utils/homeActions";
import { SettingsGroup } from "./components/SettingsElements";

/**
 * Preferences › Actions › Home screen: the actions shown as buttons under the
 * message box on the home screen. Add, remove and reorder them, up to
 * {@link MAX_HOME_ACTIONS}, or go back to the default set.
 */
const HomeActionsSetting: React.FC = () => {
    const actions = useAtomValue(actionsAtom);
    const homeActions = useAtomValue(homeActionsAtom);
    const [storedIds, setHomeActionIds] = useAtom(homeActionIdsAtom);

    // Edit the list as shown: ids of deleted actions drop out on the next save.
    const ids = homeActions.map(action => action.id);
    const isDefault = serializeHomeActionIds(storedIds) === '';
    const isFull = ids.length >= MAX_HOME_ACTIONS;

    const move = (index: number, offset: number) => {
        const next = [...ids];
        [next[index], next[index + offset]] = [next[index + offset], next[index]];
        setHomeActionIds(next);
    };

    // Blank actions (a new one not written yet) have nothing to run.
    const addItems: MenuItem[] = actions
        .filter(action => !ids.includes(action.id) && action.text.trim().length > 0)
        .map(action => ({
            label: action.shortTitle ?? action.title,
            icon: actionIcon(action),
            onClick: () => setHomeActionIds([...ids, action.id]),
        }));

    return (
        <div className="display-flex flex-col gap-2">
            <div className="font-color-secondary text-base" style={{ paddingLeft: '2px' }}>
                Buttons under the message box on the home screen. A click adds the action to your message.
            </div>
            <SettingsGroup>
                {homeActions.length === 0 && (
                    <div className="text-base font-color-tertiary" style={{ padding: '8px 12px' }}>
                        No actions on the home screen.
                    </div>
                )}
                {homeActions.map((action, index) => (
                    <div
                        key={action.id}
                        className={`display-flex flex-row items-center gap-2 ${index > 0 ? 'border-top-quinary' : ''}`}
                        style={{ padding: '4px 8px 4px 12px', minHeight: '34px' }}
                    >
                        <Icon icon={actionIcon(action)} className="font-color-secondary flex-shrink-0" />
                        <span className="text-base font-color-primary truncate">{action.shortTitle ?? action.title}</span>
                        {/* What the action does: its description, or for a
                            custom one without, the full title the short one
                            abbreviates. */}
                        {/* The row truncates it; hovering shows it whole. */}
                        <span className="text-base font-color-tertiary truncate flex-1" title={action.description || undefined}>
                            {action.description || (action.shortTitle ? action.title : '')}
                        </span>
                        <IconButton
                            icon={ArrowUpIcon}
                            variant="ghost-secondary"
                            ariaLabel={`Move ${action.shortTitle ?? action.title} up`}
                            disabled={index === 0}
                            onClick={() => move(index, -1)}
                        />
                        <IconButton
                            icon={ArrowDownIcon}
                            variant="ghost-secondary"
                            ariaLabel={`Move ${action.shortTitle ?? action.title} down`}
                            disabled={index === homeActions.length - 1}
                            onClick={() => move(index, 1)}
                        />
                        <IconButton
                            icon={CancelIcon}
                            variant="ghost-secondary"
                            ariaLabel={`Remove ${action.shortTitle ?? action.title} from the home screen`}
                            onClick={() => setHomeActionIds(ids.filter(id => id !== action.id))}
                        />
                    </div>
                ))}
            </SettingsGroup>
            <div className="display-flex flex-row items-center gap-3" style={{ paddingLeft: '2px' }}>
                <span className="text-base font-color-tertiary">{ids.length} of {MAX_HOME_ACTIONS}</span>
                <div className="flex-1" />
                {!isDefault && (
                    <Button
                        variant="ghost-secondary"
                        style={{ padding: '3px 8px' }}
                        onClick={() => setHomeActionIds([...DEFAULT_HOME_ACTION_IDS])}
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
                    disabled={isFull || addItems.length === 0}
                    className="text-base"
                    style={{ padding: '3px 8px' }}
                    maxWidth="280px"
                    maxHeight="320px"
                    align="end"
                />
            </div>
        </div>
    );
};

export default HomeActionsSetting;
