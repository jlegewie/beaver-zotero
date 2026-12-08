import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, SearchIcon } from '@beaver/agent-ui/icons';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import { isLookupName, type InstitutionEntry } from '../../../../src/services/pdfRecovery/library/lookup';
import { suggestionDetail } from './lookupView';

interface InstitutionSearchProps {
    value: string;
    onChange(value: string): void;
    /** The user picked a suggestion. */
    onPick(institution: InstitutionEntry): void;
    /** The user asked to look up the typed text. */
    onSubmit(): void;
    suggest(text: string): InstitutionEntry[];
    disabled?: boolean;
    /** A lookup is running: Look up waits. */
    busy?: boolean;
    inputRef?: React.Ref<HTMLInputElement>;
}

/** The name with the typed text marked, where it appears as typed. */
function highlighted(name: string, typed: string): React.ReactNode {
    const text = typed.trim();
    const at = text ? name.toLowerCase().indexOf(text.toLowerCase()) : -1;
    if (at < 0) return name;
    return (
        <>
            {name.slice(0, at)}
            <mark>{name.slice(at, at + text.length)}</mark>
            {name.slice(at + text.length)}
        </>
    );
}

/**
 * The institution field: suggestions from the institutions list as the user
 * types (name, and the country below it), and Look up for any other name.
 * A combobox: arrow keys move through the suggestions, Enter picks one (or
 * looks up the typed text), Escape closes them.
 */
const InstitutionSearch: React.FC<InstitutionSearchProps> = ({
    value, onChange, onPick, onSubmit, suggest, disabled = false, busy = false, inputRef,
}) => {
    const listId = useId();
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const suggestions = useMemo(() => suggest(value), [suggest, value]);
    const showList = open && !disabled && suggestions.length > 0;
    const canSubmit = isLookupName(value) && !disabled && !busy;
    const listRef = useRef<HTMLDivElement>(null);

    // The field can sit near the bottom of the page: scroll the suggestions into
    // view as they open, and the active one as the arrow keys move.
    useEffect(() => {
        if (showList) listRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [showList, suggestions.length]);
    useEffect(() => {
        if (showList && active >= 0) listRef.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
    }, [showList, active]);

    const pick = (institution: InstitutionEntry) => {
        setOpen(false);
        setActive(-1);
        onPick(institution);
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        // An input method composing text owns these keys.
        if (isImeKeyEvent(event.nativeEvent)) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (!suggestions.length) return;
            event.preventDefault();
            setOpen(true);
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive((current) => {
                if (!showList) return step > 0 ? 0 : suggestions.length - 1;
                return (current + step + suggestions.length) % suggestions.length;
            });
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (showList && active >= 0 && active < suggestions.length) pick(suggestions[active]);
            else if (canSubmit) {
                setOpen(false);
                onSubmit();
            }
        } else if (event.key === 'Escape') {
            if (showList) {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
                setActive(-1);
            }
        }
    };

    const activeId = showList && active >= 0 ? `${listId}-${active}` : undefined;

    return (
        <div className="library-access-search">
            <div className="library-access-search-field">
                <div className="library-access-search-input-wrap">
                    <Icon icon={SearchIcon} className="library-access-search-icon font-color-tertiary" />
                    <input
                        ref={inputRef}
                        type="text"
                        role="combobox"
                        aria-label="Your institution"
                        aria-expanded={showList}
                        aria-controls={listId}
                        aria-autocomplete="list"
                        aria-activedescendant={activeId}
                        autoComplete="off"
                        // The backend takes up to 200 characters, and its error for a longer name echoes it back.
                        maxLength={200}
                        spellCheck={false}
                        value={value}
                        disabled={disabled}
                        placeholder="Search for your university or institution"
                        className="library-access-search-input preference-input text-base"
                        onChange={(event) => {
                            onChange(event.target.value);
                            setOpen(true);
                            setActive(-1);
                        }}
                        onFocus={() => setOpen(true)}
                        onBlur={() => setOpen(false)}
                        onKeyDown={onKeyDown}
                    />
                </div>
                <Button variant="outline" onClick={() => { setOpen(false); onSubmit(); }} disabled={!canSubmit}>
                    Look up
                </Button>
            </div>
            <div
                ref={listRef}
                id={listId}
                role="listbox"
                aria-label="Suggested institutions"
                className="library-access-suggestions"
                hidden={!showList}
            >
                {showList && suggestions.map((institution, index) => (
                    <div
                        key={`${institution.name}|${institution.country ?? ''}`}
                        id={`${listId}-${index}`}
                        role="option"
                        aria-selected={index === active}
                        className={`library-access-suggestion${index === active ? ' is-active' : ''}`}
                        // Keep focus in the field; the pick waits for a completed click.
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => pick(institution)}
                        onMouseMove={() => { if (index !== active) setActive(index); }}
                    >
                        <div className="library-access-suggestion-name">{highlighted(institution.name, value)}</div>
                        {suggestionDetail(institution) && (
                            <div className="library-access-suggestion-detail">{suggestionDetail(institution)}</div>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
};

export default InstitutionSearch;
