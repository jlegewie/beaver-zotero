// The shared layout renderers. Like the other barrels, this is the root the
// closure check starts from; consumers import a component by its own subpath
// (`@beaver/agent-ui/layouts/research/ResearchTable`).
//
// The research table (`research/`) renders every stored table. It draws its
// own grid and reuses the view state, row windowing, filter and sort menus and
// the row verbs from the modules beside it.

export { useTableState } from "./useTableState";
export type { TableState, UseTableStateOptions } from "./useTableState";

export { renderPlainText } from "./tableView";
export type { TableDensity, TextRenderer } from "./tableView";

export { RowImportAction } from "./rowActions";
export { rowActionHandler } from "./rowActionHandlers";

export { ResearchTable } from "./research/ResearchTable";
export type {
    ResearchCellEditing,
    ResearchColumnType,
    ResearchTableEditing,
    ResearchTableFill,
    ResearchTableFocus,
    ResearchTableHandle,
    ResearchTableReveal,
    ResearchTableProps,
    ResearchTableViewState,
    TableUpdatesNotice,
} from "./research/ResearchTable";
export type { ColumnWidths } from "./research/useColumnResize";
export { CellInspector } from "./research/CellInspector";
export { VersionHistory } from "./research/VersionHistory";
export type { TableVersionListEntry, VersionHistoryProps } from "./research/VersionHistory";
export { CellEditor, editsAsList } from "./research/CellEditor";
export type { CellEditInput } from "./research/CellEditor";
export type { CellActionControls, CellInspectorProps } from "./research/CellInspector";
export {
    cellFill,
    cellState,
    cellTags,
    columnBadges,
    documentNoun,
    evidenceTagLabel,
    inspectorContent,
    isNewRow,
    newBadgeText,
    researchColumns,
    rowDocumentLine,
    rowFills,
    staleBadgeText,
    tagDefinition,
} from "./research/cellModel";
export type {
    CellFill,
    CellState,
    CellTag,
    ColumnBadges,
    InspectorAnswer,
    InspectorContent,
    ResearchColumns,
    RowFill,
    TableDocumentInfo,
    TableDocuments,
} from "./research/cellModel";
