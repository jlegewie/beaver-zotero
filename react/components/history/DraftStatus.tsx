import React, { useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { deletedDraftsAtom, draftStorageErrorAtom } from '../../atoms/threadList';
import { userIdAtom } from '../../atoms/auth';
import { eventManager } from '../../events/eventManager';

const warnings = {
    read: 'Couldn’t open a saved draft. Please try again.',
    write: 'Couldn’t save changes to local drafts. Copy your work before quitting Zotero.',
};

/** Keep Undo available when History closes or the user changes the filter. */
export default function DraftStatus() {
    const userId = useAtomValue(userIdAtom);
    const error = useAtomValue(draftStorageErrorAtom);
    const [deleted, setDeleted] = useAtom(deletedDraftsAtom);
    const [focused, setFocused] = useState(false);
    const [hovered, setHovered] = useState(false);
    const count = deleted.length;
    const undo = async (event: React.MouseEvent<HTMLButtonElement>) => {
        const doc = event.currentTarget.ownerDocument;
        if (!await Zotero.Beaver.db.chatDrafts.changeFirstMessages(deleted, 'undo')) return;
        setFocused(false);
        setHovered(false);
        setDeleted(current => current.filter(record => !deleted.includes(record)));
        if (event.detail === 0) doc.defaultView?.requestAnimationFrame(() => {
            const row = doc.querySelector<HTMLElement>(`[data-draft-id="${deleted[deleted.length - 1].id}"] .history-row-main`);
            if (row) row.focus();
            else eventManager.dispatch('focusInput', {});
        });
    };
    useEffect(() => {
        if (!count) {
            setFocused(false);
            setHovered(false);
            return;
        }
        if (focused || hovered) return;
        const timer = setTimeout(() => {
            void Zotero.Beaver.db.chatDrafts.changeFirstMessages(deleted, 'expire');
            setDeleted([]);
        }, 10000);
        return () => clearTimeout(timer);
    }, [deleted, count, focused, hovered, setDeleted]);

    return (
        <>
            {error && <div role="alert" className="px-3 py-2 text-sm">{warnings[error]}</div>}
            {count > 0 && deleted[0].userId === userId && (
                <div role="status" className="draft-deleted"
                    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
                    {count === 1 ? 'Draft deleted' : `${count} drafts deleted`}
                    <button type="button" onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={undo}>
                        {count === 1 ? 'Undo' : 'Undo all'}
                    </button>
                </div>
            )}
        </>
    );
}
