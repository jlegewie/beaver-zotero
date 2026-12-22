import React from "react";
import { useAtom, useAtomValue } from "jotai";
import { HomeShortcutEditor } from "@beaver/agent-ui/chat/HomeShortcutEditor";
import { editShortcuts } from "@beaver/agent-ui/chat/homeShortcuts";
import { actionsAtom, homeActionIdsAtom, homeActionsAtom } from "../../atoms/actions";
import { DEFAULT_HOME_ACTION_IDS, MAX_HOME_ACTIONS, serializeHomeActionIds } from "../../utils/homeActions";

const HomeActionsSetting: React.FC = () => {
    const actions = useAtomValue(actionsAtom);
    const homeActions = useAtomValue(homeActionsAtom);
    const [storedIds, setHomeActionIds] = useAtom(homeActionIdsAtom);

    // Edit the visible list so deleted actions drop out on the next save.
    const ids = homeActions.map(action => action.id);
    return (
        <div className="display-flex flex-col gap-2">
            <div className="font-color-secondary text-base" style={{ paddingLeft: '2px' }}>
                Buttons under the message box on the home screen. A click adds the action to your message.
            </div>
            <HomeShortcutEditor
                shortcuts={homeActions}
                choices={actions.filter(action => action.text.trim().length > 0)}
                limit={MAX_HOME_ACTIONS}
                isDefault={serializeHomeActionIds(storedIds) === ''}
                onEdit={edit => setHomeActionIds(editShortcuts(ids, edit, DEFAULT_HOME_ACTION_IDS, MAX_HOME_ACTIONS))}
            />
        </div>
    );
};

export default HomeActionsSetting;
