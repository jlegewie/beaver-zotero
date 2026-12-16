import React, { useEffect, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import HistoryRow, { type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import type { ChatDraft } from '../../../src/services/threads/chatDrafts';
import { userAtom } from '../../atoms/auth';
import { newThreadAtom } from '../../atoms/threads';
import { eventManager } from '../../events/eventManager';
import { CancelIcon } from '../icons/icons';

interface Props {
    drafts: ChatDraft[];
    density: HistoryRowDensity;
    groupClass?: string;
    labelClass: string;
    onOpened?: () => void;
}

/** Unsent first messages shown above the chat list. */
export default function DraftGroup({ drafts, density, onOpened, groupClass, labelClass }: Props) {
    const store = useStore();
    const user = useAtomValue(userAtom);
    const [deleted, setDeleted] = useState<ChatDraft | null>(null);
    useEffect(() => {
        if (!deleted) return;
        const timer = setTimeout(() => setDeleted(null), 6000);
        return () => clearTimeout(timer);
    }, [deleted]);

    const open = async (record: ChatDraft) => {
        const navigation = await store.set(newThreadAtom, { resumeDraft: record });
        if (navigation === undefined) return;
        onOpened?.();
        eventManager.dispatch('focusInput', {});
    };

    const canUndo = deleted && deleted.userId === user?.id;
    if (!drafts.length && !canUndo) return null;
    return (
        <section className={groupClass} aria-label="Drafts for new chats">
            <div className={labelClass}>New chat drafts</div>
            {drafts.map(record => {
                const name = record.message.content.trim().replace(/\s+/g, ' ').slice(0, 120) || 'Attached sources';
                return (
                    <div key={record.id} className="new-chat-draft">
                        <HistoryRow
                            density={density}
                            className="flex-1"
                            name={name}
                            ariaLabel={`Resume new chat draft, ${name}`}
                            onOpen={() => void open(record)}
                        />
                        <IconButton
                            icon={CancelIcon}
                            variant="ghost-secondary"
                            ariaLabel={`Delete draft: ${name}`}
                            title="Delete draft"
                            onClick={() => {
                                if (Zotero.Beaver.drafts.remove(record)) setDeleted(record);
                            }}
                        />
                    </div>
                );
            })}
            {canUndo && (
                <div role="status" className="draft-deleted">
                    Draft deleted
                    <button type="button" onClick={() => {
                        Zotero.Beaver.drafts.save(deleted.userId, deleted.windowId, deleted.threadId, deleted.message);
                        setDeleted(null);
                    }}>Undo</button>
                </div>
            )}
        </section>
    );
}
