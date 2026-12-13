import React from 'react';
import { useSetAtom } from 'jotai';
import {
    ArrowUpRightIcon,
    LinkIcon,
    InformationCircleIcon,
    Spinner,
    PlusSignIcon,
    CancelIcon,
    DeleteIcon,
    DownloadIcon,
    AlertIcon,
    MoreHorizontalIcon,
} from '../../../components/icons/icons';
import {
    isExternalReferenceDetailsDialogVisibleAtom,
    selectedExternalReferenceAtom
} from '../../../atoms/ui';
import MenuButton from '@beaver/agent-ui/primitives/MenuButton';
import type { MenuItem } from '@beaver/agent-ui/primitives/ContextMenu';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { revealSource } from '../../../utils/sourceUtils';
import { ItemCreatingAgentAction } from '../../../agents/agentActions';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { isOpenAlexWorkId, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { primaryExternalUrl } from '@beaver/agent-core/citations/externalRecordDisplay';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { ACK_NOT_RECORDED } from '../../../../src/services/agentRuns/chatAgentActions';
import { importStatus } from './importCard/importCardRows';
import { shortenActionError } from './agentActionViewHelpers';

const CITED_BY_URL = 'https://openalex.org/works?page=1&filter=cites:';

interface AgentActionItemButtonsProps {
    action: ItemCreatingAgentAction;
    /** The reference the action stands for (import_item actions carry none of their own). */
    item: ExternalReference;
    libraryItem: ZoteroItemReference | null;
    isBusy: boolean;
    unavailable?: boolean;
    onFetchPdf?: () => void;
    onApply: () => void;
    onReject: () => void;
    /** Undo an import: erase the item it created. */
    onUndo?: () => void;
}

/** Keep import decisions visible. Secondary paper actions live in the row menu. */
const AgentActionItemButtons: React.FC<AgentActionItemButtonsProps> = ({
    action,
    item,
    libraryItem,
    isBusy,
    unavailable,
    onFetchPdf,
    onApply,
    onReject,
    onUndo,
}) => {
    const setIsDetailsVisible = useSetAtom(isExternalReferenceDetailsDialogVisibleAtom);
    const setSelectedReference = useSetAtom(selectedExternalReferenceAtom);
    const status = importStatus(action);
    const pending = status === 'pending' && !libraryItem && !unavailable;
    const notRecorded = action.error_details?.error_code === ACK_NOT_RECORDED;
    const undoFailed = status === 'imported' && action.status === 'error' && !notRecorded;
    const failed = status === 'failed';
    const failureLabel = action.error_message ? `${shortenActionError(action.error_message)} · Try again` : 'Import failed · Try again';

    const menu: MenuItem[] = [];
    if (libraryItem) {
        menu.push({ label: 'Reveal in Zotero', icon: ArrowUpRightIcon, onClick: () => revealSource(libraryItem), disabled: isBusy });
    }
    if (onFetchPdf) {
        menu.push({ label: 'Get this PDF', icon: DownloadIcon, onClick: onFetchPdf });
    }
    if (!webPageId(item.source_id)) {
        menu.push({
            label: 'Show details',
            icon: InformationCircleIcon,
            onClick: () => {
                setSelectedReference(item);
                setIsDetailsVisible(true);
            },
        });
    }
    const url = primaryExternalUrl(item);
    if (url) menu.push({ label: 'Open website', icon: LinkIcon, onClick: () => Zotero.launchURL(url) });
    if (item.citation_count != null && isOpenAlexWorkId(item.source_id)) {
        menu.push({
            label: `Cited by ${item.citation_count.toLocaleString()}`,
            disabled: item.citation_count === 0,
            onClick: () => Zotero.launchURL(`${CITED_BY_URL}${item.source_id}`),
        });
    }
    if (onUndo && status === 'imported') {
        menu.push({ label: notRecorded ? 'Remove from library' : 'Undo import', icon: DeleteIcon, danger: true, disabled: isBusy, onClick: onUndo });
    }

    return (
        <div className="import-item-tools">
            {isBusy ? <Spinner size={13} /> : (
                <>
                    {pending && (
                        <Tooltip content="Skip" singleLine>
                            <IconButton variant="ghost-secondary" icon={CancelIcon} ariaLabel="Skip" onClick={onReject} />
                        </Tooltip>
                    )}
                    {(pending || failed) && (
                        <Tooltip content={failed ? failureLabel : 'Import'}>
                            <IconButton
                                variant="ghost-secondary"
                                icon={failed ? AlertIcon : PlusSignIcon}
                                ariaLabel={failed ? failureLabel : 'Import'}
                                onClick={onApply}
                            />
                        </Tooltip>
                    )}
                    {undoFailed && onUndo && (
                        <Tooltip content="Undo failed · Try again">
                            <IconButton variant="ghost-secondary" icon={AlertIcon} ariaLabel="Undo failed, try again" onClick={onUndo} />
                        </Tooltip>
                    )}
                </>
            )}
            {menu.length > 0 && (
                // The menu tracks keyboard selection by index. Close it if, for
                // example, a PDF arrives and removes the action above Undo.
                <MenuButton
                    menuKey={menu.map(({ label }) => label).join('|')}
                    variant="ghost-secondary"
                    icon={MoreHorizontalIcon}
                    ariaLabel={`More actions for ${item.title || 'this item'}`}
                    align="end"
                    menuItems={menu}
                />
            )}
        </div>
    );
};

export default AgentActionItemButtons;
