import React, { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { ProjectSummary } from '@beaver/agent-core/transport/threadService';
import HistoryRow, { type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import Button from '@beaver/agent-ui/primitives/Button';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { newThreadAtom, type ThreadData } from '../../atoms/threads';
import {
    EMPTY_THREAD_VIEW, projectEditorAtom, resolveThreadView, threadEntitiesAtom, threadViewsAtom,
} from '../../atoms/threadList';
import type { ThreadHistory } from '../../hooks/useThreadHistory';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { menuDivider } from '../../utils/saveNoteMenu';
import { ChattingIcon, DeleteIcon, EditIcon, Folder02Icon, Folder03Icon, Icon, SettingsIcon } from '../icons/icons';
import ChatLoadFailure from '../ChatLoadFailure';

interface Props {
    project: ProjectSummary;
    history: ThreadHistory;
    /** The density of the list's chat rows, so projects line up with them. */
    density: HistoryRowDensity;
    chatRow: (thread: ThreadData) => React.ReactNode;
    onOpened?: () => void;
}

function ProjectChats({ project, history, chatRow }: Props) {
    const key = `${history.viewKey}|project:${project.id}`;
    const view = useAtomValue(threadViewsAtom).get(key) ?? EMPTY_THREAD_VIEW;
    const entities = useAtomValue(threadEntitiesAtom);
    const { scope } = history;
    const request = React.useMemo(() => ({ key, query: '', scope, projectId: project.id, includeOtherCount: false }), [key, scope, project.id]);
    const repo = Zotero.Beaver.threads;
    useEffect(() => repo.retainView(key), [key, repo]);
    useEffect(() => {
        void repo.loadThreadPage(request);
    }, [repo, request, view.loadedAt]);
    const rows = resolveThreadView(view, entities).filter(t => t.projectId === project.id);
    return (
        <div className="project-chats" role="group" aria-label={project.data.name}>
            {rows.map(chatRow)}
            {view.status === 'loading' ? <Spinner size={14} />
                : view.error ? <ChatLoadFailure error={view.error} retry={() => void repo.loadThreadPage({ ...request, force: true })} />
                : view.hasMore ? <Button variant="ghost-secondary" onClick={() => void repo.loadMoreThreads(request)}>Show more chats</Button>
                : !rows.length && view.status === 'ready' ? <div className="text-sm font-color-tertiary px-2 py-1">No chats yet</div> : null}
        </div>
    );
}

export function ProjectHistory(props: Props) {
    const { project, density, onOpened } = props;
    const { id, data } = project;
    const [expanded, setExpanded] = useState(false);
    const [renaming, setRenaming] = useState(false);
    const edit = useSetAtom(projectEditorAtom);
    const newThread = useSetAtom(newThreadAtom);
    const win = useSurfaceWindow();
    const start = async () => {
        const navigation = await newThread({ window: win, projectId: id, leaveUnsent: true });
        if (navigation !== undefined) onOpened?.();
    };
    const remove = async () => {
        if (Zotero.Prompt.confirm({
            window: win, title: 'Delete project?',
            text: `Delete “${data.name}” and its saved context? Your chats will stay in your history.`,
            button0: 'Delete Project', button1: Zotero.Prompt.BUTTON_TITLE_CANCEL, defaultButton: 1,
        }) !== 0) return;
        try {
            await Zotero.Beaver.threads.deleteProject(id);
        } catch {
            win.alert('Could not delete this project. Try again.');
        }
    };
    return <>
        <HistoryRow density={density} name={data.name} expanded={expanded}
            rowAttributes={{ 'data-project-id': id }}
            nameContent={<span className="display-flex items-center gap-2">
                <Icon icon={expanded ? Folder03Icon : Folder02Icon} size={15} className="flex-shrink-0" />
                {data.name}
            </span>}
            onOpen={() => setExpanded(value => !value)}
            rename={renaming ? {
                onCancel: () => setRenaming(false),
                onCommit: name => {
                    setRenaming(false);
                    void Zotero.Beaver.threads.saveProject(id, { updated_at: project.updated_at, name })
                        .catch(() => win.alert('Could not rename this project. Check its latest settings and try again.'));
                },
            } : null}
            menuItems={() => [
                { label: 'Start Chat', icon: ChattingIcon, onClick: () => void start() },
                { label: 'Rename project', icon: EditIcon, onClick: () => setRenaming(true) },
                { label: 'Project Settings', icon: SettingsIcon, onClick: () => edit({ project }) },
                menuDivider('delete-project'),
                { label: 'Delete Project', icon: DeleteIcon, danger: true, onClick: () => void remove() },
            ]}
        />
        {expanded && <ProjectChats {...props} />}
    </>;
}
