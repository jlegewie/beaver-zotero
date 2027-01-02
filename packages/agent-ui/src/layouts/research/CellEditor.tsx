import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { isManualColumn, type Cell, type CellValue, type Column } from "@beaver/agent-core/layouts/table";
import { CELL_CHANGED, editableCellKey } from "@beaver/agent-core/layouts/tableEdit";
import { Icon, TickIcon } from "../../icons";
import Button from "../../primitives/Button";
import { isImeKeyEvent } from "../../primitives/ime";

/** What the user wrote into a cell: an answer, Not reported, or a cleared cell. */
export type CellEditInput =
    | { op: "answer"; value: CellValue; note?: string }
    | { op: "not_reported"; note?: string }
    | { op: "clear" };

/** The longest note the editor takes; the stored cell caps it in bytes. */
const NOTE_MAX = 300;

/** Whether a column's cells are edited as a list of choices rather than as text. */
export function editsAsList(column: Column): boolean {
    return column.type === "select" || column.type === "boolean";
}

/**
 * The editor that opens on a cell (section 5's user cells). A text cell
 * gets the answer, an optional note ("Why you changed it"), the promise
 * that fills won't change it, Cancel and Save; a Choice or Yes / no cell gets
 * its options, "Not reported" and "Clear cell", each saving at once.
 *
 * `onSave` resolves to an error message when the write is refused, and the
 * editor stays open with it. `inline` draws it in the flow of the cell
 * inspector rather than as a card floating over the grid.
 */
export function CellEditor(props: EditorProps): React.ReactElement {
    return editsAsList(props.column) ? <ChoiceEditor {...props} /> : <TextEditor {...props} />;
}

interface EditorProps {
    paper: string;
    onCopy?(text: string): void;
    column: Column;
    cell: Cell | undefined;
    onSave(input: CellEditInput): Promise<string | null>;
    onCancel(restoreFocus?: boolean): void;
    inline: boolean;
    disabledReason?: string;
    /** Called before navigating away. Returns true when this editor needs to stay open. */
    retainFocus: React.Ref<(sameCell?: boolean) => boolean>;
}

/** Calls `onPress` on a press outside the element. */
function useOutsidePress(ref: React.RefObject<HTMLElement>, onPress: () => void): void {
    const callback = useRef(onPress);
    callback.current = onPress;
    useEffect(() => {
        const root = ref.current;
        if (!root) return;
        const doc = root.ownerDocument;
        const handler = (event: Event) => {
            const target = event.target as Node | null;
            if (target && !root.contains(target)) callback.current();
        };
        doc.addEventListener("mousedown", handler, true);
        return () => doc.removeEventListener("mousedown", handler, true);
    }, [ref]);
}

/** The editor owns its draft and save, regardless of how another cell was activated. */
function useEditor({ retainFocus, onCancel, onSave, disabledReason }: EditorProps, draft?: React.RefObject<HTMLElement>) {
    const rootRef = useRef<HTMLDivElement>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const protectedEdit = !!draft || saving;

    useOutsidePress(rootRef, () => {
        if (!protectedEdit) onCancel(false);
    });
    useEffect(() => {
        if (disabledReason && !protectedEdit) onCancel(false);
    }, [disabledReason, protectedEdit, onCancel]);
    const [blocked, setBlocked] = useState(false);
    const [removed, setRemoved] = useState(false);
    const retain = (sameCell = false) => {
        setBlocked(protectedEdit && !sameCell);
        if (!protectedEdit && !sameCell) return false;
        const root = rootRef.current;
        if (root) {
            root.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            (draft?.current ?? root.querySelector("textarea") ?? root).focus({ preventScroll: true });
        }
        return true;
    };
    useImperativeHandle(retainFocus, () => retain);
    useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root || !protectedEdit) return;
        const keep = () => retain();
        const gone = () => setRemoved(true);
        root.addEventListener("beaver-keep-edit", keep);
        root.addEventListener("beaver-table-removed", gone);
        return () => {
            root.removeEventListener("beaver-keep-edit", keep);
            root.removeEventListener("beaver-table-removed", gone);
        };
    });

    const save = async (input: CellEditInput) => {
        if (saving || disabledReason || removed) return;
        setBlocked(false);
        setSaving(true);
        setError(null);
        try {
            setError(await onSave(input));
        } catch {
            setError("Couldn’t save this cell. Try again.");
        } finally {
            setSaving(false);
        }
    };
    const cancel = () => {
        if (!saving) onCancel();
    };
    const hint = saving ? "Saving…" : blocked && draft ? "Save or cancel this edit to continue." : null;
    const problem = saving ? null : removed ? "This table was removed. Copy your draft before cancelling." : disabledReason ?? error;
    const feedback = problem ? <p className="rt-cell-editor-error" role="alert">{problem}</p>
        : hint ? <p className="rt-cell-editor-hint" role="status">{hint}</p> : null;
    return { rootRef, saving, protectedEdit, feedback, problem, removed, save, cancel };
}

function initialText(cell: Cell | undefined): string {
    const value = cell?.outcome === "answered" ? cell.value : undefined;
    return value?.kind === "text" ? value.text : "";
}

function TextEditor(props: EditorProps): React.ReactElement {
    const { column, cell, inline } = props;
    const answerRef = useRef<HTMLTextAreaElement>(null);
    const noteRef = useRef<HTMLInputElement>(null);
    const manual = isManualColumn(column);
    // Freeze both fields together on the first keystroke. Never combine a
    // draft note with a new answer from a different writer.
    const [edit, setEdit] = useState<{ base: Cell | undefined; answer: string; note: string }>();
    const base = edit ? edit.base : cell;
    const initial = initialText(base);
    const initialNote = base?.provenance === "user" ? (base.reasoning ?? "") : "";
    const answer = edit?.answer ?? initial;
    const note = edit?.note ?? initialNote;
    const latestKey = editableCellKey(cell);
    const conflict = !!edit && editableCellKey(base) !== latestKey;
    const change = (answer: string, note: string) =>
        setEdit(!conflict && answer === initial && note === initialNote ? undefined : { base, answer, note });
    const draft = answer !== initial ? answerRef : note !== initialNote ? noteRef : conflict ? answerRef : undefined;
    const { rootRef, saving, protectedEdit, feedback, problem, removed, save, cancel } = useEditor(props, draft);
    const canReplace = conflict && !saving && !props.disabledReason && !removed;
    // A new entry must invalidate a press that began on the previous one.
    const saveKey = `${canReplace ? "replace" : "save"}:${latestKey}`;
    const focusedSave = useRef<HTMLButtonElement | null>(null);
    useLayoutEffect(() => {
        const previous = focusedSave.current;
        if (previous && !previous.isConnected) {
            focusedSave.current = null;
            answerRef.current?.focus({ preventScroll: true });
        }
    }, [saveKey]);
    const latest = cell?.outcome === "not_reported" ? "Not reported" :
        cell?.outcome === "failed" ? cell.error : initialText(cell) || "Empty";
    const latestNote = cell?.provenance === "user" ? cell.reasoning : undefined;

    useLayoutEffect(() => {
        const field = answerRef.current;
        if (!field) return;
        field.focus({ preventScroll: !inline });
        field.setSelectionRange(field.value.length, field.value.length);
    }, [inline]);

    const saveDisabled = saving || removed || !!props.disabledReason;
    const [copied, setCopied] = useState<string>();
    const draftText = [answer, note].filter(Boolean).join("\n\n");
    const trimmed = answer.trim();
    const noteText = note.trim() || undefined;
    const submit = () => {
        if (!trimmed) return;
        void save({
            op: "answer",
            value: { kind: "text", text: trimmed },
            note: noteText,
        });
    };
    const onKeyDown = (event: React.KeyboardEvent) => {
        if (isImeKeyEvent(event.nativeEvent)) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            if (!conflict) submit();
        }
    };

    return (
        <div
            ref={rootRef}
            className={`rt-cell-editor${inline ? " rt-cell-editor-inline" : ""}`}
            role={inline ? "group" : "dialog"}
            tabIndex={-1}
            data-protected-edit={protectedEdit || undefined}
            aria-busy={saving}
            aria-label={`Edit ${column.header}`}
            onKeyDown={onKeyDown}
            onClick={(event) => event.stopPropagation()}
        >
            {!inline && <span className="rt-editor-paper" title={props.paper}>{props.paper}</span>}
            <label className="rt-cell-editor-field">
                {/* In the inspector, the section's own heading names the field. */}
                {inline ? null : <span className="rt-cell-editor-label">{column.header}</span>}
                <textarea
                    ref={answerRef}
                    className="rt-cell-editor-input rt-cell-editor-answer"
                    aria-label={inline ? (manual ? column.header : "Answer") : undefined}
                    rows={4}
                    value={answer}
                    readOnly={saving}
                    onChange={(event) => change(event.target.value, note)}
                />
            </label>
            {(!manual || initialNote || note !== initialNote) && (
                <label className="rt-cell-editor-field">
                    <span className="rt-cell-editor-label">Note</span>
                    <input
                        ref={noteRef}
                        type="text"
                        className="rt-cell-editor-input"
                        value={note}
                        maxLength={NOTE_MAX}
                        placeholder="Why you changed it (optional)"
                        readOnly={saving}
                        onChange={(event) => change(answer, event.target.value)}
                    />
                </label>
            )}
            {!manual && <p className="rt-cell-editor-hint">Fills won’t change your answer.</p>}
            {canReplace && problem === CELL_CHANGED ? null : feedback}
            {canReplace ? (
                <div className="rt-cell-editor-hint" role="status">
                    This cell changed elsewhere. Save mine replaces the latest entry.
                    <div className="rt-editor-latest">{latest}{latestNote && `\nNote: ${latestNote}`}</div>
                </div>
            ) : null}
            <div className="rt-cell-editor-actions">
                {draft && (problem || canReplace) && props.onCopy ? (
                    <Button key="copy" variant="ghost-secondary" onClick={() => {
                        props.onCopy?.(draftText);
                        setCopied(draftText);
                    }}>
                        {copied === draftText ? "Copied" : "Copy draft"}
                    </Button>
                ) : canReplace ? null : manual ? (
                    cell && <Button key={`clear:${latestKey}`} variant="ghost-secondary" disabled={saveDisabled} onClick={() => void save({ op: "clear" })}>
                        Clear entry
                    </Button>
                ) : (
                    <Button
                        key={`not-reported:${latestKey}`}
                        variant="ghost-secondary"
                        disabled={saveDisabled}
                        title="The item does not say"
                        onClick={() => void save({ op: "not_reported", note: noteText })}
                    >
                        Not reported
                    </Button>
                )}
                <span className="rt-spacer" />
                <Button variant="outline" disabled={saving} onClick={cancel}>
                    Cancel
                </Button>
                <Button
                    key={saveKey}
                    variant="solid"
                    disabled={saveDisabled || !trimmed}
                    loading={saving}
                    title={canReplace ? undefined : "⌘/Ctrl+Enter"}
                    onFocus={(event) => { focusedSave.current = event.currentTarget; }}
                    onBlur={() => { focusedSave.current = null; }}
                    onClick={submit}
                >
                    {canReplace ? "Save mine" : "Save"}
                </Button>
            </div>
        </div>
    );
}

interface Choice {
    key: string;
    label: React.ReactNode;
    current: boolean;
    input: CellEditInput;
    muted?: boolean;
}

function choices(column: Column, cell: Cell | undefined): Choice[][] {
    const value = cell?.outcome === "answered" ? cell.value : undefined;
    const answers: Choice[] =
        column.type === "boolean"
            ? [true, false].map((flag) => ({
                  key: String(flag),
                  label: flag ? "Yes" : "No",
                  current: value?.kind === "boolean" && value.value === flag,
                  input: { op: "answer", value: { kind: "boolean", value: flag } },
              }))
            : (column.options ?? []).map((option) => ({
                  key: `option:${option.label}`,
                  label: <span className={`bt-pill bt-pill-${option.color ?? "gray"}`}>{option.label}</span>,
                  current: value?.kind === "select" && value.label === option.label,
                  input: { op: "answer", value: { kind: "select", label: option.label } },
              }));
    const actions: Choice[] = [];
    if (!isManualColumn(column))
        actions.push({
            key: "not_reported",
            label: "Not reported",
            current: cell?.outcome === "not_reported",
            input: { op: "not_reported" },
            muted: true,
        });
    if (cell || !isManualColumn(column))
        actions.push({
            key: "clear",
            label: isManualColumn(column) ? "Clear entry" : "Clear cell",
            current: cell?.outcome === "cleared",
            input: { op: "clear" },
            muted: true,
        });
    return [answers, actions];
}

function ChoiceEditor(props: EditorProps): React.ReactElement {
    const { column, cell, inline } = props;
    const { rootRef, saving, protectedEdit, feedback, save, cancel } = useEditor(props);
    const groups = choices(column, cell);
    const latestKey = editableCellKey(cell);
    const flat = groups.flat();
    // A removed action must not hand its keyboard selection to another answer.
    const [activeKey, setActiveKey] = useState(() => (flat.find((choice) => choice.current) ?? flat[0])?.key);
    const active = flat.findIndex((choice) => choice.key === activeKey);
    useLayoutEffect(() => {
        rootRef.current?.focus({ preventScroll: !inline });
    }, [rootRef, inline]);

    const pick = (choice: Choice) => {
        // Reconfirming a stale choice clears the flag. Picking Beaver's
        // own answer makes it the user's, so fills keep it.
        if (choice.current && cell?.provenance === "user" && !cell.stale) cancel();
        else void save(choice.input);
    };
    const onKeyDown = (event: React.KeyboardEvent) => {
        if (isImeKeyEvent(event.nativeEvent)) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const start = active < 0 && step < 0 ? 0 : active;
            setActiveKey(flat[(start + step + flat.length) % flat.length]?.key);
        } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            const choice = flat[active];
            if (choice) pick(choice);
        }
    };

    let index = -1;
    return (
        <div
            ref={rootRef}
            className={`rt-cell-editor rt-cell-choices${inline ? " rt-cell-editor-inline" : ""}`}
            role="listbox"
            tabIndex={-1}
            aria-label={`${isManualColumn(column) ? "Entry" : "Answer"} for ${column.header}`}
            aria-disabled={!!props.disabledReason}
            aria-activedescendant={flat[active] ? `rt-choice-${active}` : undefined}
            data-protected-edit={protectedEdit || undefined}
            aria-busy={saving}
            onKeyDown={onKeyDown}
            onClick={(event) => event.stopPropagation()}
        >
            {!inline && <span className="rt-editor-paper" title={props.paper}>{column.header} · {props.paper}</span>}
            {groups.map((group, groupIndex) => (
                <React.Fragment key={groupIndex}>
                    {groupIndex > 0 && group.length ? <div className="rt-cell-choices-divider" role="separator" /> : null}
                    {group.map((choice) => {
                        index += 1;
                        const at = index;
                        return (
                            <div
                                key={`${latestKey}:${choice.key}`}
                                id={`rt-choice-${at}`}
                                role="option"
                                aria-selected={choice.current}
                                className={`rt-cell-choice${at === active ? " rt-active" : ""}${choice.muted ? " rt-cell-choice-muted" : ""}`}
                                onMouseMove={() => setActiveKey(choice.key)}
                                onClick={() => pick(choice)}
                            >
                                <span className="rt-cell-choice-label">{choice.label}</span>
                                {choice.current ? <Icon icon={TickIcon} size={11} className="rt-cell-choice-tick" /> : null}
                            </div>
                        );
                    })}
                </React.Fragment>
            ))}
            {feedback}
        </div>
    );
}
