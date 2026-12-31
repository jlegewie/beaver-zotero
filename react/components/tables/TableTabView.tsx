import React from 'react';
import { isFillableColumn, type TableSpec } from '@beaver/agent-core/layouts/table';
import { addColumnBlockedReason } from '@beaver/agent-core/layouts/tableMutations';
import { logger } from '@beaver/agent-core/platform/logger';
import { ResearchTable, type ResearchTableFocus, type ResearchTableHandle, type ResearchTableReveal } from '@beaver/agent-ui/layouts';
import { CitationReaderTargetContext } from '@beaver/agent-ui/chat/Citation';
import MarkdownRenderer from '../messages/MarkdownRenderer';
import {
    isTableItemError,
    readTable,
    tableFilesEditable,
    tableReadProblem,
    type TableRef,
} from '../../../src/services/artifacts/tableItemIdentity';
import {
    TableFillButton,
    useFillResultBanner,
    useNoCreditsNotice,
    useTableFillJob,
    type TableFillButtonHandle,
} from './TableFillControl';
import type { TableFillScope } from '@beaver/agent-core/protocol/tableFillProtocol';
import { updatesText, updatesTitle } from '@beaver/agent-core/run-state/tableFillCopy';
import { hasUpdates, tableUpdateInput } from '@beaver/agent-core/layouts/tableUpdates';
import { useTableUpdates } from './useTableUpdates';
import { findTableUpdates } from '../../../src/services/artifacts/tableUpdates';
import type { ResearchTableFill } from '@beaver/agent-ui/layouts';
import { TABLE_UPDATED_EVENT, type TableUpdatedDetail } from '../../../src/services/artifacts/tableStore';
import type {
    TableFocusTarget,
    TableTabMountOptions,
    TableTabRenderReport,
    TableTabRequest,
    TableViewCommand,
    TableViewMenuState,
} from '../../../src/ui/tableTabTypes';
import { getWindowRuntime } from '../../runtime/windowRuntime';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { exportTable, tableActionErrorMessage } from '../../../src/ui/tableDocumentActions';
import { TableVersionHistory } from './TableVersionHistory';
import { getTablesApi } from '../../../src/services/artifacts/tablesApi';
import { useTableDocuments } from './tableTabData';
import { readColumnWidths, saveColumnWidths } from './tableColumnWidths';
import { FILL_RUNNING_REASON, useTableEditing } from './useTableEditing';
import TableCardDropZone from './card/TableCardDropZone';
import { useAtomValue } from 'jotai';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import { eventManager } from '../../events/eventManager';
import { askAboutTableInChat, showTableInLibrary } from './tableWindowActions';
import { runTableViewCommand, tableViewMenuState, type TableViewCommandContext } from './tableViewCommands';

/** A value the tab's owner sets from outside React, read with `useSyncExternalStore`. */
export interface TableTabWarningSource {
    get(): string | null;
    subscribe(listener: () => void): () => void;
    /** Called when the tab is asked to read the table again. */
    onReload(listener: () => void): () => void;
    /** Called when the tab is asked to bring a row or cell into view. */
    onFocus(listener: (target: TableFocusTarget) => void): () => void;
    /** Called when the tab is asked to show a fill's failed rows, or to take its updates in. */
    onRequest(listener: (request: TableTabRequest) => void): () => void;
    /** Called when the window's selected tab changes. */
    onSelectionChange(listener: () => void): () => void;
}

/** What the tab's native menus run and read; see `TableTabHandle`. */
export interface TableViewCommands {
    command(command: TableViewCommand): boolean;
    menuState(): TableViewMenuState;
}

type Loaded = { spec: TableSpec; version: number };
type ViewState =
    | { kind: 'loading' }
    | { kind: 'table'; table: Loaded; error?: string }
    | { kind: 'error'; message: string };

/** The load whose commit the next layout effect reports. */
interface PendingReport {
    reason: TableTabRenderReport['reason'];
    started: number;
    readMs: number;
}

/**
 * The one message under the toolbar, the newest: a fill's result replaces an
 * edit's message, and an edit's message covers the result until dismissed.
 */
export function useTableMessage(
    toast: React.ReactElement | null,
    clearToast: () => void,
    fillBanner: React.ReactElement | null,
    fillJobId: string | null,
): React.ReactElement | null {
    React.useEffect(() => {
        if (fillJobId) clearToast();
    }, [fillJobId, clearToast]);
    return toast ?? fillBanner;
}

function sameTable(a: Loaded, b: Loaded): boolean {
    return a.version === b.version && JSON.stringify(a.spec) === JSON.stringify(b.spec);
}

/**
 * What the tab says when the table cannot be read. Over a table already on
 * screen, it also says that what is shown is the last version that loaded.
 */
function readFailure(error: unknown, onScreen: boolean): string {
    const problem = isTableItemError(error) ? tableReadProblem(error.code) : null;
    if (!problem) return String((error as Error)?.message ?? error);
    const message = `Beaver can't open this table. ${problem}`;
    return onScreen ? `${message} You're seeing the last version that loaded.` : message;
}

/**
 * Opens Beaver's chat beside the tab, with the table as its context, and puts
 * the cursor in the composer once the chat has mounted. A table in its own
 * window has no chat beside it: `askAboutTableInChat` attaches it to a main
 * window's chat instead.
 */
function askBeaver(): void {
    eventManager.dispatch('toggleChat', { forceOpen: true });
    setTimeout(() => eventManager.dispatch('focusInput', {}), 0);
}

const renderCellText = (text: string) => (
    // `markdown` is what the chat's citation styling is scoped to.
    <MarkdownRenderer content={text} className="markdown bt-md" />
);

/**
 * A stored table in the Beaver tab of a main window.
 *
 * It renders the store's last committed `table.json` and nothing else: the
 * spec the open handed over first, then a fresh read on every update event
 * for this table. The store emits that event after the write's render, so the
 * snapshot on disk is current by the time the tab re-reads. Reads are
 * sequenced: a read overtaken by a newer one is dropped.
 *
 * The surface is the shared research table (`ResearchTable`): the header and
 * toolbar, the grid with its tags, peek and hover cards, and the cell
 * inspector. What it shows beyond the spec is looked up here and handed in:
 * the documents' names and kinds, papers new in a source, the fill. Evidence
 * opens through the chat's `Citation` activation with the citation assembled
 * from the row, so nothing is added to a thread's citation store.
 */
export default function TableTabView({
    tableRef,
    options,
    warnings,
    commandsRef,
}: {
    tableRef: TableRef;
    options: TableTabMountOptions;
    warnings: TableTabWarningSource;
    /** Receives the native menus' commands and state for the table on screen. */
    commandsRef?: React.Ref<TableViewCommands>;
}): React.ReactElement {
    const surfaceWindow = useSurfaceWindow();
    const inWindow = options.surface === 'window';
    const [state, setState] = React.useState<ViewState>(() =>
        options.initial ? { kind: 'table', table: options.initial } : { kind: 'loading' },
    );
    const stateRef = React.useRef(state);
    stateRef.current = state;
    const warning = React.useSyncExternalStore(warnings.subscribe, warnings.get);
    const hostRef = React.useRef<HTMLDivElement>(null);
    const pending = React.useRef<PendingReport | null>(
        options.initial ? { reason: 'open', started: performance.now(), readMs: 0 } : null,
    );
    // Callbacks come from the esbuild side with the mount; keep the latest.
    const optionsRef = React.useRef(options);
    optionsRef.current = options;
    // The row or cell a citation asked for; each request gets a new token, so
    // the same cell asked for again is focused again.
    const focusRequests = React.useRef(0);
    const [focus, setFocus] = React.useState<ResearchTableFocus | null>(() =>
        options.focus ? { ...options.focus, token: ++focusRequests.current } : null,
    );
    // Rows or columns the user just added, brought into view.
    const [reveal, setReveal] = React.useState<ResearchTableReveal | null>(null);
    const [initialColumnWidths] = React.useState(() => readColumnWidths(tableRef));
    // Every successful read of the table, unchanged ones included (a tab
    // shown again): each looks the table's updates up again.
    const [reads, setReads] = React.useState(0);

    React.useEffect(() => {
        let live = true;
        let sequence = 0;
        const load = async (reason: PendingReport['reason']) => {
            const mine = ++sequence;
            const started = performance.now();
            try {
                const read = await readTable(tableRef);
                if (!live || mine !== sequence) return;
                setReads((n) => n + 1);
                // A re-read that finds the table unchanged (a tab selected
                // again) keeps what is on screen rather than re-rendering it.
                const current = stateRef.current;
                if (current.kind === 'table' && !current.error && sameTable(current.table, read)) return;
                pending.current = { reason, started, readMs: performance.now() - started };
                setState({ kind: 'table', table: read });
            } catch (error) {
                if (!live || mine !== sequence) return;
                logger(`TableTabView: could not read ${tableRef.key}: ${String((error as Error)?.message ?? error)}`, 2);
                // A table already on screen stays; the failure is reported over it.
                setState((current) =>
                    current.kind === 'table'
                        ? { kind: 'table', table: current.table, error: readFailure(error, true) }
                        : { kind: 'error', message: readFailure(error, false) },
                );
            }
        };
        if (!options.initial) void load('open');
        const unsubscribe = Zotero.Beaver.runtime.subscribeWindow(
            getWindowRuntime(),
            TABLE_UPDATED_EVENT,
            (detail: TableUpdatedDetail) => {
                if (detail?.libraryID === tableRef.libraryID && detail?.key === tableRef.key) void load('update');
            },
        );
        const stopReloads = warnings.onReload(() => void load('update'));
        // A write that committed between the opener's read and the
        // subscription above sent its event to nobody: read once more. The
        // version alone cannot tell, since one run's writes share a version.
        if (options.initial) void load('update');
        return () => {
            live = false;
            unsubscribe();
            stopReloads();
        };
        // The tab is mounted for one table; `options.initial` is read once.
    }, [tableRef.libraryID, tableRef.key]);

    const table = state.kind === 'table' ? state.table : null;
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const library = Zotero.Libraries.get(tableRef.libraryID);
    const readOnly = library ? !tableFilesEditable(library) : false;
    // A table that cannot take updates in (read-only, or in a library Beaver
    // may not read) offers none, so nothing is looked up.
    const updatable = !readOnly && searchableLibraryIds.includes(tableRef.libraryID);
    const updateInput = React.useMemo(
        () => (updatable ? tableUpdateInput(table?.spec ?? null) : null),
        // `reads`: a new input for every read, so each one looks again.
        [updatable, table?.spec, reads],
    );
    const fillJob = useTableFillJob(tableRef);
    const fillRunning = !!fillJob && fillJob.state !== 'done';
    const lookedUp = useTableUpdates(tableRef, updateInput, fillRunning);
    const documentRows = React.useMemo(() => new Set(lookedUp?.new_documents.map((entry) => entry.row)), [lookedUp]);
    const newBySource = React.useMemo(
        () => new Map(lookedUp?.new_items.map((source) => [source.source, source.ids.length])),
        [lookedUp],
    );
    const documents = useTableDocuments(table?.spec ?? null);
    const [actionError, setActionError] = React.useState<string | null>(null);
    const editDisabledReason = readOnly ? 'This library is read-only.' : undefined;
    const [dropNotice, setDropNotice] = React.useState<string | null>(null);
    // A plan asked for from a row, a column or the selection bar, shown by
    // the Fill button's popover.
    const fillButton = React.useRef<TableFillButtonHandle>(null);
    const requestFill = React.useCallback(async (scope: TableFillScope) => fillButton.current?.openPlan(scope), []);
    // On screen: the selected tab of a window that is not hidden. Unknown
    // (null) when the tab's owner cannot say which tab is selected.
    const tabSelected = React.useSyncExternalStore(warnings.onSelectionChange, () => options.isSelected?.() ?? null);
    const documentVisible = useDocumentVisible(surfaceWindow.document);
    const tabVisible = tabSelected === null ? null : tabSelected && documentVisible;
    const fillResult = useFillResultBanner(fillJob, tabVisible);
    // A fill commits one version; an edit between its commits would split it,
    // so the table is not editable while one runs.
    const tableDisabledReason = editDisabledReason ?? (fillRunning ? FILL_RUNNING_REASON : undefined);
    const fill = React.useMemo<ResearchTableFill>(
        () => ({
            disabledReason: tableDisabledReason,
            onFillRows: (rowIds) => requestFill({ kind: 'cells', rows: rowIds }),
            onFillColumn: (column) => requestFill({ kind: 'cells', columns: [column.id] }),
        }),
        [tableDisabledReason, requestFill],
    );
    const edits = useTableEditing({
        tableRef,
        spec: table?.spec ?? EMPTY_SPEC,
        disabledReason: tableDisabledReason,
        fillRunning,
        surfaceWindow,
        portalContainer: hostRef.current,
        newBySource,
        onEdit: fillResult.onActivity,
        onRowsAdded: (rowIds) => {
            // Rows outside "failed rows only" could not be shown.
            fillResult.showAllRows();
            setReveal({ rowIds, token: ++focusRequests.current });
        },
        onColumnsAdded: (columnIds) => setReveal({ columnIds, token: ++focusRequests.current }),
    });
    const { showAllRows, showFailedRows } = fillResult;
    // Without credits, a notice that filling needs them, under any other
    // message: it waits while an edit's or a fill's message is shown.
    const hasQuestions = !!table?.spec.columns.some(isFillableColumn);
    const noCreditsNotice = useNoCreditsNotice(hasQuestions && !readOnly && !fillRunning);
    const tableMessage =
        useTableMessage(edits.toast, edits.clearToast, fillResult.banner, fillResult.jobId) ?? noCreditsNotice;
    // What the chat asks of the tab (a fill's failed rows, or its Update),
    // done once the table is on screen.
    const [request, setRequest] = React.useState<TableTabRequest | null>(() => options.request ?? null);
    React.useEffect(() => warnings.onRequest(setRequest), [warnings]);
    const tableShown = state.kind === 'table';
    /**
     * Takes the table's updates in, as its Update does: looks them up again
     * on the table as stored now (what the notice shows may predate the last
     * change), adds the new items of its sources (a version of its own, with
     * Undo), then shows the plan of filling them and the rows with a new
     * document, which the user approves.
     */
    const { refreshSources } = edits;
    // One Update at a time: a second would refresh nothing and replace the plan.
    const applying = React.useRef(false);
    const [updating, setUpdating] = React.useState(false);
    // While an Update runs, its notice stays ("Updating…") even once adding
    // the new items has taken them out of the table's updates.
    const shownUpdates = React.useRef(lookedUp);
    if (!updating) shownUpdates.current = lookedUp;
    // An answer an Update has taken in stays hidden until the next lookup
    // answers for the table it changed.
    const takenIn = React.useRef<typeof lookedUp>(null);
    const updates = updating ? shownUpdates.current : lookedUp === takenIn.current ? null : lookedUp;
    const applyUpdates = React.useCallback(async () => {
        if (applying.current) return;
        if (!updatable) {
            setActionError(
                readOnly
                    ? 'This library is read-only, so the table cannot be updated.'
                    : 'Beaver cannot access this table’s library, so the table cannot be updated.',
            );
            return;
        }
        applying.current = true;
        setUpdating(true);
        try {
            const { spec } = await readTable(tableRef);
            const input = tableUpdateInput(spec);
            const current = input ? await findTableUpdates(tableRef, input) : null;
            if (!hasUpdates(current)) return;
            // A refused refresh shows why; the rows with a new document are still planned.
            const added = (await refreshSources(current.refresh_sources)) ?? [];
            const rows = [...added, ...current.new_documents.map((entry) => entry.row)];
            // The refresh changed the table: its answer is out of date until the next lookup.
            if (added.length) takenIn.current = shownUpdates.current;
            // A table without questions has nothing to fill: adding was the update.
            // Busy until the plan is shown: a second Update would replace it.
            if (rows.length && spec.columns.some(isFillableColumn)) await requestFill({ kind: 'cells', rows });
        } catch (error) {
            setActionError(tableActionErrorMessage(error, tableRef));
        } finally {
            applying.current = false;
            setUpdating(false);
        }
    }, [updatable, readOnly, tableRef, refreshSources, requestFill]);
    React.useEffect(() => {
        if (!request || !tableShown) return;
        setRequest(null);
        showFailedRows(request.job_id, request.row_ids);
    }, [request, tableShown, showFailedRows]);
    React.useEffect(
        () =>
            warnings.onFocus((target) => {
                // A row outside "failed rows only" could not be shown.
                showAllRows();
                setFocus({ ...target, token: ++focusRequests.current });
            }),
        [warnings, showAllRows],
    );

    React.useEffect(() => {
        if (table) optionsRef.current.onTitle(table.spec.title || 'Table');
    }, [table?.spec.title]);

    // Report the commit that put a load on screen: layout forced, so the
    // number holds even where rAF is throttled (a window in the background).
    React.useLayoutEffect(() => {
        const report = pending.current;
        if (!table || !report) return;
        pending.current = null;
        const host = hostRef.current;
        void host?.offsetHeight;
        optionsRef.current.onRendered?.({
            reason: report.reason,
            version: table.version,
            rows: table.spec.rows.length,
            readMs: Math.round(report.readMs),
            commitMs: Math.round(performance.now() - report.started),
            rowsInDom: host?.querySelectorAll('tbody > tr[data-row-id]').length ?? 0,
        });
    }, [table]);

    const itemID = Zotero.Items.getIDFromLibraryAndKey(tableRef.libraryID, tableRef.key);
    const research = React.useRef<ResearchTableHandle>(null);
    const onAskBeaver = inWindow ? () => void askAboutTableInChat(tableRef) : askBeaver;
    const onShowInLibrary = itemID
        ? () => void showTableInLibrary(itemID, inWindow ? null : surfaceWindow)
        : undefined;

    // The native menus' view of the tab, rebuilt every render so a menu reads
    // and acts on what is on screen now.
    React.useImperativeHandle(commandsRef, () => {
        const context = (): TableViewCommandContext => ({
            view: research.current,
            host: hostRef.current,
            editDisabled: !!tableDisabledReason,
            sourcesEditable: !readOnly,
            canUndo: edits.canUndo,
            undo: () => void edits.undo(),
            canAddColumn: !!table && !addColumnBlockedReason(table.spec),
            addColumn: edits.editing.onAddColumn,
            hasUpdates: hasUpdates(updates),
            applyUpdates: () => void applyUpdates(),
            removeRows: edits.removeRows,
            fillRunning,
            hasQuestions,
            openFillPlan: requestFill,
            stopFill: () => {
                if (fillJob) void Zotero.Beaver.tableFills?.stop(fillJob.job_id);
            },
            showInLibrary: onShowInLibrary,
            askBeaver: onAskBeaver,
        });
        return {
            command: (command) => runTableViewCommand(command, context()),
            menuState: () => tableViewMenuState(context()),
        };
    });

    if (state.kind === 'loading') {
        return <div className="p-4 font-color-secondary">Loading table…</div>;
    }
    if (state.kind === 'error') {
        return (
            <div role="alert" className="p-4">
                {state.message}
            </div>
        );
    }

    const notices = [warning, state.error, actionError, edits.error, dropNotice].filter(Boolean);

    return (
        // A citation opened from the table must not replace the tab it is in.
        <CitationReaderTargetContext.Provider value="window">
        <div
            ref={hostRef}
            className="display-flex flex-col h-full w-full min-w-0 min-h-0 relative"
            data-beaver-table-tab={tableRef.key}
        >
            <TableCardDropZone
                className="flex-1 min-h-0 min-w-0 relative"
                searchableLibraryIds={searchableLibraryIds}
                disabled={readOnly}
                onAddItems={edits.onDrop.onAddItems}
                onAddScopes={edits.onDrop.onAddScopes}
                onNotice={setDropNotice}
            >
                <ResearchTable
                    table={state.table.spec}
                    renderText={renderCellText}
                    documents={documents}
                    updates={
                        hasUpdates(updates)
                            ? {
                                  text: updatesText(updates, { sourceName: true }),
                                  title: updatesTitle(updates, { fills: hasQuestions }),
                                  onUpdate: () => void applyUpdates(),
                                  busy: updating,
                              }
                            : null
                    }
                    virtualize
                    initialColumnWidths={initialColumnWidths}
                    onColumnWidthsChange={(widths) => saveColumnWidths(tableRef, widths)}
                    onAskBeaver={onAskBeaver}
                    handleRef={research}
                    editing={edits.editing}
                    cellEditing={edits.cellEditing}
                    fill={fill}
                    filling={fillJob?.cells}
                    selectionActions={edits.selectionActions}
                    rowMenuItems={edits.rowMenuItems}
                    notice={notices.length ? notices.join(' ') : undefined}
                    headerEnd={(selectedRowIds: string[]) => (hasQuestions || fillRunning) && (
                        <TableFillButton
                            tableRef={tableRef}
                            table={state.table.spec}
                            job={fillJob}
                            improvableRows={documentRows}
                            disabledReason={editDisabledReason}
                            selectedRowIds={selectedRowIds}
                            ref={fillButton}
                        />
                    )}
                    banner={tableMessage ?? undefined}
                    onActivity={fillResult.onActivity}
                    onlyRows={fillResult.failedRows}
                    focus={focus}
                    reveal={reveal}
                    onCopy={(text) => Zotero.Utilities.Internal.copyTextToClipboard(text)}
                    onExport={(format, sort) => {
                        const win = surfaceWindow;
                        const api = getTablesApi();
                        if (!win || !api) {
                            setActionError('Export is unavailable right now.');
                            return;
                        }
                        setActionError(null);
                        exportTable(win, tableRef, () => api.local.commands(win), format, sort).catch((error) =>
                            setActionError(tableActionErrorMessage(error, tableRef)),
                        );
                    }}
                    onShowInLibrary={onShowInLibrary}
                    onOpenInWindow={options.moveToNewWindow}
                    renderVersionHistory={() => (
                        <TableVersionHistory
                            tableRef={tableRef}
                            currentVersion={state.table.version}
                            reloadKey={state.table}
                            readOnly={readOnly}
                            restoreDisabledReason={fillRunning ? FILL_RUNNING_REASON : undefined}
                        />
                    )}
                />
            </TableCardDropZone>
            {edits.overlay}
        </div>
        </CitationReaderTargetContext.Provider>
    );
}

/** What the editing hook reads before the table has loaded. */
const EMPTY_SPEC: TableSpec = { spec_version: 2, id: '', title: '', columns: [], rows: [] } as unknown as TableSpec;
