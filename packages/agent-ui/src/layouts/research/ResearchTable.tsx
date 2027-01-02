import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { paperText } from "./PaperCell";
import { cellColumnProblem } from "@beaver/agent-core/layouts/tableEdit";
import { cellIdFor, isColumnSortable, isFillableColumn, isManualColumn, isUserWritableColumn, toPlainText, type Column, type Row, type TableSort, type TableSpec } from "@beaver/agent-core/layouts/table";
import { cellsToFill } from "@beaver/agent-core/layouts/tableFill";
import { addColumnBlockedReason } from "@beaver/agent-core/layouts/tableMutations";
import type { TableFillCells } from "@beaver/agent-core/protocol/tableFillProtocol";
import {
    ArrowDownIcon,
    ArrowLeftIcon,
    ArrowRightIcon,
    ArrowUpIcon,
    CancelIcon,
    CheckmarkCircleIcon,
    ChevronIcon,
    ClockIcon,
    CopyIcon,
    DeleteIcon,
    DownloadIcon,
    EditIcon,
    FileIcon,
    FilterIcon,
    Icon,
    LayersIcon,
    LibraryIcon,
    ListBulletIcon,
    MoreHorizontalIcon,
    PictureInPictureIcon,
    PlayIcon,
    PlusSignIcon,
    RepeatIcon,
    SearchIcon,
    TableIcon,
    TextIcon,
    UndoIcon,
    ViewIcon,
} from "../../icons";
import MenuButton from "../../primitives/MenuButton";
import ContextMenu, { type MenuItem, type MenuPosition } from "../../primitives/ContextMenu";
import { HoverLayerProvider, selectionWithin } from "../../primitives/HoverLayer";
import { FindQueryProvider } from "../../chat/findContext";
import { buildFilterMenu, buildSortMenu, columnFilterItems, FilterChips } from "../tableMenus";
import { renderPlainText, type TableDensity, type TextRenderer } from "../tableView";
import { useTableState } from "../useTableState";
import { CellEditor, editsAsList, type CellEditInput } from "./CellEditor";
import { CellInspector, type CellActionControls } from "./CellInspector";
import {
    cellFill,
    isNewRow,
    moveAfter,
    PAPER_HEADER,
    researchColumns,
    rowFills,
    sortOrderLabel,
    type ColumnDrop,
    type TableDocuments,
} from "./cellModel";
import { EmptyTableGuide } from "./EmptyTableGuide";
import { ResearchGrid, type CellAddress } from "./ResearchGrid";
import { AnchoredPopover, InlineText } from "./TableEditing";
import type { ColumnWidths } from "./useColumnResize";

/**
 * The table's updates, beside the sources chip: what changed in the library
 * that the table could take in ("3 new items · 2 new PDFs"), and its Update.
 */
export interface TableUpdatesNotice {
    text: string;
    /** The longer account, as a tooltip. */
    title?: string;
    /** Takes the updates in; absent ⇒ no Update button. */
    onUpdate?: () => void;
    /** An Update is under way. */
    busy?: boolean;
}

/** The column types a user may change a question column to. */
export type ResearchColumnType = "text" | "boolean" | "select";

/** Named, ordered and drawn as the column editor and the create card show them. */
const COLUMN_TYPE_LABELS: Array<{ type: ResearchColumnType; label: string; icon: React.ComponentType<React.SVGProps<SVGSVGElement>> }> = [
    { type: "text", label: "Text", icon: TextIcon },
    { type: "boolean", label: "Yes / no", icon: CheckmarkCircleIcon },
    { type: "select", label: "Category", icon: ListBulletIcon },
];

/**
 * The structural edit controls. Each is offered when its callback is
 * present; with `disabledReason` (a read-only library, a running fill) they
 * show disabled with that reason.
 */
export interface ResearchTableEditing {
    disabledReason?: string;
    onTitle?(title: string): void;
    onDescription?(description: string): void;
    /** The column menu's Edit column…. */
    onEditColumn?(column: Column): void;
    /** The toolbar's + Column and the (+) after the last column. */
    onAddColumn?(): void;
    onChangeType?(column: Column, type: ResearchColumnType): void;
    onRemoveColumn?(column: Column): void;
    /**
     * Moves a question column: the column menu's Move left and Move right,
     * and dragging its header. It goes just after the question column
     * `after`, or with null before every other question. The paper and the
     * year keep their places.
     */
    onMoveColumn?(column: Column, after: string | null): void;
    /** The sources popover's content, opened from the sources chip. */
    renderSources?(close: () => void): React.ReactNode;
    /** The + Items menu: in the toolbar after the notice, and in the empty table's guide. */
    addItems?: React.ReactNode;
}

/**
 * Editing cells (section 5's user cells): the editor on a cell, the
 * inspector's Edit and Reset to Beaver's answer, and Choose document.
 * With `disabledReason` (a read-only library) the controls show disabled.
 */
export interface ResearchCellEditing {
    disabledReason?: string;
    /** Writes the user's answer; resolves to the refusal's message, if any. */
    onEdit(row: Row, column: Column, input: CellEditInput): Promise<string | null>;
    /** Gives the cell back to Beaver: its earlier answer, or empty and pending. */
    onRestore(row: Row, column: Column): void;
    /** Choose document… for a library item's row; also the inspector's Change. */
    onChooseDocument?(row: Row): void;
}

/**
 * The fill entry points beside the Fill button: Refill row, Fill this column
 * and the selection bar's "Fill N rows". Each opens the Fill popover's plan.
 */
export interface ResearchTableFill {
    /** Why no fill can start now (a read-only library, a fill running). */
    disabledReason?: string;
    onFillRows(rowIds: string[]): void;
    onFillColumn(column: Column): void;
}

/**
 * A cell to bring into view from outside the tab: a citation to a cell, say.
 * `token` changes with each request, so asking for the same cell again
 * focuses it again.
 */
export interface ResearchTableFocus {
    rowId: string;
    columnId?: string;
    token: number | string;
}

/**
 * Rows or columns the user just added, to bring into view once the table has
 * them. `token` changes with each request.
 */
export interface ResearchTableReveal {
    rowIds?: readonly string[];
    columnIds?: readonly string[];
    token: number | string;
}

/** The view as the host's menus show it: what {@link ResearchTableHandle} would act on. */
export interface ResearchTableViewState {
    density: TableDensity;
    /** Question columns the viewer has hidden. */
    hiddenColumns: number;
    /** The search or a filter narrows the rows. */
    filtered: boolean;
    sorted: boolean;
    /** Selected rows, in view order. */
    selectedRowIds: string[];
    /** Rows in view. */
    rows: number;
    /** The search box is shown (the table has rows, whatever the view hides). */
    searchable: boolean;
    /** Text is selected in the table (its cells, expansions or inspector). */
    hasSelectedText: boolean;
    /** The More actions the host offers. */
    canCopy: boolean;
    canExport: boolean;
    hasVersionHistory: boolean;
    /** The sources can be shown and changed (the Sources popover). */
    canEditSources: boolean;
}

/**
 * Drives the surface from outside it: a host's native menus and shortcuts
 * reach the same view state and actions as the toolbar.
 */
export interface ResearchTableHandle {
    viewState(): ResearchTableViewState;
    setDensity(density: TableDensity): void;
    showHiddenColumns(): void;
    /** Clears the search and the filters. */
    clearFilters(): void;
    clearSort(): void;
    showVersionHistory(): void;
    copyAsText(): void;
    exportTable(format: "xlsx" | "csv"): void;
    /** Puts the cursor in the search box. */
    focusSearch(): void;
    /** Selects every row in view. */
    selectAllRows(): void;
    /** Copies the text selected in the table; false when none is. */
    copySelection(): boolean;
    openSources(): void;
}

export interface ResearchTableProps {
    table: TableSpec;
    renderText?: TextRenderer;
    /** The table's documents as the host looked them up (names and kinds). */
    documents?: TableDocuments;
    /** The updates notice beside the sources chip; null for none. */
    updates?: TableUpdatesNotice | null;
    /**
     * Controls at the header's right, after More actions (the Fill button);
     * a function receives the selected rows' ids, in view order.
     */
    headerEnd?: React.ReactNode | ((selectedRowIds: string[]) => React.ReactNode);
    /** A warning about the whole table, kept above the grid. */
    notice?: React.ReactNode;
    /** News above the grid, beside the side panel (a fill's result). */
    banner?: React.ReactNode;
    /**
     * The user acted on the table: selected a cell, opened the cell editor,
     * or changed the sort, filters or search.
     */
    onActivity?: () => void;
    /** Show only these rows (a fill's failed rows). */
    onlyRows?: ReadonlySet<string> | null;
    /** More actions: each is offered when its callback is present. */
    onCopy?: (text: string) => void;
    /**
     * Export the table as an Excel workbook or a CSV file: every row, in the
     * view's sort order when one is set.
     */
    onExport?: (format: "xlsx" | "csv", sort: TableSort | undefined) => void;
    onShowInLibrary?: () => void;
    /** Moves the table from its tab to a window of its own. */
    onOpenInWindow?: () => void;
    /** The version history view; offered under More actions when given. */
    renderVersionHistory?: () => React.ReactNode;
    /** Bulk verbs while rows are selected, after the count. */
    selectionActions?: (rowIds: string[], rows: Row[]) => React.ReactNode;
    /** More row actions, after Show in library. */
    rowMenuItems?: (row: Row) => MenuItem[];
    /** Cell editing; absent, cells are display only. */
    cellEditing?: ResearchCellEditing;
    /** Fill entry points in the row and column menus and the selection bar. */
    fill?: ResearchTableFill;
    /** The cells a running fill will still write; they show as filling until their answers land. */
    filling?: readonly TableFillCells[];
    /** Brings a row into view: opens the cell asked for in the inspector, or briefly highlights a row asked for alone. */
    focus?: ResearchTableFocus | null;
    /**
     * Rows or columns the user just added: scrolled to and briefly
     * highlighted. Rows the search or a filter hides are offered behind a
     * Show button instead.
     */
    reveal?: ResearchTableReveal | null;
    /** The structural edit controls; absent, the table is display only. */
    editing?: ResearchTableEditing;
    /**
     * The column widths the user set earlier, by column id, and the word when
     * they change them. The table keeps the widths itself; a host that wants
     * them back the next time stores them.
     */
    initialColumnWidths?: ColumnWidths;
    onColumnWidthsChange?: (widths: ColumnWidths) => void;
    /** Window the rows, for a long table. */
    virtualize?: boolean;
    /** Opens Beaver's chat on this table: offered by the empty table's guide. */
    onAskBeaver?: () => void;
    /** Receives the surface's {@link ResearchTableHandle}. */
    handleRef?: React.Ref<ResearchTableHandle>;
    className?: string;
}

const NO_ROWS: ReadonlySet<string> = new Set();

/** How long rows and columns the user just added, and a row asked for alone, stay highlighted. */
const ADDED_HIGHLIGHT_MS = 2000;

/** The cell being edited, and where its editor is: over the grid cell or in the inspector. */
type EditingCell = CellAddress & { surface: "grid" | "inspector"; row: Row; column: Column };

/** The side panel: a selected cell (a question, or the Paper cell) or the version history. */
type Panel = { kind: "cell"; address: CellAddress } | { kind: "history" };

const DENSITY_OPTIONS: Array<{ density: TableDensity; label: string; lines: number[] }> = [
    { density: "compact", label: "Compact rows", lines: [5, 9.5, 14, 18.5] },
    { density: "cozy", label: "Default rows", lines: [6, 12, 18] },
    { density: "tall", label: "Tall rows", lines: [8, 16] },
];

/**
 * Whether the toolbar's groups fit side by side in one row: the sum of their
 * visible items' widths and the gaps between them, the spacer's included.
 */
function toolbarFitsOneRow(toolbar: HTMLElement, win: Window): boolean {
    const number = (value: string | undefined) => parseFloat(value ?? "") || 0;
    const style = win.getComputedStyle(toolbar);
    const gap = number(style?.columnGap);
    const available = toolbar.clientWidth - number(style?.paddingLeft) - number(style?.paddingRight);
    let needed = 0;
    let groups = 0;
    for (const group of toolbarGroups(toolbar)) {
        const widths = Array.from(group.children)
            .map((item) => item.getBoundingClientRect().width)
            .filter((width) => width > 0);
        if (!widths.length) continue;
        const inner = number(win.getComputedStyle(group)?.columnGap);
        needed += widths.reduce((sum, width) => sum + width, 0) + inner * (widths.length - 1);
        groups += 1;
    }
    // One gap between groups, and one more around the spacer.
    needed += gap * groups;
    return needed <= available + 0.5;
}

/** The toolbar's groups: main or the selection bar, changes, view. */
function toolbarGroups(toolbar: HTMLElement): HTMLElement[] {
    return Array.from(toolbar.children).filter(
        (child): child is HTMLElement => (child as HTMLElement).dataset?.rtGroup !== undefined,
    );
}

/**
 * The research table tab: identity and actions, the toolbar, the grid and the
 * cell inspector.
 *
 * It renders the spec and nothing else: what the host knows beyond it (the
 * documents' names, new papers in a source, the fill) arrives as props, and
 * every edit control is a slot the host fills when it can make the edit.
 */
export function ResearchTable({
    table: spec,
    renderText = renderPlainText,
    documents,
    updates,
    headerEnd,
    notice,
    banner,
    onActivity,
    onlyRows,
    onCopy,
    onExport,
    onShowInLibrary,
    onOpenInWindow,
    renderVersionHistory,
    selectionActions,
    rowMenuItems,
    cellEditing,
    fill: fillActions,
    filling,
    focus,
    reveal,
    editing,
    initialColumnWidths,
    onColumnWidthsChange,
    virtualize,
    onAskBeaver,
    handleRef,
    className,
}: ResearchTableProps): React.ReactElement {
    // A past fill failure is irrelevant once there are no questions left.
    const table = useMemo(() => spec.columns.some(isFillableColumn) ? spec : {
        ...spec, rows: spec.rows.map((row) => row.failure ? { ...row, failure: undefined } : row),
    }, [spec]);
    const columns = useMemo(() => researchColumns(table), [table]);
    const fill = table.columns.some(isFillableColumn) ? fillActions : undefined;
    // The paper and the year are system columns, which the shared view state
    // hides by default; this table always draws them.
    const alwaysShown = useMemo(
        () => [columns.paper?.id, columns.year?.id].filter((id): id is string => !!id),
        [columns],
    );
    const state = useTableState(table, { density: "cozy", onlyRows, alwaysShown });
    // The toolbar's menus and chips name the paper column as its header does.
    const menuTable = useMemo(
        () =>
            columns.paper
                ? {
                      ...table,
                      columns: table.columns.map((column) =>
                          column === columns.paper ? { ...column, header: PAPER_HEADER } : column,
                      ),
                  }
                : table,
        [table, columns.paper],
    );
    const [columnWidths, setColumnWidths] = useState<ColumnWidths>(initialColumnWidths ?? {});
    const changeColumnWidths = useCallback(
        (widths: ColumnWidths) => {
            setColumnWidths(widths);
            onColumnWidthsChange?.(widths);
        },
        [onColumnWidthsChange],
    );
    const [panel, showPanel] = useState<Panel | null>(null);
    const [sourcesOpen, setSourcesOpen] = useState(false);
    const [editingCell, setEditingCell] = useState<EditingCell | null>(null);
    const retainEditorFocus = useRef<(sameCell?: boolean) => boolean>(null);
    const setPanel = useCallback((next: React.SetStateAction<Panel | null>) => {
        if (retainEditorFocus.current?.()) return false;
        setEditingCell(null);
        showPanel(next);
        return true;
    }, []);
    const editDisabled = editing?.disabledReason;
    // Both Add column controls: the edit's own reason, else the table's limits.
    const addColumnDisabled = editDisabled ?? addColumnBlockedReason(table);
    const scrollRef = useRef<HTMLDivElement>(null);
    // Holds the surface and its hover layers, which the provider draws beside it.
    const copyScopeRef = useRef<HTMLDivElement>(null);
    const selectionCopy = useSelectionCopy(copyScopeRef, onCopy);
    const activityRef = useRef(onActivity);
    activityRef.current = onActivity;
    // Rows highlighted now (just added, or asked for alone), and just-added
    // rows the view hides.
    const [addedRows, setAddedRows] = useState<ReadonlySet<string>>(NO_ROWS);
    const [hiddenAdded, setHiddenAdded] = useState<ReadonlySet<string>>(NO_ROWS);
    const [addedColumns, setAddedColumns] = useState<ReadonlySet<string>>(NO_ROWS);

    // A change of sort, filters or search is the user's: the first render
    // only sets them up, and a focus request's reveal forgets the last view.
    const viewKey = useRef<unknown[] | null>(null);
    useEffect(() => {
        const next = [state.sort, state.filters, state.searchTerms];
        const previous = viewKey.current;
        viewKey.current = next;
        if (previous && next.some((value, index) => value !== previous[index])) {
            activityRef.current?.();
            setHiddenAdded(NO_ROWS);
        }
    }, [state.sort, state.filters, state.searchTerms]);

    // The inspector follows its cell: closed when the row or column is gone.
    // The Paper cell opens the row's paper view.
    const selected = panel?.kind === "cell" ? panel.address : null;
    // Keep the original editor mounted if another writer removes its target
    // or changes its type. A protected draft remains available to copy.
    const liveRow = editingCell && table.rows.find((row) => row.id === editingCell.rowId);
    const liveColumn = editingCell ? columns.questions.find((column) => column.id === editingCell.columnId) : undefined;
    const editingRow = liveRow ?? editingCell?.row;
    const columnProblem = editingCell && cellColumnProblem(editingCell.column, liveColumn);
    const editingColumn = columnProblem ? editingCell?.column : liveColumn;
    const editingInInspector = editingCell?.surface === "inspector";
    const selectedRow = editingInInspector ? editingRow : selected ? table.rows.find((row) => row.id === selected.rowId) : undefined;
    const selectedColumn = editingInInspector ? editingColumn : selected
        ? columns.questions.find((column) => column.id === selected.columnId)
        : undefined;
    const selectedPaper = !!selected && !!columns.paper && selected.columnId === columns.paper.id;
    useEffect(() => {
        if (panel?.kind === "cell" && (!selectedRow || (!selectedColumn && !selectedPaper))) showPanel(null);
    }, [panel, selectedRow, selectedColumn, selectedPaper]);
    // The rail and Paper column are pinned only while the grid leaves at least
    // as much room beside them for answers; a narrow grid (a small window, the
    // inspector open) scrolls them away like any other column.
    // The sticky header covers the grid's top, so its height is the scroller's
    // scroll padding: a row or cell scrolled into view stops below it.
    // Decided again once the user has resized a column, not while they do:
    // the Paper column would jump from under the mouse.
    const [pinned, setPinned] = useState(false);
    useLayoutEffect(() => {
        const scroller = scrollRef.current;
        const Observer = scroller?.ownerDocument.defaultView?.ResizeObserver;
        if (!scroller || !Observer) return;
        const head = scroller.querySelector<HTMLElement>("thead");
        const update = () => {
            const width = ["rt-th-rail", "rt-th-paper"].reduce(
                (sum, name) => sum + (scroller.querySelector<HTMLElement>(`.${name}`)?.offsetWidth ?? 0),
                0,
            );
            if (!scroller.querySelector("[data-column-resizing]"))
                setPinned(width > 0 && scroller.clientWidth >= 2 * width);
            const headHeight = `${head?.offsetHeight ?? 0}px`;
            scroller.style.scrollPaddingTop = headHeight;
            // The start guide beside the rows sits under the sticky header.
            scroller.style.setProperty("--rt-head-h", headHeight);
        };
        const observer = new Observer(update);
        observer.observe(scroller);
        if (head) observer.observe(head);
        update();
        return () => observer.disconnect();
    }, [columnWidths]);
    // The inspector narrows the grid: keep its cell in view beside it, and
    // clear of the pinned Paper column.
    useEffect(() => {
        const scroller = scrollRef.current;
        if (!selected || !scroller) return;
        const esc = (value: string) => value.replace(/["\\]/g, "\\$&");
        const cell = scroller.querySelector<HTMLElement>(
            `tr[data-row-id="${esc(selected.rowId)}"] td[data-column-id="${esc(selected.columnId)}"]`,
        );
        cell?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        const paper = pinned ? cell?.parentElement?.querySelector<HTMLElement>(".rt-td-paper") : null;
        if (!cell || !paper || paper === cell) return;
        const covered = paper.getBoundingClientRect().right - cell.getBoundingClientRect().left;
        if (covered > 0) scroller.scrollLeft -= covered;
    }, [selected?.rowId, selected?.columnId]);

    const currentEdit = useRef(editingCell);
    currentEdit.current = editingCell;
    const openEditor = useCallback((address: CellAddress, surface: EditingCell["surface"] = "grid") => {
        const current = currentEdit.current;
        const same = current?.surface === surface && current.rowId === address.rowId && current.columnId === address.columnId;
        if (retainEditorFocus.current?.(same)) return;
        const row = table.rows.find((item) => item.id === address.rowId);
        const column = columns.questions.find((item) => item.id === address.columnId);
        if (row && column) setEditingCell({ ...address, surface, row, column });
        activityRef.current?.();
    }, [table.rows, columns.questions]);
    const returnFocus = useRef<CellAddress | string | null>(null);
    // The saved answer can arrive later and replace the inspector button.
    // Check focus as React detaches it, even in windows without focus events.
    const pencil = useRef<HTMLButtonElement | null>(null);
    const setPencil = useCallback((button: HTMLButtonElement | null) => {
        const previous = pencil.current;
        if (!button && previous && previous.ownerDocument.activeElement === previous) returnFocus.current = selected;
        pencil.current = button;
    }, [selected]);
    const finishEdit = (restoreFocus = true) => {
        if (!editingCell || currentEdit.current !== editingCell) return;
        if (restoreFocus) returnFocus.current = editingInInspector ? selected : cellIdFor(editingCell.rowId, editingCell.columnId);
        setEditingCell(null);
    };
    useLayoutEffect(() => {
        const target = returnFocus.current;
        returnFocus.current = null;
        const root = copyScopeRef.current;
        if (!target || editingCell || !root) return;
        if (typeof target !== "string" && target !== selected) return;
        const doc = root.ownerDocument;
        if (doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) return;
        const element = typeof target === "string"
            ? root.querySelector<HTMLElement>(`[id="${target.replace(/["\\]/g, "\\$&")}"]`)
            : pencil.current;
        element?.focus({ preventScroll: true });
    });
    const unavailable = !liveRow ? "This row was removed." : columnProblem ?? (!cellEditing ? "Editing is unavailable." : null);
    const cellEditor =
        editingCell && editingRow && editingColumn ? (
            <CellEditor
                key={`${editingCell.surface}/${editingCell.rowId}/${editingCell.columnId}`}
                inline={editingInInspector}
                retainFocus={retainEditorFocus}
                onCopy={onCopy}
                paper={paperText(editingRow, columns.paper?.id).title}
                disabledReason={unavailable ? `${unavailable} Copy your draft before cancelling.` : cellEditing?.disabledReason}
                column={editingColumn}
                cell={editingRow.cells[editingColumn.id]}
                onCancel={finishEdit}
                onSave={async (input) => {
                    if (!cellEditing || unavailable) return unavailable;
                    const refused = await cellEditing.onEdit(editingRow, editingColumn, input);
                    if (!refused) finishEdit();
                    return refused;
                }}
            />
        ) : null;
    // Scrolled to a frame after the editor opens, once the view with the row
    // in it (and a windowed grid's spacers) has rendered.
    const editIndex = editingCell?.surface === "grid" && !state.hiddenColumns.has(editingCell.columnId)
        ? state.rows.findIndex((row) => row.id === editingCell.rowId) : -1;
    useEffect(() => {
        const scroller = scrollRef.current;
        const win = scroller?.ownerDocument.defaultView;
        if (!editingCell || editIndex < 0 || !scroller || !win) return;
        const frame = win.requestAnimationFrame(() => {
            scrollRowIntoView(scroller, editingCell.rowId, editIndex);
            // The editor can extend below the last row.
            scroller.querySelector<HTMLElement>(".rt-cell-editor-layer:not([data-detached])")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        });
        return () => win.cancelAnimationFrame(frame);
        // Follow a reordering, while leaving deliberate scrolling alone.
    }, [editingCell, editIndex]);
    // What Fill this column would fill, by column: its pending cells.
    const fillable = useMemo(() => {
        const counts = new Map<string, number>();
        if (!fill) return counts;
        for (const [, column] of cellsToFill(table)) counts.set(column, (counts.get(column) ?? 0) + 1);
        return counts;
    }, [fill != null, table]);

    const fills = useMemo(() => rowFills(filling), [filling]);

    const onSelectCell = useCallback((address: CellAddress) => {
        if (!setPanel({ kind: "cell", address })) return;
        activityRef.current?.();
    }, [setPanel]);

    const rowMenu = useCallback(
        (row: Row): MenuItem[] => {
            const items: MenuItem[] = [];
            if (fill)
                items.push({
                    label: "Refill row",
                    icon: RepeatIcon,
                    disabled: !!fill.disabledReason,
                    onClick: () => fill.onFillRows([row.id]),
                });
            if (cellEditing?.onChooseDocument && row.ref?.kind === "item")
                items.push({
                    label: "Choose document…",
                    icon: FileIcon,
                    disabled: !!cellEditing.disabledReason,
                    onClick: () => cellEditing.onChooseDocument!(row),
                });
            return [...items, ...(rowMenuItems?.(row) ?? [])];
        },
        [rowMenuItems, fill, cellEditing],
    );

    // A column menu's sort entries: both directions, and Clear sort on the
    // column the view is sorted by.
    const sortEntries = useCallback(
        (column: Column): MenuItem[] => {
            if (!isColumnSortable(column)) return [];
            const year = column === columns.year;
            const items: MenuItem[] = [
                {
                    label: `Sort ${sortOrderLabel("asc", year)}`,
                    icon: ArrowUpIcon,
                    onClick: () => state.setSort({ column_id: column.id, direction: "asc" }),
                },
                {
                    label: `Sort ${sortOrderLabel("desc", year)}`,
                    icon: ArrowDownIcon,
                    onClick: () => state.setSort({ column_id: column.id, direction: "desc" }),
                },
            ];
            if (state.sort?.column_id === column.id)
                items.push({ label: "Clear sort", icon: CancelIcon, onClick: () => state.setSort(undefined) });
            return items;
        },
        [state, columns.year],
    );

    // Moves a question column beside another one in view.
    const moveColumn = useMemo(() => {
        if (!editing?.onMoveColumn || editing.disabledReason) return undefined;
        const onMoveColumn = editing.onMoveColumn;
        return (columnId: string, drop: ColumnDrop) => {
            const column = columns.questions.find((candidate) => candidate.id === columnId);
            if (column) onMoveColumn(column, moveAfter(columns.questions, columnId, drop));
        };
    }, [editing?.onMoveColumn, editing?.disabledReason, columns.questions]);
    const shownQuestions = useMemo(
        () => columns.questions.filter((column) => !state.hiddenColumns.has(column.id)),
        [columns.questions, state.hiddenColumns],
    );

    // A category or yes/no column's Filter submenu: its choices, then Clear
    // filter while one is active.
    const filterEntry = useCallback(
        (column: Column): MenuItem[] => {
            const choices = columnFilterItems(table, column, state);
            if (choices.length === 0) return [];
            const submenu = state.filters.some((filter) => filter.column_id === column.id)
                ? [
                      ...choices,
                      { label: "", isDivider: true, onClick: () => {} },
                      { label: "Clear filter", icon: CancelIcon, onClick: () => state.clearFilter(column.id) },
                  ]
                : choices;
            return [{ label: "Filter", icon: FilterIcon, onClick: () => {}, submenu }];
        },
        [table, state],
    );

    // A column's menu. The paper's and the year's offer only the sort; a
    // question's has its edits (when the host makes them), then the view's
    // own Sort, Filter and Hide, and Move left and right. Each can undo the
    // widths the user gave the columns.
    const columnMenu = useCallback(
        (column: Column): MenuItem[] => {
            const resetWidths: MenuItem[] = Object.keys(columnWidths).length
                ? [{ label: "Reset column widths", icon: UndoIcon, onClick: () => changeColumnWidths({}) }]
                : [];
            if (column === columns.paper || column === columns.year) return [...sortEntries(column), ...resetWidths];
            const items: MenuItem[] = [];
            const disabled = !!editing?.disabledReason;
            if (editing?.onEditColumn)
                items.push({ label: "Edit column…", icon: EditIcon, disabled, onClick: () => editing.onEditColumn!(column) });
            if (fill && isFillableColumn(column)) {
                const cells = fillable.get(column.id) ?? 0;
                items.push({
                    label: cells ? `Fill this column (${cells.toLocaleString("en-US")})` : "Fill this column",
                    icon: PlayIcon,
                    disabled: !!fill.disabledReason,
                    onClick: () => fill.onFillColumn(column),
                });
            }
            if (items.length) items.push({ label: "", isDivider: true, onClick: () => {} });
            items.push(...sortEntries(column), ...filterEntry(column));
            items.push({ label: "Hide column", icon: ViewIcon, onClick: () => state.toggleColumn(column.id) });
            items.push(...resetWidths);
            if (editing?.onMoveColumn) {
                // Beside the neighbouring columns in view, past any hidden between.
                const at = shownQuestions.indexOf(column);
                items.push(
                    {
                        label: "Move left",
                        icon: ArrowLeftIcon,
                        disabled: disabled || at <= 0,
                        onClick: () => moveColumn?.(column.id, { before: shownQuestions[at - 1].id }),
                    },
                    {
                        label: "Move right",
                        icon: ArrowRightIcon,
                        disabled: disabled || at === -1 || at >= shownQuestions.length - 1,
                        onClick: () => moveColumn?.(column.id, { after: shownQuestions[at + 1].id }),
                    },
                );
            }
            if (editing?.onChangeType) {
                const current = COLUMN_TYPE_LABELS.find((entry) => entry.type === column.type);
                items.push({
                    label: "Change type",
                    icon: current?.icon ?? TextIcon,
                    disabled,
                    onClick: () => {},
                    submenu: COLUMN_TYPE_LABELS.filter((entry) => entry.type !== column.type).map((entry) => ({
                        label: entry.label,
                        icon: entry.icon,
                        onClick: () => editing.onChangeType!(column, entry.type),
                    })),
                });
            }
            if (editing?.onRemoveColumn) {
                items.push({ label: "", isDivider: true, onClick: () => {} });
                items.push({
                    label: "Remove column",
                    disabled,
                    // Drawn like an item's own icon and label, in the danger colour.
                    customContent: (
                        <span className="display-flex items-center gap-2 w-full min-w-0 rt-menu-danger">
                            <Icon icon={DeleteIcon} size={14} className="flex-shrink-0" />
                            <span className="flex-1 text-base truncate">Remove column</span>
                        </span>
                    ),
                    onClick: () => editing.onRemoveColumn!(column),
                });
            }
            return items;
        },
        [editing, state, fill, fillable, columns, sortEntries, filterEntry, moveColumn, shownQuestions, columnWidths, changeColumnWidths],
    );
    const hiddenQuestions = columns.questions.filter((column) => state.hiddenColumns.has(column.id));

    // Previous and next row in the view's order, keeping the column (or the
    // paper view).
    const rowIndex = selected ? state.rows.findIndex((row) => row.id === selected.rowId) : -1;
    const stepRow = (delta: number) => {
        const next = state.rows[rowIndex + delta];
        if (!next || panel?.kind !== "cell") return;
        if (!setPanel({ kind: "cell", address: { rowId: next.id, columnId: panel.address.columnId } })) return;
        scrollRowIntoView(scrollRef.current, next.id, rowIndex + delta);
    };

    // A focus request from outside: show what hides the row or the cell (a
    // filter, a hidden column), then, once that view has rendered, scroll to
    // the row and open its cell. A row asked for alone, or by a column without
    // an inspector view (Paper, year), is highlighted instead.
    const lastFocus = useRef<ResearchTableFocus["token"] | null>(null);
    const revealedFor = useRef<ResearchTableFocus["token"] | null>(null);
    useLayoutEffect(() => {
        if (!focus || focus.token === lastFocus.current) return;
        // A row or column not rendered yet (a reused tab still reading the
        // table) waits for the table that has it.
        const row = table.rows.find((candidate) => candidate.id === focus.rowId);
        if (!row || (focus.columnId && !table.columns.some((column) => column.id === focus.columnId))) return;
        // Treat a citation like a cell click. Refuse it before revealing
        // anything, so it cannot disturb the view around a draft.
        if (retainEditorFocus.current?.()) {
            lastFocus.current = focus.token;
            return;
        }
        const columnId = columns.questions.some((column) => column.id === focus.columnId) ? focus.columnId : undefined;
        const viewIndex = state.rows.findIndex((candidate) => candidate.id === row.id);
        const hidden = columnId !== undefined && state.hiddenColumns.has(columnId);
        if ((viewIndex < 0 || hidden) && revealedFor.current !== focus.token) {
            revealedFor.current = focus.token;
            if (viewIndex < 0) {
                viewKey.current = null;
                state.clearFilters();
            }
            if (hidden) state.toggleColumn(columnId);
            return;
        }
        lastFocus.current = focus.token;
        // A row cited alone closes a cell inspector, which would show another cell.
        const opened = columnId
            ? setPanel({ kind: "cell", address: { rowId: row.id, columnId } })
            : setPanel((current) => (current?.kind === "cell" ? null : current));
        if (!opened) return;
        if (!columnId) setAddedRows(new Set([row.id]));
        scrollRowIntoView(scrollRef.current, row.id, viewIndex >= 0 ? viewIndex : undefined);
    }, [focus, table, state, columns.questions, setPanel]);

    // Rows the user just added: once the table has them, scroll to the first
    // in the view's order and highlight those shown. Rows the search or a
    // filter hides wait behind Show rather than undoing the user's view.
    const showRows = (ids: ReadonlySet<string>) => {
        const shown = state.rows.filter((row) => ids.has(row.id));
        const shownIds = new Set(shown.map((row) => row.id));
        if (shown.length) {
            setAddedRows(shownIds);
            scrollRowIntoView(scrollRef.current, shown[0].id, state.rows.indexOf(shown[0]), "center");
        }
        setHiddenAdded(new Set(table.rows.filter((row) => ids.has(row.id) && !shownIds.has(row.id)).map((row) => row.id)));
    };
    // Columns the user just added are shown (should the view hide one) and
    // highlighted; the grid then scrolls sideways to the first.
    const showColumns = (ids: ReadonlySet<string>) => {
        ids.forEach((id) => state.hiddenColumns.has(id) && state.toggleColumn(id));
        setAddedColumns(ids);
    };
    const lastReveal = useRef<ResearchTableReveal["token"] | null>(null);
    useLayoutEffect(() => {
        if (!reveal || reveal.token === lastReveal.current) return;
        const rowIds = new Set(reveal.rowIds);
        const columnIds = new Set(reveal.columnIds);
        // The edit's result can arrive before the re-read that has its rows
        // or columns.
        if (rowIds.size && !table.rows.some((row) => rowIds.has(row.id))) return;
        if (columnIds.size && !columns.questions.some((column) => columnIds.has(column.id))) return;
        lastReveal.current = reveal.token;
        if (rowIds.size) showRows(rowIds);
        if (columnIds.size) showColumns(columnIds);
    }, [reveal, table, state.rows, columns.questions]);
    // Show: clears the search and filters, then reveals the rows in that view.
    const [showingAdded, setShowingAdded] = useState(false);
    useLayoutEffect(() => {
        if (!showingAdded) return;
        setShowingAdded(false);
        showRows(hiddenAdded);
    }, [showingAdded]);
    useEffect(() => {
        if (!addedRows.size) return;
        // A row asked for again while its tint fades keeps its class, so the
        // animation would run on: start it over, with the timer.
        scrollRef.current?.querySelectorAll("tr.rt-row-added > .rt-td").forEach((cell) =>
            cell.getAnimations?.().forEach((animation) => {
                if ((animation as CSSAnimation).animationName === "rt-row-added") animation.currentTime = 0;
            }),
        );
        const timer = setTimeout(() => setAddedRows(NO_ROWS), ADDED_HIGHLIGHT_MS);
        return () => clearTimeout(timer);
    }, [addedRows]);
    useLayoutEffect(() => {
        if (!addedColumns.size) return;
        const first = columns.questions.find((column) => addedColumns.has(column.id));
        if (first) scrollColumnIntoView(scrollRef.current, first.id, pinned);
        const timer = setTimeout(() => setAddedColumns(NO_ROWS), ADDED_HIGHLIGHT_MS);
        return () => clearTimeout(timer);
    }, [addedColumns]);

    // The inspector's controls for the cell: the Edit pencil beside the
    // answer, and on the user's own answer Reset to Beaver's answer under it;
    // Change beside the document.
    const cellActions = cellEditing
        ? (row: Row, column: Column): CellActionControls => {
              if (!isUserWritableColumn(column)) return {};
              const disabled = !!cellEditing.disabledReason;
              const title = cellEditing.disabledReason;
              const editLabel = isManualColumn(column) ? "Edit entry" : "Edit answer";
              const cell = row.cells[column.id];
              const mine = cell?.provenance === "user";
              return {
                  edit: (
                      <button
                          type="button"
                          className="rt-icon-button rt-inspector-edit"
                          ref={setPencil}
                          aria-label={editLabel}
                          disabled={disabled}
                          title={title ?? editLabel}
                          onClick={() => openEditor({ rowId: row.id, columnId: column.id }, "inspector")}
                      >
                          <Icon icon={EditIcon} size={13} />
                      </button>
                  ),
                  more: mine && !isManualColumn(column) ? (
                      <button
                          type="button"
                          className="rt-inspector-link"
                          disabled={disabled}
                          title={title ?? (cell.replaced ? undefined : "Beaver fills this cell again on the next Fill.")}
                          onClick={() => cellEditing.onRestore(row, column)}
                      >
                          {cell.replaced ? "Reset to Beaver’s answer" : "Reset"}
                      </button>
                  ) : undefined,
              };
          }
        : undefined;
    const documentAction = cellEditing?.onChooseDocument
        ? (row: Row): React.ReactNode =>
              row.ref?.kind === "item" ? (
                  <button
                      type="button"
                      className="rt-inspector-action rt-inspector-change"
                      disabled={!!cellEditing.disabledReason}
                      title={cellEditing.disabledReason ?? "Choose the document this row is read from"}
                      onClick={() => cellEditing.onChooseDocument!(row)}
                  >
                      Change
                  </button>
              ) : null
        : undefined;

    const copyAsText = () => {
        // The paper and the year are always columns here, though the shared
        // view state hides system columns by default.
        const visible = table.columns.filter(
            (column) =>
                column === columns.paper ||
                column === columns.year ||
                (columns.questions.includes(column) && !state.hiddenColumns.has(column.id)),
        );
        onCopy?.(toPlainText(table, state.rows, visible));
    };
    const moreItems: MenuItem[] = [];
    if (onCopy) moreItems.push({ label: "Copy as text", icon: CopyIcon, onClick: copyAsText });
    if (onExport)
        moreItems.push(
            { label: "Export to Excel", icon: DownloadIcon, onClick: () => onExport("xlsx", state.sort) },
            { label: "Export CSV", icon: DownloadIcon, onClick: () => onExport("csv", state.sort) },
        );
    if (onShowInLibrary) moreItems.push({ label: "Show in library", icon: LibraryIcon, onClick: onShowInLibrary });
    if (onOpenInWindow)
        moreItems.push({ label: "Open in new window", icon: PictureInPictureIcon, onClick: onOpenInWindow });
    if (renderVersionHistory)
        moreItems.push({ label: "Version history", icon: ClockIcon, onClick: () => setPanel({ kind: "history" }) });

    const selectedIds = state.rows.filter((row) => state.selectedRows.has(row.id)).map((row) => row.id);

    // Rebuilt every render, so a host reads the view as it is now.
    useImperativeHandle(handleRef, () => ({
        viewState: () => ({
            density: state.density,
            hiddenColumns: hiddenQuestions.length,
            filtered: state.hasFilters,
            sorted: !!state.sort,
            selectedRowIds: selectedIds,
            rows: state.rows.length,
            searchable: table.rows.length > 0,
            hasSelectedText: !!selectedTextWithin(copyScopeRef.current).trim(),
            canCopy: !!onCopy,
            canExport: !!onExport,
            hasVersionHistory: !!renderVersionHistory,
            canEditSources: !!editing?.renderSources,
        }),
        setDensity: (density) => state.setDensity(density),
        showHiddenColumns: () => hiddenQuestions.forEach((column) => state.toggleColumn(column.id)),
        clearFilters: () => state.clearFilters(),
        clearSort: () => state.setSort(undefined),
        showVersionHistory: () => {
            if (renderVersionHistory) setPanel({ kind: "history" });
        },
        copyAsText,
        exportTable: (format) => onExport?.(format, state.sort),
        focusSearch: () => {
            const input = copyScopeRef.current?.querySelector<HTMLInputElement>(".rt-search input");
            input?.focus();
            input?.select();
        },
        selectAllRows: () => {
            if (!state.allInViewSelected) state.toggleSelectAll();
        },
        copySelection: () => {
            const text = selectedTextWithin(copyScopeRef.current);
            if (!text.trim() || !onCopy) return false;
            onCopy(text);
            return true;
        },
        openSources: () => {
            if (!editing?.renderSources) return;
            // The popover hangs off the Sources chip, which a row selection hides.
            state.clearSelection();
            setSourcesOpen(true);
        },
    }));
    const sourceCount = table.sources?.length ?? 0;
    const items = table.rows.length;
    // A table that can be edited shows how to start it until it has rows and
    // a question: where its rows would be while it has none (and none of the
    // controls that act on rows), then beside the rows, where the questions'
    // columns will be, until the first question is added. Not while a search
    // or filter hides every row: the grid says so instead.
    const startGuide =
        editing && !editDisabled && (items === 0 || (columns.questions.length === 0 && editing.onAddColumn && state.rows.length > 0)) ? (
            <EmptyTableGuide
                addItems={editing.addItems}
                onAddColumn={columns.questions.length === 0 ? editing.onAddColumn : undefined}
                addColumnDisabledReason={addColumnDisabled}
                onAskBeaver={onAskBeaver}
                canFill={!!fill || (!!fillActions && columns.questions.length === 0)}
                itemCount={items}
            />
        ) : null;
    const sourcesLabel = `${sourceCount ? `${sourceCount} ${sourceCount === 1 ? "source" : "sources"} · ` : ""}${items} ${items === 1 ? "item" : "items"}`;
    const filterItems = buildFilterMenu(menuTable, state);
    const sortItems = buildSortMenu(menuTable, state);
    const sortColumn = state.sort ? menuTable.columns.find((column) => column.id === state.sort!.column_id) : undefined;

    // The toolbar is one row while everything fits in one; otherwise the
    // changes group (updates, add actions, the view's notices) takes a row of
    // its own and the rest keeps the first. Measured from the groups' items,
    // whose widths do not depend on where the group sits, again on a resize
    // and whenever what the toolbar shows changes.
    const toolbarRef = useRef<HTMLDivElement>(null);
    const [stackedToolbar, setStackedToolbar] = useState(false);
    useLayoutEffect(() => {
        const toolbar = toolbarRef.current;
        const win = toolbar?.ownerDocument.defaultView as
            | (Window & { ResizeObserver?: typeof ResizeObserver; MutationObserver: typeof MutationObserver })
            | null
            | undefined;
        if (!toolbar || !win) return;
        const resized = win.ResizeObserver ? new win.ResizeObserver(() => measure()) : null;
        const observeItems = () => {
            resized?.disconnect();
            resized?.observe(toolbar);
            for (const group of toolbarGroups(toolbar)) for (const item of Array.from(group.children)) resized?.observe(item);
        };
        const measure = () => setStackedToolbar(!toolbarFitsOneRow(toolbar, win));
        // Items come and go (a notice, a filter chip): observe the new set.
        const changed = new win.MutationObserver(() => {
            observeItems();
            measure();
        });
        changed.observe(toolbar, { childList: true, subtree: true, characterData: true });
        observeItems();
        measure();
        return () => {
            changed.disconnect();
            resized?.disconnect();
        };
    }, []);

    const surface = (
        <div ref={copyScopeRef} className="rt-copy-scope" onContextMenu={selectionCopy.onContextMenu}>
            <HoverLayerProvider>
                <section className={`bt-surface rt-surface${className ? ` ${className}` : ""}`}>
                    <header className="rt-header">
                        <span className="rt-header-icon" aria-hidden="true">
                            <Icon icon={TableIcon} size={18} />
                        </span>
                        <div className="rt-identity">
                            {editing?.onTitle ? (
                                <InlineText
                                    as="h1"
                                    className="rt-title"
                                    value={table.title || ""}
                                    placeholder="Table"
                                    label="Rename table"
                                    disabledReason={editDisabled}
                                    onSave={editing.onTitle}
                                />
                            ) : (
                                <h1 className="rt-title">{table.title || "Table"}</h1>
                            )}
                            {editing?.onDescription ? (
                                <InlineText
                                    className="rt-description"
                                    value={table.description ?? ""}
                                    placeholder="Add a description"
                                    label="Edit description"
                                    multiline
                                    disabledReason={editDisabled}
                                    onSave={editing.onDescription}
                                />
                            ) : table.description ? (
                                <p className="rt-description">{table.description}</p>
                            ) : null}
                        </div>
                        <div className="rt-header-actions">
                            {moreItems.length ? (
                                <MenuButton
                                    menuItems={moreItems}
                                    variant="surface"
                                    icon={MoreHorizontalIcon}
                                    className="rt-more"
                                    ariaLabel="More actions"
                                />
                            ) : null}
                            {typeof headerEnd === "function" ? headerEnd(selectedIds) : headerEnd}
                        </div>
                    </header>

                    <div className={`rt-toolbar${stackedToolbar ? " rt-toolbar-stacked" : ""}`} ref={toolbarRef}>
                        {selectedIds.length > 0 ? (
                            <div className="rt-selectionbar" data-rt-group="">
                                <span className="rt-selection-count" role="status">
                                    {selectedIds.length} selected
                                </span>
                                {fill ? (
                                    <button
                                        type="button"
                                        className="rt-selection-action rt-selection-fill"
                                        disabled={!!fill.disabledReason}
                                        title={fill.disabledReason}
                                        onClick={() => fill.onFillRows(selectedIds)}
                                    >
                                        {selectedIds.length === 1 ? "Fill 1 row" : `Fill ${selectedIds.length} rows`}
                                    </button>
                                ) : null}
                                {selectionActions?.(
                                    selectedIds,
                                    state.rows.filter((row) => state.selectedRows.has(row.id)),
                                )}
                                <button
                                    type="button"
                                    className="rt-icon-button"
                                    aria-label="Clear selection"
                                    onClick={state.clearSelection}
                                >
                                    <Icon icon={CancelIcon} size={12} />
                                </button>
                            </div>
                        ) : (
                            <div className="rt-toolbar-main" data-rt-group="">
                                {editing?.renderSources ? (
                                    <AnchoredPopover
                                        open={sourcesOpen}
                                        label="Sources"
                                        className="rt-sources-popover"
                                        onClose={() => setSourcesOpen(false)}
                                        anchor={
                                            <button
                                                type="button"
                                                className="rt-sources-chip rt-sources-button"
                                                aria-haspopup="dialog"
                                                aria-expanded={sourcesOpen}
                                                onClick={() => setSourcesOpen((open) => !open)}
                                            >
                                                <Icon icon={LayersIcon} size={14} />
                                                {sourcesLabel}
                                                <Icon icon={ChevronIcon} size={11} className="rt-chip-chevron" />
                                            </button>
                                        }
                                    >
                                        {editing.renderSources(() => setSourcesOpen(false))}
                                    </AnchoredPopover>
                                ) : (
                                    <span className="rt-sources-chip" title={sourceNames(table)}>
                                        <Icon icon={LayersIcon} size={14} />
                                        {sourcesLabel}
                                    </span>
                                )}
                            </div>
                        )}
                        {/* The add actions, what the table could take in, and the
                            view's own notices: a row of their own when the
                            toolbar is too narrow for one (`stackedToolbar`). */}
                        <div className="rt-toolbar-changes" data-rt-group="">
                            {selectedIds.length === 0 && (editing?.addItems || editing?.onAddColumn) ? (
                                // The add actions stay together.
                                <span className="rt-toolbar-adds">
                                    {editing.addItems}
                                    {editing.onAddColumn ? (
                                        // A disabled button shows no tooltip of its own.
                                        <span title={addColumnDisabled}>
                                            <button
                                                type="button"
                                                className="rt-add-column-action"
                                                aria-label="Add column"
                                                disabled={!!addColumnDisabled}
                                                onClick={editing.onAddColumn}
                                            >
                                                <Icon icon={PlusSignIcon} size={13} />
                                                <span>Column</span>
                                            </button>
                                        </span>
                                    ) : null}
                                </span>
                            ) : null}
                            {/* After the add actions, which keep their place when it comes and goes. */}
                            {updates && selectedIds.length === 0 ? (
                                <span className="rt-updates" role="status" title={updates.title}>
                                    <span className="rt-dot" aria-hidden="true" />
                                    {updates.text}
                                    {updates.onUpdate ? (
                                        <button
                                            type="button"
                                            className="rt-updates-action"
                                            disabled={!!editDisabled || !!updates.busy}
                                            title={editDisabled ?? updates.title}
                                            onClick={updates.onUpdate}
                                        >
                                            {updates.busy ? "Updating…" : "Update"}
                                        </button>
                                    ) : null}
                                </span>
                            ) : null}
                            <FilterChips table={menuTable} state={state} />
                            {hiddenQuestions.length > 0 ? (
                                <button
                                    type="button"
                                    className="rt-hidden-columns"
                                    title={hiddenQuestions.map((column) => column.header).join("\n")}
                                    onClick={() => hiddenQuestions.forEach((column) => state.toggleColumn(column.id))}
                                >
                                    {hiddenQuestions.length === 1
                                        ? "1 hidden column · Show"
                                        : `${hiddenQuestions.length} hidden columns · Show`}
                                </button>
                            ) : null}
                            {hiddenAdded.size > 0 ? (
                                <button
                                    type="button"
                                    className="rt-hidden-columns rt-hidden-added"
                                    title="The search or filters hide them"
                                    onClick={() => {
                                        state.clearFilters();
                                        setShowingAdded(true);
                                    }}
                                >
                                    {hiddenAdded.size === 1
                                        ? "1 added item hidden · Show"
                                        : `${hiddenAdded.size} added items hidden · Show`}
                                </button>
                            ) : null}
                        </div>
                        <span className="rt-spacer" />
                        {items > 0 ? (
                            <div className="rt-toolbar-view" data-rt-group="">
                                <label className="rt-search">
                                    <Icon icon={SearchIcon} size={14} />
                                    <input
                                        type="text"
                                        placeholder="Search rows"
                                        aria-label="Search rows"
                                        value={state.quickFilter}
                                        onChange={(event) => state.setQuickFilter(event.target.value)}
                                    />
                                </label>
                                {filterItems.length ? (
                                    <MenuButton
                                        menuItems={filterItems}
                                        variant={state.filters.length ? "surface" : "ghost-secondary"}
                                        icon={FilterIcon}
                                        buttonLabel="Filter"
                                        className="rt-toolbar-button"
                                        ariaLabel="Filter rows"
                                        maxHeight="24rem"
                                        width="16rem"
                                    />
                                ) : null}
                                {sortItems.length ? (
                                    <MenuButton
                                        menuItems={sortItems}
                                        variant={sortColumn ? "surface" : "ghost-secondary"}
                                        icon={ChevronIcon}
                                        buttonLabel={
                                            sortColumn
                                                ? `Sort: ${sortColumn.header} ${state.sort!.direction === "asc" ? "↑" : "↓"}`
                                                : "Sort"
                                        }
                                        className="rt-toolbar-button"
                                        ariaLabel="Sort rows"
                                        maxHeight="24rem"
                                        width="16rem"
                                    />
                                ) : null}
                                <div className="rt-density" role="group" aria-label="Row height">
                                    {DENSITY_OPTIONS.map((option) => (
                                        <button
                                            key={option.density}
                                            type="button"
                                            aria-label={option.label}
                                            title={option.label}
                                            aria-pressed={state.density === option.density}
                                            className={state.density === option.density ? "rt-active" : ""}
                                            onClick={() => state.setDensity(option.density)}
                                        >
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                                                <path d={option.lines.map((y) => `M4 ${y}h16`).join("")} />
                                            </svg>
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ) : null}
                    </div>

                    <div className="rt-body">
                        {/* The grid's column: the notice and the banner span the
                            grid only, so the side panel starts under the toolbar. */}
                        <div className="rt-main">
                            {notice ? (
                                <div className="bt-notice" role="status">
                                    {notice}
                                </div>
                            ) : null}
                            {banner ? (
                                <div className="bt-banner" role="status">
                                    {banner}
                                </div>
                            ) : null}
                            <div ref={scrollRef} className="bt-scroll rt-scroll" data-pinned={pinned || undefined}>
                                <ResearchGrid
                                    table={table}
                                    state={state}
                                    columns={columns}
                                    renderText={renderText}
                                    documents={documents}
                                    selected={selected}
                                    onSelectCell={onSelectCell}
                                    rowMenuItems={rowMenu}
                                    columnMenuItems={columnMenu}
                                    onMoveColumn={moveColumn}
                                    columnWidths={columnWidths}
                                    onColumnWidths={changeColumnWidths}
                                    onAddColumn={editing?.onAddColumn}
                                    addColumnDisabledReason={addColumnDisabled}
                                    onEditCell={cellEditing ? openEditor : undefined}
                                    cellEditDisabledReason={cellEditing?.disabledReason}
                                    onCopyCell={onCopy}
                                    cellEditor={
                                        cellEditor && editingCell && editingColumn && !editingInInspector
                                            ? { address: editingCell, list: editsAsList(editingColumn), content: cellEditor }
                                            : null
                                    }
                                    fills={fills}
                                    addedRows={addedRows}
                                    addedColumns={addedColumns}
                                    virtualize={virtualize}
                                    emptyText="No items yet"
                                    filteredEmptyText="No rows match the search or filters"
                                    emptyContent={items === 0 ? startGuide : null}
                                    columnsGuide={items > 0 ? startGuide : null}
                                />
                            </div>
                        </div>
                        {panel?.kind === "cell" && selectedRow && (selectedColumn || selectedPaper) ? (
                            <CellInspector
                                row={selectedRow}
                                paperColumnId={columns.paper?.id}
                                column={selectedColumn}
                                fill={selectedColumn ? cellFill(fills.get(selectedRow.id), selectedColumn.id) : undefined}
                                questions={columns.questions}
                                table={table}
                                rowMenuItems={rowMenu(selectedRow)}
                                isNew={isNewRow(table, selectedRow)}
                                onColumn={(columnId) => setPanel({ kind: "cell", address: { rowId: selectedRow.id, columnId } })}
                                onPrevious={rowIndex > 0 ? () => stepRow(-1) : undefined}
                                onNext={rowIndex >= 0 && rowIndex < state.rows.length - 1 ? () => stepRow(1) : undefined}
                                onClose={() => setPanel(null)}
                                renderText={renderText}
                                documents={documents}
                                cellActions={editingInInspector ? () => ({ editor: cellEditor }) : cellActions}
                                documentAction={documentAction}
                            />
                        ) : panel?.kind === "history" && renderVersionHistory ? (
                            <aside className="rt-inspector rt-history" aria-label="Version history">
                                <div className="rt-inspector-head">
                                    <div className="rt-inspector-nav">
                                        <span className="rt-inspector-paper rt-panel-title">Version history</span>
                                        <button
                                            type="button"
                                            className="rt-icon-button"
                                            aria-label="Close version history"
                                            onClick={() => setPanel(null)}
                                        >
                                            <Icon icon={CancelIcon} size={14} />
                                        </button>
                                    </div>
                                </div>
                                <div className="rt-inspector-body">{renderVersionHistory()}</div>
                            </aside>
                        ) : null}
                    </div>
                </section>
            </HoverLayerProvider>
            {selectionCopy.menu}
        </div>
    );

    // The search's terms are marked wherever the grid, its expansions and the
    // inspector show a value, as find in chat marks its hits.
    return <FindQueryProvider query={state.searchTerms}>{surface}</FindQueryProvider>;
}

/** Whether a key event's target edits text (an input, a textarea, an editable element). */
function isEditableTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el || el.nodeType !== 1) return false;
    return el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
}

/** The text selected within `scope`, or "" when nothing is. */
function selectedTextWithin(scope: HTMLElement | null): string {
    return selectionWithin(scope) ? (scope!.ownerDocument.defaultView?.getSelection()?.toString() ?? "") : "";
}

/**
 * Copies the text selected in the table (its cells, their expansions and the
 * inspector) through the host: Cmd / Ctrl+C, or Copy in the menu a right-click
 * on a selection opens. A chrome document does not copy a page selection on
 * its own. Without `onCopy` the surface leaves copying to its document.
 */
function useSelectionCopy(
    scopeRef: React.RefObject<HTMLElement>,
    onCopy: ((text: string) => void) | undefined,
): { onContextMenu?: (event: React.MouseEvent) => void; menu: React.ReactNode } {
    const [menu, setMenu] = useState<{ position: MenuPosition; text: string } | null>(null);
    const copyRef = useRef(onCopy);
    copyRef.current = onCopy;
    const copies = !!onCopy;
    useEffect(() => {
        const scope = scopeRef.current;
        if (!copies || !scope) return;
        const doc = scope.ownerDocument;
        const onKey = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
            if (event.key.toLowerCase() !== "c" || event.isComposing || isEditableTarget(event.target)) return;
            const text = selectedTextWithin(scope);
            if (text.trim()) copyRef.current?.(text);
        };
        doc.addEventListener("keydown", onKey);
        return () => doc.removeEventListener("keydown", onKey);
    }, [scopeRef, copies]);
    if (!onCopy) return { menu: null };
    return {
        onContextMenu: (event) => {
            if (isEditableTarget(event.target)) return;
            const text = selectedTextWithin(scopeRef.current);
            if (!text.trim()) return;
            event.preventDefault();
            setMenu({ position: { x: event.clientX, y: event.clientY }, text });
        },
        menu: menu ? (
            <ContextMenu
                menuItems={[{ label: "Copy", icon: CopyIcon, onClick: () => onCopy(menu.text) }]}
                isOpen
                onClose={() => setMenu(null)}
                position={menu.position}
                useFixedPosition
                className="rt-copy-menu"
            />
        ) : null,
    };
}

/** The sources' names, for the chip's tooltip. */
function sourceNames(table: TableSpec): string | undefined {
    const names = (table.sources ?? []).map((source) =>
        source.type === "items"
            ? `Added items · ${source.ids?.length ?? 0}`
            : (source.scope?.name ?? source.scope?.tag ?? source.type),
    );
    return names.length ? names.join("\n") : undefined;
}

/**
 * Scrolls a column sideways into the grid's viewport, clear of the pinned
 * rail and Paper column, leaving the vertical position as it is. A column
 * wider than the room shows its start.
 */
function scrollColumnIntoView(scroller: HTMLElement | null, columnId: string, pinned: boolean): void {
    const header = scroller?.querySelector<HTMLElement>(`th[data-column-id="${columnId.replace(/["\\]/g, "\\$&")}"]`);
    if (!scroller || !header) return;
    const view = scroller.getBoundingClientRect();
    const column = header.getBoundingClientRect();
    const paper = pinned ? scroller.querySelector<HTMLElement>(".rt-th-paper") : null;
    const start = paper ? paper.getBoundingClientRect().right : view.left;
    const end = view.left + scroller.clientWidth;
    if (column.left < start) scroller.scrollLeft -= start - column.left;
    else if (column.right > end) scroller.scrollLeft += Math.min(column.right - end, column.left - start);
}

/**
 * Scrolls a row into the grid's viewport. A windowed grid may not have the
 * row in the DOM yet: the scroll first goes to its estimated position, and a
 * frame later to the row itself.
 */
function scrollRowIntoView(
    scroller: HTMLElement | null,
    rowId: string,
    index?: number,
    block: ScrollLogicalPosition = "nearest",
): void {
    if (!scroller) return;
    const find = () =>
        scroller.querySelector<HTMLElement>(`tr[data-row-id="${rowId.replace(/["\\]/g, "\\$&")}"]`);
    const row = find();
    if (row) {
        row.scrollIntoView?.({ block });
        return;
    }
    if (index != null) {
        const sample = scroller.querySelector<HTMLElement>("tr.rt-row");
        scroller.scrollTop = index * (sample?.offsetHeight ?? 80);
    }
    scroller.ownerDocument.defaultView?.requestAnimationFrame(() => find()?.scrollIntoView?.({ block }));
}
