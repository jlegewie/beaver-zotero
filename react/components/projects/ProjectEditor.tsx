import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { MAX_QUOTE_TEXT_BYTES, mergeMessageAttachments, messageAttachmentIdentity, type MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import type { Project } from '@beaver/agent-core/transport/threadService';
import { isApiError } from '@beaver/agent-core/types/apiErrors';
import { useAddSourcesMenu, type AddSourcesMenuHandle } from '@beaver/agent-ui/composer/useAddSourcesMenu';
import Button from '@beaver/agent-ui/primitives/Button';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import { resolveLibraryRef } from '../../../src/utils/libraryIdentity';
import { MAX_OUTPUT_IMAGE_BYTES } from '../../../src/services/images/imageProcessing';
import { canAccessProjectSources } from '../../../src/services/threads/projectAccess';
import { userIdAtom } from '../../atoms/auth';
import { draftProjectIdAtom } from '../../atoms/messageComposition';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import { projectEditorAtom, type ProjectEditorState } from '../../atoms/threadList';
import { threadNavigationSeqAtom } from '../../atoms/threadNavigation';
import { collectionToReference } from '../../utils/zoteroReferences';
import { RequestChips } from '../agentRuns/requestChips/RequestChips';
import DragDropWrapper from '../input/DragDropWrapper';
import { CancelIcon, Folder02Icon, Icon, PlusSignIcon } from '../icons/icons';
import AddSourcesMenu from '../ui/menus/AddSourcesMenu';
import { useAttachmentPicks } from '../ui/menus/RequestSourcesMenu';

const entries = { libraries: false, tags: false, notes: true, files: true, scopeVerb: 'add' } as const;
const noop = () => {};

export function ProjectEditor() {
    const user = useAtomValue(userIdAtom);
    const [editor, setEditor] = useAtom(projectEditorAtom);
    useEffect(() => {
        if (user) void Zotero.Beaver.threads.loadProjects();
    }, [user]);
    if (!editor || !user) return null;
    const close = () => setEditor(null);
    return editor.project
        ? <ProjectSettings key={editor.project.id} id={editor.project.id} editor={editor} close={close} />
        : <ProjectForm editor={editor} close={close} />;
}

type FormProps = { editor: ProjectEditorState; close: () => void };

function trapTab(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === 'Tab') {
        const fields = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled');
        const first = fields[0], last = fields[fields.length - 1];
        if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
        }
    }
}

function ProjectSettings({ id, ...props }: FormProps & { id: string }) {
    const [project, setProject] = useState<Project | null>(null);
    const [failure, setFailure] = useState<'missing' | 'retry' | null>(null);
    useEffect(() => {
        if (failure) return;
        let current = true;
        void Zotero.Beaver.threads.getProject(id).then(
            data => { if (current) setProject(data); },
            error => {
                if (!current) return;
                const missing = isApiError(error) && error.status === 404;
                if (missing) void Zotero.Beaver.threads.loadProjects(true);
                setFailure(missing ? 'missing' : 'retry');
            },
        );
        return () => { current = false; };
    }, [id, failure]);
    if (project) return <ProjectForm {...props} project={project} />;
    return (
        <div className="project-overlay">
            <div className="project-editor" role="dialog" aria-modal="true" aria-label="Project Settings"
                onKeyDown={event => {
                    event.stopPropagation();
                    if (event.key === 'Escape') props.close();
                    trapTab(event);
                }}>
                <span role="status">{failure === 'missing' ? 'This project is no longer available.'
                    : failure ? 'Could not load Project Settings.' : 'Loading Project Settings…'}</span>
                <div className="display-flex justify-end gap-2">
                    <Button autoFocus variant="subtle" onClick={props.close}>Cancel</Button>
                    {failure === 'retry' && <Button variant="solid" onClick={event => {
                        event.currentTarget.parentElement?.querySelector('button')?.focus();
                        setFailure(null);
                    }}>Retry</Button>}
                </div>
            </div>
        </div>
    );
}

function ProjectForm({ editor, close, project }: FormProps & { project?: Project }) {
    const store = useStore();
    const [navigation] = useState(() => store.get(threadNavigationSeqAtom));
    const { moveThreadId, select } = editor;
    const [name, setName] = useState(project?.data.name ?? '');
    const [description, setDescription] = useState(project?.data.description ?? '');
    const [attachments, setAttachments] = useState<MessageAttachment[]>(project?.data.attachments ?? []);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [portal, setPortal] = useState<HTMLDivElement | null>(null);
    const menuRef = useRef<AddSourcesMenuHandle | null>(null);
    const focusContext = useCallback(() => {
        portal?.querySelector<HTMLButtonElement>('.project-context button[aria-haspopup="menu"]')?.focus();
    }, [portal]);
    const menu = useAddSourcesMenu({
        verticalPosition: 'below', deleteTrailingQuery: noop, focusEditor: focusContext, setMessageContent: noop, menuRef,
    });
    const add = useCallback((incoming: MessageAttachment[]) => {
        setAttachments(previous => mergeMessageAttachments(previous, incoming));
    }, []);
    const remove = useCallback((key: string) => {
        setError('');
        setAttachments(previous => previous.filter(a => messageAttachmentIdentity(a) !== key));
    }, []);
    const picks = useAttachmentPicks({
        attachments, imageByteLimit: MAX_OUTPUT_IMAGE_BYTES, editSessionId: 0, onAddAttachments: add, onRemoveAttachment: remove, onError: setError,
    });
    const addCollection = useCallback((collection: Zotero.Collection) => {
        if (collection.deleted || !store.get(searchableLibraryIdsAtom).includes(collection.libraryID)) {
            setError('This collection is unavailable or belongs to an excluded library.');
            return;
        }
        add([{ type: 'collection', ...collectionToReference(collection) }]);
    }, [add, store]);
    const collections = useMemo(() => attachments.flatMap(a => {
        if (a.type !== 'collection') return [];
        const libraryID = resolveLibraryRef(a);
        if (!libraryID) return [];
        const id = Zotero.Collections.getIDFromLibraryAndKey(libraryID, a.zotero_key);
        return typeof id === 'number' ? [{ id, key: messageAttachmentIdentity(a) }] : [];
    }), [attachments]);
    const pickCollection = useCallback((id: number) => {
        const picked = collections.find(c => c.id === id);
        if (picked) return remove(picked.key);
        const collection = Zotero.Collections.get(id);
        if (collection) addCollection(collection);
    }, [collections, remove, addCollection]);
    const libraries = useAtomValue(searchableLibraryIdsAtom);
    const unavailable = useMemo(() => !canAccessProjectSources(attachments, libraries), [attachments, libraries]);
    const tooManyImages = useMemo(() => attachments.reduce((sum, item) => {
        if (item.type !== 'annotation' || !item.image_base64) return sum;
        const image = item.image_base64;
        const padding = image.endsWith('==') ? 2 : image.endsWith('=') ? 1 : 0;
        return sum + image.length * 3 / 4 - padding;
    }, 0) > 10 * 1024 * 1024, [attachments]);
    const canSave = !!name.trim() && !saving && !picks.pendingCount && !tooManyImages;
    const submit = async () => {
        if (!canSave) return;
        setError('');
        const encoder = new TextEncoder();
        const quotedBytes = attachments.reduce((sum, a) => a.type === 'quote' ? sum + encoder.encode(a.text).length : sum, 0);
        if (quotedBytes > MAX_QUOTE_TEXT_BYTES) {
            setError('Quoted text exceeds 64,000 bytes. Remove a quote or add a shorter passage.');
            return;
        }
        if (project?.data.attachments !== attachments && unavailable) {
            setError('Remove unavailable or excluded sources before saving.');
            return;
        }
        setSaving(true);
        const current = () => store.get(projectEditorAtom) === editor;
        try {
            const fields = { name: name.trim(), description: description.trim() || null };
            const saved = project
                ? await Zotero.Beaver.threads.saveProject(project.id, {
                    ...fields, updated_at: project.updated_at,
                    ...(project.data.attachments !== attachments ? { attachments } : {}),
                })
                : await Zotero.Beaver.threads.saveProject(null, { ...fields, version: 1, attachments });
            if (!current()) return;
            if (select && store.get(threadNavigationSeqAtom) === navigation) store.set(draftProjectIdAtom, saved.id);
            if (moveThreadId) {
                try {
                    await Zotero.Beaver.threads.moveThread(moveThreadId, saved.id);
                } catch {
                    portal?.ownerDocument.defaultView?.alert('Project created, but the chat could not be moved. Use the chat menu to try again.');
                }
            }
            if (current()) close();
        } catch (error) {
            setSaving(false);
            setError(isApiError(error) && error.status === 409
                ? 'This project changed elsewhere. Copy your edits, then reopen Project Settings to see the latest version.'
                : project ? 'Could not save this project. Your edits are still here. Try again.'
                    : 'Could not confirm creation. Check your project list before trying again to avoid a duplicate.');
        }
    };

    return (
        <div className="project-overlay" ref={setPortal}>
            <form className="project-editor" role="dialog" aria-modal="true" aria-label={project ? 'Project Settings' : 'New Project'}
                onDropCapture={() => setError('')}
                onSubmit={event => { event.preventDefault(); void submit(); }}
                onKeyDown={event => {
                    if (menu.isOpen || isImeKeyEvent(event.nativeEvent)) return;
                    event.stopPropagation();
                    if (event.key === 'Escape' && !saving) { event.preventDefault(); close(); }
                    trapTab(event);
                }}>
                <div className="display-flex items-center justify-between">
                    <strong className="text-xl">{project ? 'Project Settings' : 'New Project'}</strong>
                    <Button type="button" variant="ghost-secondary" ariaLabel="Close" icon={CancelIcon} onClick={close} disabled={saving} />
                </div>
                <label>
                    Name
                    <span className="project-field display-flex items-center gap-2">
                        <Icon icon={Folder02Icon} size={16} className="font-color-secondary flex-shrink-0" />
                        <input autoFocus placeholder="Research project" value={name} maxLength={200} disabled={saving}
                            onChange={event => setName(event.target.value)} />
                    </span>
                </label>
                <label>
                    Instructions for chats in this project <span className="font-color-tertiary">(optional)</span>
                    <textarea className="project-field" rows={4} placeholder="For example, compare the methods used by each study."
                        value={description} maxLength={16000} disabled={saving} onChange={event => setDescription(event.target.value)} />
                </label>
                <DragDropWrapper target={{ ...picks, disabled: saving, addCollection, addAttachments: add, onError: setError }}>
                    <div className="project-context">
                        <div className="display-flex items-center justify-between">
                            <span>Context <span className="font-color-tertiary">(optional)</span></span>
                            <AddSourcesMenu ref={menuRef} isMenuOpen={menu.isOpen} menuPosition={menu.position}
                                searchQuery={menu.query} querySource={menu.querySource} onQueryChange={menu.setQuery}
                                onOpen={position => { setError(''); menu.openFromButton(position); }} onDismiss={menu.dismiss} onCommit={menu.commit}
                                onResetQuery={menu.resetQuery} verticalPosition="below" menuPortalContainer={portal}
                                disabled={saving} menuAlign="end" triggerLabel="Add project context" triggerClassName="variant-ghost-secondary icon-only"
                                triggerContent={<Icon icon={PlusSignIcon} />}
                                target={{ ...picks, entries, pickCollection, setFilters: noop,
                                    filters: { libraryIds: [], collectionIds: collections.map(c => c.id), tagSelections: [] } }} />
                        </div>
                        <div className="font-color-secondary text-sm">Beaver uses these sources as background and can search elsewhere.</div>
                        {attachments.length ? (
                            <RequestChips userPrompt={{ attachments }} editing={saving ? undefined : {
                                onRemove: ref => { if (ref.kind === 'attachment') remove(ref.key); },
                                onRemoveAll: attachments.length > 1 ? () => setAttachments([]) : undefined,
                            }} />
                        ) : <div className="project-drop-hint">Drop Zotero items or files here, or use +</div>}
                        {tooManyImages && <div className="font-color-red text-sm" role="alert">
                            Annotation images exceed 10 MiB in total. Remove an image to save this project.
                        </div>}
                        {unavailable && <div className="font-color-secondary text-sm" role="status">
                            Some sources belong to unavailable or excluded libraries. Beaver skips them on this device.
                        </div>}
                        {!!picks.pendingCount && <span role="status">Adding sources…</span>}
                    </div>
                </DragDropWrapper>
                {error && <div role="alert" className="font-color-red text-sm">{error}</div>}
                <div className="display-flex justify-end gap-2">
                    <Button type="button" variant="subtle" onClick={close} disabled={saving}>Cancel</Button>
                    <Button type="submit" variant="solid" disabled={!canSave} loading={saving}>{project ? 'Save changes' : moveThreadId ? 'Create and move chat' : 'Create project'}</Button>
                </div>
            </form>
        </div>
    );
}
