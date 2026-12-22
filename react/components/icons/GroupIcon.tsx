import React from "react";
import { CSSIcon, CSSItemTypeIcon, Icon, TableIcon } from "./icons";
import type { GroupIconInfo } from "../../utils/actionVisibility";

/** The icon for an action group's source: its Zotero item type or collection
 *  icon, or the research-table icon. */
const GroupIcon: React.FC<{ info: GroupIconInfo }> = ({ info }) => {
    if (info.type === 'table') return <Icon icon={TableIcon} size={16} />;
    return info.type === 'item-type'
        ? <CSSItemTypeIcon itemType={info.name} className="icon-16" />
        : <CSSIcon name={info.name} className="icon-16" />;
};

export default GroupIcon;
