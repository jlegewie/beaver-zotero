import React, { useEffect, useState } from 'react';
import { useSetAtom, useStore } from 'jotai';
import HistoryRow, { type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import type { ChatDraft } from '../../../src/services/threads/chatDrafts';
import { deletedDraftsAtom } from '../../atoms/threadList';
import { newThreadAtom } from '../../atoms/threads';
import { draftSourceName } from '../../utils/draftSources';
import { eventManager } from '../../events/eventManager';
import { CancelIcon } from '../icons/icons';
import DraftIcon from '../icons/DraftIcon';

interface Props {
    drafts: ChatDraft[];
    density: HistoryRowDensity;
    groupClass?: string;
    labelClass: string;
    onOpened?: () => void;
}

function DraftRow({ record, density, onOpened }: Pick<Props, 'density' | 'onOpened'> & { record: ChatDraft }) {
    const store = useStore();
    const setDeleted = useSetAtom(deletedDraftsAtom);
    const text = record.message.content.trim().replace(/\s+/g, ' ').slice(0, 120);
    const [source, setSource] = useState('');
    useEffect(() => {
        if (text) return;
        let current = true;
        setSource('');
        void draftSourceName(record.message).then(label => {
            if (current) setSource(label);
        });
        return () => { current = false; };
    }, [record, text]);
    const name = text || source || 'Attached sources';

    const open = async () => {
        const navigation = await store.set(newThreadAtom, { resumeDraft: record });
        if (navigation === undefined) return;
        onOpened?.();
        eventManager.dispatch('focusInput', {});
    };

    return (
        <div data-draft-id={record.id} className="new-chat-draft">
            <HistoryRow
                density={density}
                className="flex-1"
                name={name}
                ariaLabel={`Resume new chat draft, ${name}`}
                onOpen={() => void open()}
            />
            <IconButton
                icon={CancelIcon}
                variant="ghost-secondary"
                ariaLabel={`Delete draft: ${name}`}
                title="Delete draft"
                onClick={event => {
                    const doc = event.currentTarget.ownerDocument;
                    const deleted = Zotero.Beaver.drafts.discard(record);
                    if (!deleted) return;
                    setDeleted(previous => [...previous, deleted]);
                    if (event.detail === 0) doc.defaultView?.requestAnimationFrame(() => {
                        doc.querySelector<HTMLButtonElement>('.draft-deleted button')?.focus();
                    });
                }}
            />
        </div>
    );
}

/** Unsent first messages shown above the chat list. */
export default function DraftGroup({ drafts, density, onOpened, groupClass, labelClass }: Props) {
    if (!drafts.length) return null;
    return (
        <section className={groupClass} aria-label="New chat drafts">
            <div className={`${labelClass} display-flex items-center gap-2`}>
                New chat drafts
                <DraftIcon className="thread-draft-icon" />
            </div>
            {drafts.map(record => <DraftRow key={record.id} record={record} density={density} onOpened={onOpened} />)}
        </section>
    );
}
