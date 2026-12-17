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

const PREVIEW_LIMIT = 3;

interface Props {
    searching: boolean;
    drafts: ChatDraft[];
    density: HistoryRowDensity;
    groupClass?: string;
    labelClass: string;
    onOpened?: () => void;
}

function DraftRow({ record, density, onOpened, onDelete }: Pick<Props, 'density' | 'onOpened'> & {
    record: ChatDraft;
    onDelete: React.MouseEventHandler;
}) {
    const store = useStore();
    const text = record.preview;
    const [source, setSource] = useState('');
    useEffect(() => {
        if (text) return;
        let current = true;
        setSource('');
        void Zotero.Beaver.db.chatDrafts.read(record).then(message => message ? draftSourceName(message) : 'Source unavailable').then(label => {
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
                onOpen={open}
            />
            <IconButton
                icon={CancelIcon}
                variant="ghost-secondary"
                ariaLabel={`Delete draft: ${name}`}
                title="Delete draft"
                onClick={onDelete}
            />
        </div>
    );
}

/** Unsent first messages shown above the chat list. */
export default function DraftGroup({ drafts, searching, density, onOpened, groupClass, labelClass }: Props) {
    const setDeleted = useSetAtom(deletedDraftsAtom);
    const [expanded, setExpanded] = useState(false);
    if (!drafts.length) return null;
    const visible = searching || expanded ? drafts : drafts.slice(0, PREVIEW_LIMIT);

    const discard = async (event: React.MouseEvent, records: ChatDraft[]) => {
        const doc = event.currentTarget.ownerDocument;
        if (records.length > 1 && Zotero.Prompt.confirm({
            window: doc.defaultView!,
            title: 'Clear all new chat drafts?',
            text: `This will delete all ${records.length} new chat drafts in this Zotero profile. Your saved replies will be kept.`,
            button0: 'Clear all',
            button1: Zotero.Prompt.BUTTON_TITLE_CANCEL,
            defaultButton: 1,
        }) !== 0) return;
        const drafts = Zotero.Beaver.db.chatDrafts;
        if (!await drafts.changeFirstMessages(records, 'discard')) return;
        setDeleted(previous => [...previous, ...records]);
        if (event.detail === 0) doc.defaultView?.requestAnimationFrame(() => {
            doc.querySelector<HTMLButtonElement>('.draft-deleted button')?.focus();
        });
    };

    return (
        <section className={`new-chat-drafts ${groupClass ?? ''}`} aria-label="New chat drafts">
            <div className={`${labelClass} display-flex items-center gap-2`}>
                New chat drafts
                <DraftIcon className="thread-draft-icon" />
                {!searching && drafts.length > 1 && (
                    <button type="button" className="draft-clear-all" aria-label="Clear all new chat drafts"
                        onClick={event => discard(event, drafts)}>
                        Clear all
                    </button>
                )}
            </div>
            {visible.map(record => (
                <DraftRow key={record.id} record={record} density={density} onOpened={onOpened}
                    onDelete={event => discard(event, [record])} />
            ))}
            {!searching && drafts.length > PREVIEW_LIMIT && (
                <button type="button" className="draft-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                    {expanded ? 'Show less' : `Show all (${drafts.length})`}
                </button>
            )}
        </section>
    );
}
