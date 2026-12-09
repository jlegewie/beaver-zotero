import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { Action, ActionCategory, ActionTargetType, AppliesTo, KNOWN_ACTION_CATEGORIES, KnownActionCategory, appliesToFromTargets, appliesToLabel, categoryLabel, targetsFromAppliesTo } from "@beaver/agent-core/types/actions";
import { actionsAtom } from "../../atoms/actions";
import { getActionCommand, toSlashToken } from "@beaver/agent-ui/composer/slashCommands";
import { hasUserInputVariables } from "../../utils/userInputVariables";
import { exportActionToFile } from "../../utils/actionShareFile";
import { addPopupMessageAtom } from "../../utils/popupMessageUtils";
import Button from "@beaver/agent-ui/primitives/Button";
import Tooltip from "@beaver/agent-ui/primitives/Tooltip";
import IconButton from "@beaver/agent-ui/primitives/IconButton";
import { actionIcon, categoryIcon } from "../icons/categoryIcons";
import {
    Icon,
    InformationCircleIcon,
    DeleteIcon,
    UndoIcon,
    ShareIcon,
    CopyIcon,
    LockIcon,
} from "../icons/icons";

const MAX_TITLE_LENGTH = 45;
const MAX_NAME_LENGTH = 45;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_ARGUMENT_HINT_LENGTH = 100;
const MAX_PROMPT_TEXT_LENGTH = 12000;

// Icon choices: the default icon (no category) and one per known category.
// Spread from KNOWN_ACTION_CATEGORIES so this picker can't drift from it.
const CATEGORY_OPTIONS: (KnownActionCategory | undefined)[] = [undefined, ...KNOWN_ACTION_CATEGORIES];

const isKnownCategory = (category: ActionCategory): boolean =>
    (KNOWN_ACTION_CATEGORIES as readonly string[]).includes(category);


/** "Required" marker shown next to mandatory field labels. Muted once the
 *  field has a value, red while it's still empty, so the user can see at a
 *  glance what still blocks saving. */
const RequiredMark: React.FC<{ satisfied: boolean }> = ({ satisfied }) => (
    <span className={`text-sm font-normal ${satisfied ? "font-color-tertiary" : "font-color-red"}`}>
        Required
    </span>
);

/** Field heading with a hover-info circle, matching the two-column edit layout. */
const FieldLabel: React.FC<{ label: string; tooltip: string; className?: string }> = ({ label, tooltip, className = "" }) => (
    <div className={`action-field-label text-base font-color-primary ${className}`}>
        <span>{label}</span>
        <Tooltip content={tooltip} width="220px">
            <Icon icon={InformationCircleIcon} size={13} className="font-color-tertiary mt-1" />
        </Tooltip>
    </div>
);

/** The "Applies to" choices, in display order. Items covers papers and their files. */
const APPLIES_TO_OPTIONS: { key: Exclude<keyof AppliesTo, 'needsFile'>; label: string }[] = [
    { key: 'items', label: 'Items' },
    { key: 'notes', label: 'Notes' },
    { key: 'tables', label: 'Tables' },
    { key: 'collections', label: 'Collections' },
    { key: 'general', label: 'General' },
];

/**
 * "Applies to" editor: toggles for what the action works on, plus two switches
 * for item actions: "needs the file" (only works on an attachment) and "two or
 * more items". Both show only while Items is on, and turning Items off clears
 * them. At least one choice stays on. Stored targets keep their shape until a
 * choice changes.
 */
const AppliesToPicker: React.FC<{
    targets: ActionTargetType[];
    /** The saved targets, so an unchanged items choice keeps its stored shape. */
    savedTargets: ActionTargetType[];
    multipleItems: boolean;
    disabled: boolean;
    onChange: (targets: ActionTargetType[], multipleItems: boolean) => void;
}> = ({ targets, savedTargets, multipleItems, disabled, onChange }) => {
    const choice = appliesToFromTargets(targets);
    const update = (next: AppliesTo, nextMultipleItems = multipleItems) => {
        if (!next.items && !next.notes && !next.tables && !next.collections && !next.general) return;
        onChange(targetsFromAppliesTo(next, savedTargets), next.items && nextMultipleItems);
    };
    return (
        <div className="display-flex flex-col gap-2 min-w-0">
            <div className="display-flex flex-row items-center gap-2 flex-wrap" role="group" aria-label="Applies to">
                {APPLIES_TO_OPTIONS.map(({ key, label }) => (
                    <Button
                        key={key}
                        type="button"
                        variant={choice[key] ? "surface" : "outline"}
                        aria-pressed={choice[key]}
                        disabled={disabled}
                        style={{ padding: '3px 8px' }}
                        onClick={() => update({ ...choice, [key]: !choice[key], ...(key === 'items' && choice.items ? { needsFile: false } : {}) })}
                    >
                        {label}
                    </Button>
                ))}
            </div>
            {choice.items && (
                <>
                    <label className="display-flex flex-row items-center gap-2 text-base font-color-secondary">
                        <input
                            type="checkbox"
                            className="scale-90"
                            style={{ minWidth: 'auto' }}
                            checked={choice.needsFile}
                            disabled={disabled}
                            onChange={() => update({ ...choice, needsFile: !choice.needsFile })}
                        />
                        Only items with a file (PDF, EPUB, …)
                    </label>
                    <label className="display-flex flex-row items-center gap-2 text-base font-color-secondary">
                        <input
                            type="checkbox"
                            className="scale-90"
                            style={{ minWidth: 'auto' }}
                            checked={multipleItems}
                            disabled={disabled}
                            onChange={() => update(choice, !multipleItems)}
                        />
                        Only when two or more items are selected
                    </label>
                </>
            )}
        </div>
    );
};

interface ActionCardProps {
    action: Action;
    onChange: (updatedAction: Action) => void;
    onRemove: () => void;
    onHide?: () => void;
    onResetToDefault?: () => void;
    /** Create an editable copy of this action as a new custom action. */
    onDuplicate?: () => void;
    isBuiltin: boolean;
    isOverridden: boolean;
    /** Externally requested edit mode (e.g. an action pill in the chat input
     *  was clicked): the card scrolls into view, enters edit mode, and calls
     *  `onForceEditHandled` to acknowledge the one-shot request. */
    forceEdit?: boolean;
    onForceEditHandled?: () => void;
}

const ActionCard: React.FC<ActionCardProps> = ({
    action,
    onChange,
    onRemove,
    onHide,
    onResetToDefault,
    onDuplicate,
    isBuiltin,
    isOverridden,
    forceEdit = false,
    onForceEditHandled,
}) => {
    const surfaceWindow = useSurfaceWindow();
    const [isEditing, setIsEditing] = useState(() => !action.title && !action.text);
    const [editTitle, setEditTitle] = useState(action.title);
    const [editText, setEditText] = useState(action.text);
    const [editDescription, setEditDescription] = useState(action.description ?? "");
    // Raw slash-command name draft. Empty string = automatic mode: the name is
    // derived from the title and not persisted (unless it needs a numeric
    // suffix to stay unique). Any typed value switches to manual mode;
    // clearing the field switches back to automatic.
    const [editName, setEditName] = useState(action.name ?? "");
    const [editArgumentHint, setEditArgumentHint] = useState(action.argumentHint ?? "");
    const [editTargets, setEditTargets] = useState<ActionTargetType[]>(action.targets);
    const [editMultipleItems, setEditMultipleItems] = useState(!!action.multipleItems);
    const [editCategory, setEditCategory] = useState<ActionCategory | undefined>(action.category);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const titleInputRef = useRef<HTMLInputElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const previousActionRef = useRef(action);

    const addPopupMessage = useSetAtom(addPopupMessageAtom);

    // A locked action is code-defined and read-only: the editor opens but no
    // field can change, Save becomes Close, and delete/reset are hidden.
    // Export and Duplicate stay available (Duplicate yields an editable copy).
    const isLocked = action.locked === true;

    // Effective /commands of all OTHER actions, for uniqueness checks.
    const allActions = useAtomValue(actionsAtom);
    const takenCommands = useMemo(() => new Set(
        allActions.filter(a => a.id !== action.id).map(a => getActionCommand(a))
    ), [allActions, action.id]);

    const resolveUniqueCommand = useCallback((base: string): string => {
        if (!takenCommands.has(base)) return base;
        let suffix = 2;
        while (takenCommands.has(`${base}-${suffix}`)) suffix++;
        return `${base}-${suffix}`;
    }, [takenCommands]);

    /** Final `name` to persist: a manual name is normalized, an automatic one
     *  is derived from the title; both get a numeric suffix if another action
     *  already uses the command. Collision-free automatic names are not stored
     *  as an explicit command, so future title edits keep updating the command.
     *  When clearing an action that HAD an explicit name (e.g. a built-in's
     *  default), automatic mode is persisted as `""` rather than `undefined`:
     *  an undefined field would be dropped from the JSON-serialized built-in
     *  override, resurrecting the base name on the next merge. */
    const resolveNameForSave = useCallback((title: string, rawName: string): string | undefined => {
        const derived = toSlashToken(title);
        const manual = rawName.trim() ? toSlashToken(rawName) : "";
        const unique = resolveUniqueCommand(manual || derived);
        if (!manual && unique === derived) {
            return action.name !== undefined ? "" : undefined;
        }
        return unique;
    }, [resolveUniqueCommand, action.name]);

    // Ref to hold latest draft values so the click-outside listener doesn't re-register on every keystroke
    const draftRef = useRef({ editTitle, editText, editDescription, editName, editArgumentHint, editTargets, editMultipleItems, editCategory });
    useEffect(() => {
        draftRef.current = { editTitle, editText, editDescription, editName, editArgumentHint, editTargets, editMultipleItems, editCategory };
    }, [editTitle, editText, editDescription, editName, editArgumentHint, editTargets, editMultipleItems, editCategory]);

    // Sync local draft state when action changes
    useEffect(() => {
        const actionSwitched = previousActionRef.current !== action;
        if (actionSwitched || !isEditing) {
            setEditTitle(action.title);
            setEditText(action.text);
            setEditDescription(action.description ?? "");
            setEditName(action.name ?? "");
            setEditArgumentHint(action.argumentHint ?? "");
            setEditTargets(action.targets);
            setEditMultipleItems(!!action.multipleItems);
            setEditCategory(action.category);
        }
        previousActionRef.current = action;
    }, [action, action.title, action.text, action.description, action.name, action.argumentHint, action.targets, action.multipleItems, action.category, isEditing]);

    // Close edit mode on click outside — auto-saves, or removes if the action is empty
    useEffect(() => {
        if (!isEditing) return;
        const doc = cardRef.current?.ownerDocument;
        if (!doc) return;

        const handleClickOutside = (e: MouseEvent) => {
            if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
                // Locked actions are read-only — leave edit mode without saving.
                if (isLocked) {
                    setIsEditing(false);
                    return;
                }
                const { editTitle: title, editText: text, editDescription: description, editName: name, editArgumentHint: argumentHint, editTargets: targets, editMultipleItems: multipleItems, editCategory: category } = draftRef.current;
                const isValid = title.trim().length > 0 && text.trim().length > 0;
                const wasNeverSaved = !action.title && !action.text;
                if (isValid) {
                    // Auto-save current draft
                    onChange({
                        ...action,
                        title,
                        text,
                        description: description.trim() || undefined,
                        name: resolveNameForSave(title, name),
                        argumentHint: argumentHint.trim() || undefined,
                        targets,
                        multipleItems: multipleItems || undefined,
                        category,
                    });
                } else if (wasNeverSaved) {
                    // A new action that never reached a saveable state — drop it
                    // rather than persist an incomplete draft.
                    onRemove();
                }
                // Otherwise (existing action with an invalid draft): discard the
                // draft and keep the saved values by simply leaving edit mode.
                setIsEditing(false);
            }
        };

        doc.addEventListener("mousedown", handleClickOutside);
        return () => doc.removeEventListener("mousedown", handleClickOutside);
    }, [isEditing, action, onChange, onRemove, resolveNameForSave]);

    // Focus title input when entering edit mode
    useEffect(() => {
        if (isEditing) {
            requestAnimationFrame(() => {
                if (titleInputRef.current) {
                    titleInputRef.current.focus();
                    titleInputRef.current.selectionStart = titleInputRef.current.value.length;
                    titleInputRef.current.selectionEnd = titleInputRef.current.value.length;
                }
            });
        }
    }, [isEditing]);

    // Auto-resize textarea when content changes
    useEffect(() => {
        if (isEditing && textareaRef.current) {
            textareaRef.current.style.height = "auto";
            textareaRef.current.style.height = `${textareaRef.current.scrollHeight}px`;
        }
    }, [editText, isEditing]);

    const handleEnterEdit = useCallback(() => {
        if (!isEditing) {
            setEditTitle(action.title);
            setEditText(action.text);
            setEditDescription(action.description ?? "");
            setEditName(action.name ?? "");
            setEditArgumentHint(action.argumentHint ?? "");
            setEditTargets(action.targets);
            setEditMultipleItems(!!action.multipleItems);
            setEditCategory(action.category);
            setIsEditing(true);
        }
    }, [isEditing, action]);

    // Externally requested edit mode: reveal the card, open the editor, and
    // acknowledge so the request isn't reapplied on remount.
    useEffect(() => {
        if (!forceEdit) return;
        handleEnterEdit();
        cardRef.current?.scrollIntoView({ block: 'center' });
        onForceEditHandled?.();
    }, [forceEdit, handleEnterEdit, onForceEditHandled]);

    const handleCancel = useCallback(() => {
        if (!action.title && !action.text) {
            onRemove();
        }
        setEditTitle(action.title);
        setEditText(action.text);
        setEditDescription(action.description ?? "");
        setEditName(action.name ?? "");
        setEditArgumentHint(action.argumentHint ?? "");
        setEditTargets(action.targets);
        setEditMultipleItems(!!action.multipleItems);
        setEditCategory(action.category);
        setIsEditing(false);
    }, [action, onRemove]);

    const handleSave = useCallback(() => {
        if (isLocked) return; // read-only; the primary button is "Close"
        if (!editTitle.trim() || !editText.trim()) return;
        onChange({
            ...action,
            title: editTitle,
            text: editText,
            description: editDescription.trim() || undefined,
            name: resolveNameForSave(editTitle, editName),
            argumentHint: editArgumentHint.trim() || undefined,
            targets: editTargets,
            multipleItems: editMultipleItems || undefined,
            category: editCategory,
        });
        setIsEditing(false);
    }, [isLocked, action, editTitle, editText, editDescription, editName, editArgumentHint, editTargets, editMultipleItems, editCategory, onChange, resolveNameForSave]);

    // Export the action to a shareable `.beaveraction` file. Uses the current
    // (possibly unsaved) draft when it is valid, so the file matches what the
    // user sees; otherwise falls back to the persisted action.
    const handleExport = useCallback(() => {
        const draftValid = editTitle.trim().length > 0 && editText.trim().length > 0;
        const snapshot: Action = draftValid
            ? {
                ...action,
                title: editTitle,
                text: editText,
                description: editDescription.trim() || undefined,
                name: resolveNameForSave(editTitle, editName),
                argumentHint: editArgumentHint.trim() || undefined,
                targets: editTargets,
                multipleItems: editMultipleItems || undefined,
                category: editCategory,
            }
            : action;
        exportActionToFile(snapshot, surfaceWindow)
            .then((path) => {
                if (!path) return; // user cancelled
                addPopupMessage({
                    type: 'info',
                    title: 'Action exported',
                    text: `Saved "${snapshot.title}" to a file. Share it and others can import it into Beaver.`,
                    expire: true,
                });
            })
            .catch(() => {
                addPopupMessage({
                    type: 'error',
                    title: 'Export failed',
                    text: 'Could not save the action to a file.',
                    expire: true,
                });
            });
    }, [action, editTitle, editText, editDescription, editName, editArgumentHint, editTargets, editMultipleItems, editCategory, resolveNameForSave, addPopupMessage]);

    // Automatic mode (no manual name typed): preview the title-derived
    // command, including the numeric suffix it would get on save.
    const isAutoName = editName === "";
    const displayedName = isAutoName
        ? (editTitle.trim() ? resolveUniqueCommand(toSlashToken(editTitle)) : "")
        : editName;
    const manualNameConflict = !isAutoName && takenCommands.has(toSlashToken(editName));

    // A saved category this build doesn't know (e.g. from an imported action)
    // gets its own choice, so the picker shows it selected and saving keeps it.
    const iconOptions: (ActionCategory | undefined)[] = action.category && !isKnownCategory(action.category)
        ? [...CATEGORY_OPTIONS, action.category]
        : CATEGORY_OPTIONS;

    // Title and prompt are both required to persist an action.
    const canSave = editTitle.trim().length > 0 && editText.trim().length > 0;

    // --- View mode ---
    if (!isEditing) {
        return (
            <div
                ref={cardRef}
                className="action-card"
                onClick={handleEnterEdit}
            >
                <div className="display-flex flex-col flex-1 min-w-0" style={{ gap: '3px' }}>
                    <div className="display-flex flex-row items-center gap-3">
                        <Icon
                            icon={actionIcon(action)}
                            size={15}
                            className="font-color-secondary flex-shrink-0"
                        />
                        <div className="font-color-primary text-base font-medium">
                            {action.title || <span className="font-color-tertiary">Untitled action</span>}
                        </div>
                        {isLocked && (
                            <Tooltip content="This action is managed by Beaver and can't be edited. Duplicate it to make an editable copy." width="220px">
                                <span className="display-flex font-color-tertiary flex-shrink-0" aria-label="Locked">
                                    <Icon icon={LockIcon} size={12} />
                                </span>
                            </Tooltip>
                        )}
                        <div className="font-color-secondary text-base truncate">
                            /{getActionCommand(action)}
                        </div>
                        <div className="flex-1" />
                        {hasUserInputVariables(action.text) && (
                            <Tooltip content="This prompt contains [[ ]] placeholders, which are sent as written." width="220px">
                                <span className="action-target-badge" data-type="placeholder">
                                    Placeholders
                                </span>
                            </Tooltip>
                        )}
                        <span className="action-target-badge" data-type={action.targets[0]}>
                            {appliesToLabel(action.targets, action.multipleItems)}
                        </span>
                    </div>
                    {action.text && (
                        <div className="font-color-secondary text-base action-card-preview">
                            {/* Collapse newlines/blank lines so the 2-line clamp shows a
                                continuous preview and its ellipsis lands at the end of real
                                text, not alone on a blank second line. */}
                            {action.text.replace(/\s+/g, ' ').trim()}
                        </div>
                    )}
                </div>
            </div>
        );
    }

    // --- Edit mode ---
    return (
        <div ref={cardRef} className="action-card action-card-editing">
            {/* Header bar — distinct background, no leading icon, primary actions on the right */}
            <div className="action-edit-header">
                <div className="display-flex flex-row items-center gap-3 truncate min-w-0">
                    <Icon
                        icon={categoryIcon(editCategory)}
                        size={15}
                        className="font-color-secondary flex-shrink-0"
                    />
                    <span className="font-semibold font-color-primary truncate">{editTitle.trim() || "New action"}</span>
                    {isLocked && (
                        <Tooltip content="This action is managed by Beaver and can't be edited. Duplicate it to make an editable copy." width="220px">
                            <span className="action-target-badge display-flex flex-row items-center gap-1" data-type="placeholder">
                                <Icon icon={LockIcon} size={11} />
                                Locked
                            </span>
                        </Tooltip>
                    )}
                </div>
                <div className="display-flex flex-row items-center gap-2 flex-shrink-0">
                    {isLocked ? (
                        <Button
                            type="button"
                            variant="solid"
                            style={{ padding: '3px 12px' }}
                            onClick={handleCancel}
                        >
                            Close
                        </Button>
                    ) : (
                        <>
                            <Button
                                type="button"
                                variant="outline"
                                style={{ padding: '3px 12px' }}
                                onClick={handleCancel}
                            >
                                Cancel
                            </Button>
                            <Button
                                type="button"
                                variant="solid"
                                style={{ padding: '3px 12px' }}
                                onClick={handleSave}
                                disabled={!canSave}
                                title={!canSave ? "Add a title and a prompt to save" : undefined}
                            >
                                Save
                            </Button>
                        </>
                    )}
                </div>
            </div>

            <div className="action-edit-body">
                {/* Title */}
                <div className="action-field-label text-base font-color-primary font-semibold">
                    <span>Title</span>
                    <RequiredMark satisfied={!!editTitle.trim()} />
                </div>
                <div className="action-field-box">
                    <input
                        ref={titleInputRef}
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value.slice(0, MAX_TITLE_LENGTH))}
                        placeholder="Action title..."
                        aria-label="Action title"
                        maxLength={MAX_TITLE_LENGTH}
                        readOnly={isLocked}
                        className="action-field-control text-base font-medium"
                    />
                </div>

                {/* Description — optional summary surfaced in the /command hover card */}
                <div className="mt-3">
                    <FieldLabel
                        label="Description"
                        tooltip="Short summary shown when you hover the /command in the chat. Optional."
                    />
                    <div className="action-field-box">
                        <input
                            type="text"
                            value={editDescription}
                            onChange={(e) => setEditDescription(e.target.value.slice(0, MAX_DESCRIPTION_LENGTH))}
                            placeholder="e.g. Summarize the key findings of the selected paper"
                            aria-label="Action description"
                            maxLength={MAX_DESCRIPTION_LENGTH}
                            readOnly={isLocked}
                            className="action-field-control text-base"
                        />
                    </div>
                </div>

                {/* Slash command + Argument hint — two fields side by side */}
                <div className="display-flex flex-row gap-4 mt-3">
                    <div className="display-flex flex-col flex-1 min-w-0">
                        <FieldLabel
                            label="Slash command"
                            tooltip="Typing /command in the chat input inserts this action. Derived from the title unless you set it yourself; spaces are not allowed."
                        />
                        <div className="action-field-box display-flex flex-row items-center">
                            <span className="font-color-tertiary text-base">/</span>
                            <input
                                type="text"
                                value={displayedName}
                                onChange={(e) => setEditName(e.target.value.toLowerCase().replace(/\s+/g, "-").slice(0, MAX_NAME_LENGTH))}
                                placeholder="action-name"
                                aria-label="Slash command name"
                                maxLength={MAX_NAME_LENGTH}
                                readOnly={isLocked}
                                className="action-field-control text-base"
                            />
                        </div>
                        <div className={`action-field-help text-sm ${manualNameConflict ? "font-color-red" : "font-color-tertiary"}`}>
                            {manualNameConflict
                                ? "Already used. A number will be added."
                                : isAutoName
                                    ? "Derived from the title. Edit to set your own."
                                    : "Clear the field to derive it from the title again."}
                        </div>
                    </div>

                    <div className="display-flex flex-col flex-1 min-w-0">
                        <FieldLabel
                            label="Argument hint"
                            tooltip="Hint shown during autocomplete to indicate expected arguments."
                        />
                        <div className="action-field-box">
                            <input
                                type="text"
                                value={editArgumentHint}
                                onChange={(e) => setEditArgumentHint(e.target.value.slice(0, MAX_ARGUMENT_HINT_LENGTH))}
                                placeholder="e.g. topic or question"
                                aria-label="Argument hint"
                                maxLength={MAX_ARGUMENT_HINT_LENGTH}
                                readOnly={isLocked}
                                className="action-field-control text-base"
                            />
                        </div>
                        <div className="action-field-help text-sm font-color-tertiary">
                            Shown greyed out after the inserted command.
                        </div>
                    </div>
                </div>

                {/* Prompt */}
                <div className="action-field-label text-base font-color-primary font-semibold mt-3">
                    <span>Prompt</span>
                    <RequiredMark satisfied={!!editText.trim()} />
                </div>
                <div className="action-field-box">
                    <textarea
                        ref={textareaRef}
                        value={editText}
                        onChange={(e) => setEditText(e.target.value.slice(0, MAX_PROMPT_TEXT_LENGTH))}
                        onInput={(e) => {
                            e.currentTarget.style.height = "auto";
                            e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`;
                        }}
                        placeholder="Enter prompt text..."
                        aria-label="Action prompt text"
                        maxLength={MAX_PROMPT_TEXT_LENGTH}
                        readOnly={isLocked}
                        className="action-field-control action-edit-textarea text-base"
                        rows={3}
                    />
                </div>
                {/* Character counter — surfaces only near the cap so the user
                    understands why further typing is truncated. */}
                {editText.length >= MAX_PROMPT_TEXT_LENGTH - 500 && (
                    <div className="action-field-help text-sm font-color-tertiary">
                        {editText.length.toLocaleString()} / {MAX_PROMPT_TEXT_LENGTH.toLocaleString()} characters
                    </div>
                )}
                {hasUserInputVariables(editText) && (
                    <div className="action-field-help text-sm font-color-tertiary display-flex flex-row gap-2 items-start">
                        <Icon icon={InformationCircleIcon} size={13} className="flex-shrink-0" style={{ marginTop: '2px' }} />
                        <span>
                            This prompt contains [[ ]] placeholders. They are currently sent to the
                            assistant as written; a new way to fill them in is coming in a future update.
                        </span>
                    </div>
                )}

                {/* Icon — the action's category, shown only as its icon */}
                <div className="display-flex flex-row items-center gap-3 mt-3 min-w-0">
                    <FieldLabel
                        label="Icon"
                        tooltip="The icon shown next to this action."
                        className="action-field-label-inline"
                    />
                    <div className="display-flex flex-row items-center gap-2" role="group" aria-label="Icon">
                        {iconOptions.map(cat => (
                            <IconButton
                                key={cat ?? 'default'}
                                icon={categoryIcon(cat)}
                                variant={editCategory === cat ? "surface" : "outline"}
                                ariaPressed={editCategory === cat}
                                ariaLabel={cat ? categoryLabel(cat) : 'Default'}
                                title={cat && !isKnownCategory(cat) ? categoryLabel(cat) : undefined}
                                disabled={isLocked}
                                onClick={() => setEditCategory(cat)}
                            />
                        ))}
                    </div>
                </div>

                {/* Applies to — decides where the action appears */}
                <div className="display-flex flex-row items-start gap-3 mt-3 min-w-0">
                    <FieldLabel
                        label="Applies to"
                        tooltip="Offer this action when one of these is selected or open. General: needs no selection and is always in the slash menu."
                        className="action-field-label-inline mt-1"
                    />
                    <AppliesToPicker
                        targets={editTargets}
                        savedTargets={action.targets}
                        multipleItems={editMultipleItems}
                        disabled={isLocked}
                        onChange={(targets, multipleItems) => {
                            setEditTargets(targets);
                            setEditMultipleItems(multipleItems);
                        }}
                    />
                </div>

                {/* Secondary actions — Delete always sits bottom-left. For a built-in,
                    "Delete" hides it (built-ins are defined in code and can't be truly
                    removed); it stays restorable from the Deleted actions list, except a
                    retired one, which goes. Reset to default (edited built-ins only)
                    sits bottom-right. */}
                <div className="display-flex flex-row flex-1 items-center gap-2 pt-4">
                    <Button
                        variant="outline"
                        icon={ShareIcon}
                        style={{ padding: '4px 6px' }}
                        disabled={!canSave}
                        title={!canSave ? "Add a title and a prompt to export" : "Save this action to a file you can share"}
                        onClick={(e) => { e.stopPropagation(); handleExport(); }}
                    >
                        Export
                    </Button>
                    {onDuplicate && (
                        <Button
                            variant="outline"
                            icon={CopyIcon}
                            style={{ padding: '4px 6px' }}
                            title="Create an editable copy of this action"
                            onClick={(e) => { e.stopPropagation(); onDuplicate(); }}
                        >
                            Duplicate
                        </Button>
                    )}
                    <div className="flex-1"></div>
                    {/* A locked action can't be reset or deleted — those controls
                        are hidden, leaving only Export / Duplicate above. */}
                    {!isLocked && isBuiltin && isOverridden && onResetToDefault && (
                        <>
                            <Button
                                variant="outline"
                                icon={UndoIcon}
                                style={{ padding: '4px 6px' }}
                                // Reset persists immediately (the override is cleared) and
                                // re-merges the default action; the draft-sync effect refreshes
                                // the fields, so we stay in edit mode showing the restored values.
                                onClick={(e) => { e.stopPropagation(); onResetToDefault(); }}
                            >
                                Reset to default
                            </Button>
                        </>
                    )}
                    {!isLocked && (
                        <Button
                            variant="error"
                            icon={DeleteIcon}
                            iconClassName="font-color-red"
                            style={{ padding: '4px 6px' }}
                            onClick={(e) => { e.stopPropagation(); (isBuiltin ? onHide : onRemove)?.(); setIsEditing(false); }}
                        >
                            <span className="font-color-red">Delete</span>
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
};

export default ActionCard;
