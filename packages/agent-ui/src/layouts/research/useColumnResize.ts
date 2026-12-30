import type React from "react";
import { useEffect, useRef, useState } from "react";

/** The widths the user gave columns, in CSS px by column id; a column without one sizes itself. */
export type ColumnWidths = Readonly<Record<string, number>>;

/** How far the mouse moves before a press resizes, so a double click's jitter does not. */
const DRAG_THRESHOLD_PX = 3;
/** The narrowest a column can be dragged: room for a Yes / No. */
const MIN_WIDTH_PX = 76;
/** The narrowest Paper column: its icon and a few words of the title. */
const MIN_PAPER_WIDTH_PX = 160;

/**
 * Resizing columns by dragging the line between two headers. The column
 * follows the mouse; the release keeps its width, Escape puts it back, and a
 * double click lets the column size itself again.
 *
 * A column that takes leftover width (`data-column-flex` on its header) would
 * give or take what the resized one does. Those before the resized column are
 * fixed at their present width, so its left edge stays and the line stays
 * under the mouse; those after it go on filling the grid.
 *
 * The header row takes both handlers. A handle in it (`data-column-resize`)
 * is at the `end` of the header it resizes, or at the `start` of the next one.
 */
export function useColumnResize({
    widths,
    onChange,
}: {
    widths: ColumnWidths;
    onChange(widths: ColumnWidths): void;
}): {
    /** The column being resized. */
    resizing: string | null;
    /** The widths to draw: those of the drag in progress, else `widths`. */
    widths: ColumnWidths;
    /**
     * The least width of the grid during a drag, in px: what keeps the view
     * where it is scrolled. A narrower table would scroll back under the mouse.
     */
    gridMinWidth: number | undefined;
    /** Starts a resize when the press is on a handle; says whether it was. */
    onHeadMouseDown(event: React.MouseEvent<HTMLElement>): boolean;
    onHeadDoubleClick(event: React.MouseEvent<HTMLElement>): void;
} {
    const [drag, setDrag] = useState<{ columnId: string; widths: ColumnWidths; gridMinWidth: number } | null>(null);
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    // Ends the drag in progress (on unmount).
    const stopRef = useRef<(() => void) | null>(null);
    useEffect(() => () => stopRef.current?.(), []);

    const onHeadMouseDown = (event: React.MouseEvent<HTMLElement>): boolean => {
        const header = resizedHeader(event);
        const columnId = header?.dataset.columnId;
        if (!header || !columnId) return false;
        if (event.button !== 0 || stopRef.current) return true;
        // No text selection starts from the handle.
        event.preventDefault();
        const doc = header.ownerDocument;
        const startX = event.clientX;
        const startWidth = header.getBoundingClientRect().width;
        // A column already narrower (the year) is not widened to it.
        const minWidth = Math.min(startWidth, header.classList.contains("rt-th-paper") ? MIN_PAPER_WIDTH_PX : MIN_WIDTH_PX);
        const fixed: Record<string, number> = { ...widths };
        for (let before = header.previousElementSibling as HTMLElement | null; before; before = before.previousElementSibling as HTMLElement | null)
            if (before.hasAttribute("data-column-flex")) fixed[before.dataset.columnId!] = Math.round(before.getBoundingClientRect().width);
        const scroller = header.closest(".bt-scroll");
        const gridMinWidth = scroller ? scroller.scrollLeft + scroller.clientWidth : 0;
        let next: ColumnWidths | null = null;

        const onMouseMove = (move: MouseEvent) => {
            // The button was let go where this document could not see it.
            if (!(move.buttons & 1)) return onMouseUp();
            move.preventDefault();
            if (!next && Math.abs(move.clientX - startX) < DRAG_THRESHOLD_PX) return;
            const width = Math.round(Math.max(minWidth, startWidth + move.clientX - startX));
            if (width === next?.[columnId]) return;
            next = { ...fixed, [columnId]: width };
            setDrag({ columnId, widths: next, gridMinWidth });
        };
        const stop = () => {
            doc.removeEventListener("mousemove", onMouseMove, true);
            doc.removeEventListener("mouseup", onMouseUp, true);
            doc.removeEventListener("keydown", onKeyDown, true);
            stopRef.current = null;
            setDrag(null);
        };
        const onMouseUp = () => {
            stop();
            if (next) onChangeRef.current(next);
        };
        const onKeyDown = (key: KeyboardEvent) => {
            if (key.key !== "Escape") return;
            key.preventDefault();
            key.stopPropagation();
            stop();
        };
        doc.addEventListener("mousemove", onMouseMove, true);
        doc.addEventListener("mouseup", onMouseUp, true);
        doc.addEventListener("keydown", onKeyDown, true);
        stopRef.current = stop;
        return true;
    };

    const onHeadDoubleClick = (event: React.MouseEvent<HTMLElement>) => {
        const columnId = resizedHeader(event)?.dataset.columnId;
        if (!columnId || typeof widths[columnId] !== "number") return;
        const { [columnId]: _reset, ...rest } = widths;
        onChange(rest);
    };

    return {
        resizing: drag?.columnId ?? null,
        widths: drag?.widths ?? widths,
        gridMinWidth: drag?.gridMinWidth,
        onHeadMouseDown,
        onHeadDoubleClick,
    };
}

/** The header of the column whose handle the event is on. */
function resizedHeader(event: React.MouseEvent<HTMLElement>): HTMLElement | null {
    const handle = (event.target as Element | null)?.closest?.<HTMLElement>("[data-column-resize]");
    const header = handle?.closest<HTMLElement>("th") ?? null;
    return handle?.dataset.columnResize === "start" ? (header?.previousElementSibling as HTMLElement | null) : header;
}
