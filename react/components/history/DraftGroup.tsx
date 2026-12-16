import React, { useEffect, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import HistoryRow, { type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import type { ChatDraft } from '../../../src/services/threads/chatDrafts';
import { userAtom } from '../../atoms/auth';
import { newThreadAtom } from '../../atoms/threads';
import { eventManager } from '../../events/eventManager';
import { CancelIcon } from '../icons/icons';

interface Props {
    drafts: ChatDraft[];
    unlistedReplies?: boolean;
    density: HistoryRowDensity;
    groupClass?: string;
    labelClass: string;
    onOpened?: () => void;
}

/** Drafts that can be opened in a new chat without fetching the source chat. */
export default function DraftGroup({ drafts, unlistedReplies, density, onOpened, groupClass, labelClass }: Props) {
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
    const rows = (
        <>
            {drafts.map(record => {
                const name = record.message.content.trim().replace(/\s+/g, ' ').slice(0, 120) || 'Attached sources';
                return (
                    <HistoryRow
                        key={record.id}
                        density={density}
                        className="new-chat-draft"
                        name={name}
                        ariaLabel={unlistedReplies ? `Open reply in a new chat, ${name}` : `Resume new chat draft, ${name}`}
                        onOpen={() => void open(record)}
                        quickActions={[{
                            label: `Delete draft: ${name}`, icon: CancelIcon, danger: true,
                            onClick: () => {
                                if (Zotero.Beaver.drafts.remove(record)) setDeleted(record);
                            },
                        }]}
                    />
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
        </>
    );
    return unlistedReplies ? (
        <details className={groupClass}>
            <summary className={`${labelClass} cursor-pointer`}>Other draft replies</summary>
            <div className="px-3 py-1 text-sm font-color-secondary">
                These chats aren’t listed here. Select a reply to continue in a new chat.
            </div>
            {rows}
        </details>
    ) : (
        <section className={groupClass} aria-label="Drafts for new chats">
            <div className={labelClass}>New chat drafts</div>
            {rows}
        </section>
    );
}
