import React from 'react';
import { useSetAtom } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { showAllChatsAtom } from '../../../../atoms/showAllChats';
import type { FeatureTipActionsProps } from '../../../../constants/featureTips';
import DraftIcon from '../../../icons/DraftIcon';

/** Use the same title, marker and time layout as History, without interactive rows. */
const ChatDraftTipShowcase = () => (
    <div className="beaver-draft-tip font-color-secondary" aria-hidden="true">
        <div className="beaver-draft-tip__row beaver-draft-tip__reply">
            <div className="history-row-line">
                <span className="history-row-name">Literature review</span>
                <span className="history-row-markers">
                    <DraftIcon className="thread-draft-icon" />
                </span>
                <span className="beaver-draft-tip__label text-sm">Draft</span>
            </div>
            <div className="history-row-secondary">2 minutes ago</div>
        </div>
        <div className="beaver-draft-tip__row">
            <div className="history-row-line">
                <span className="history-row-name">Research questions</span>
            </div>
            <div className="history-row-secondary">Yesterday</div>
        </div>
    </div>
);

export const ChatDraftTipActions = ({ dismiss }: FeatureTipActionsProps) => {
    const showChats = useSetAtom(showAllChatsAtom);
    return (
        <>
            <Button variant="ghost-secondary" onClick={dismiss} style={{ padding: '3px 8px' }}>
                Got it
            </Button>
            <Button variant="solid" onClick={() => { dismiss(); showChats(); }} style={{ padding: '3px 10px' }}>
                View chats
            </Button>
        </>
    );
};

export default ChatDraftTipShowcase;
