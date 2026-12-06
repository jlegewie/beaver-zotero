import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import Button from "@beaver/agent-ui/primitives/Button";
import Tooltip from "@beaver/agent-ui/primitives/Tooltip";
import { Action } from "@beaver/agent-core/types/actions";
import { actionGroupsAtom, homeActionsAtom } from "../atoms/actions";
import { plusToolsAccessAtom } from "../atoms/chatAccess";
import { bindingForAction } from "../utils/actionVisibility";
import { balancedRows, homeActionUnavailableReason } from "../utils/homeActions";
import { actionPlusToolsReason } from "../utils/plusToolsAccess";
import { useActionRunner } from "../hooks/useActionRunner";
import { actionIcon } from "./icons/categoryIcons";
import { SettingsIcon } from "./icons/icons";
import { useSurfaceWindow } from "../runtime/SurfaceWindowContext";
import { openPreferencesWindow } from "../ui/openPreferencesWindow";

/** Most buttons in a row, and the fewest the launcher drops to when a row of
 *  that many does not fit. */
const ROW_LENGTH = 3;
const NARROW_ROW_LENGTH = 2;

/** Launcher width from which the buttons get more padding and gap, in rem: the
 *  separate window and very wide panes, where sidebar spacing looks cramped
 *  next to the composer. Text and icons keep the composer's size. */
const ROOMY_WIDTH_REM = 44;

/**
 * How the launcher lays out its buttons, tracked as it resizes:
 * - `rowLength`: three per row when every row of three fits at the buttons'
 *   full label widths, otherwise two (whose labels may then truncate).
 *   Measured, not a width threshold, because custom titles vary in length.
 * - `data-roomy` on the launcher, set here before measuring so the widths
 *   include its spacing: the launcher is at least {@link ROOMY_WIDTH_REM} wide.
 *
 * A ResizeObserver rather than a CSS container query: before Firefox 133,
 * `container-type` made the launcher the containing block of its
 * `position: fixed` tooltips, which then render offset.
 */
function useLauncherLayout(ref: React.RefObject<HTMLElement | null>, labelsKey: string) {
    const [rowLength, setRowLength] = useState(ROW_LENGTH);
    useLayoutEffect(() => {
        const element = ref.current;
        const win = element?.ownerDocument.defaultView;
        if (!element || !win?.ResizeObserver) return;
        const root = element.ownerDocument.documentElement;
        const update = () => {
            const rootFontSize = (root && parseFloat(win.getComputedStyle(root)?.fontSize ?? '')) || 16;
            element.toggleAttribute('data-roomy', element.clientWidth / rootFontSize >= ROOMY_WIDTH_REM);
            const row = element.querySelector('.home-launcher-row');
            const gap = row ? parseFloat(win.getComputedStyle(row)?.columnGap ?? '') || 0 : 0;
            // A button's width with its label untruncated.
            const buttons = Array.from(element.querySelectorAll('.home-launcher-button')) as HTMLElement[];
            const widths = buttons.map(button => {
                const label = button.querySelector('.home-launcher-label') as HTMLElement | null;
                return button.getBoundingClientRect().width + (label ? label.scrollWidth - label.clientWidth : 0);
            });
            const fits = balancedRows(widths, ROW_LENGTH).every(lengths =>
                lengths.reduce((sum, width) => sum + width, 0) + gap * (lengths.length - 1) <= element.clientWidth + 0.5);
            setRowLength(fits ? ROW_LENGTH : NARROW_ROW_LENGTH);
        };
        update();
        const observer = new win.ResizeObserver(update);
        observer.observe(element);
        return () => observer.disconnect();
    }, [ref, labelsKey]);
    return rowLength;
}

/**
 * HomePage launcher under the input area: one button per homepage action
 * (Preferences › Actions › Home screen), in centered rows of up to three. A
 * click stages the action in the input, bound to what the actions tray names
 * when the action works on it, as if picked there, and otherwise to no
 * context. A button whose action cannot run now (it needs Plus Tools the next
 * message would not get, or a selection there is none of) stays on screen,
 * greyed, and its tooltip (on hover or keyboard focus) says why; clicking one
 * that lacks Plus Tools offers the fix. Under the rows, a quiet "Customize" link
 * to Preferences › Actions shows while the pointer or keyboard focus is in the
 * launcher (always, when there are no buttons).
 */
const HomeLauncher: React.FC = () => {
    const actions = useAtomValue(homeActionsAtom);
    const groups = useAtomValue(actionGroupsAtom);
    const plusToolsAccess = useAtomValue(plusToolsAccessAtom);
    const { runAction } = useActionRunner({ replaceStaged: true });
    const surfaceWindow = useSurfaceWindow();
    const reasonIdPrefix = useId();
    const rootRef = useRef<HTMLDivElement>(null);
    const rowLength = useLauncherLayout(rootRef, actions.map(action => action.shortTitle ?? action.title).join('\n'));

    const renderButton = (action: Action) => {
        const unavailable = homeActionUnavailableReason(action, { groups, plusToolsAccess });
        // Missing Plus Tools still take a click: the runner's popup offers the
        // fix. A missing selection has nothing to offer.
        const inert = unavailable !== null && !actionPlusToolsReason(action, plusToolsAccess);
        const label = action.shortTitle ?? action.title;
        const reasonId = `${reasonIdPrefix}-${action.id}`;
        return (
            <Tooltip
                key={action.id}
                content={action.title}
                openOnFocus
                padding={false}
                width="220px"
                customContent={
                    <div className="px-2 py-1 display-flex flex-col gap-1">
                        <span className="text-base font-color-secondary font-medium">{action.title}</span>
                        {(unavailable ?? action.description) && (
                            <span className="text-sm font-color-secondary">{unavailable ?? action.description}</span>
                        )}
                    </div>
                }
            >
                {/* Greyed while unavailable. Only a button whose click does
                    nothing is aria-disabled, and never `disabled`: Gecko sends
                    no mouse events to a disabled button, so its tooltip would
                    never say why. */}
                <Button
                    variant="outline"
                    icon={actionIcon(action)}
                    data-unavailable={unavailable !== null || undefined}
                    aria-disabled={inert || undefined}
                    // Assistive tech reads the reason from here.
                    aria-describedby={unavailable !== null ? reasonId : undefined}
                    onClick={(e) => {
                        if (inert) return;
                        // Runs on what the actions tray names when the
                        // action works on it, else without context.
                        runAction(action, bindingForAction(action, groups), e.currentTarget.ownerDocument.defaultView);
                    }}
                    className="home-launcher-button"
                    iconClassName="flex-shrink-0"
                >
                    <span className="home-launcher-label font-medium truncate">{label}</span>
                    {unavailable !== null && <span id={reasonId} hidden>{unavailable}</span>}
                </Button>
            </Tooltip>
        );
    };

    return (
        <div ref={rootRef} className="home-launcher py-15" data-empty={actions.length === 0 || undefined}>
            {balancedRows(actions, rowLength).map(row => (
                <div key={row.map(action => action.id).join(' ')} className="home-launcher-row">
                    {row.map(renderButton)}
                </div>
            ))}
            <Button
                variant="ghost-tertiary"
                icon={SettingsIcon}
                className="home-launcher-customize"
                onClick={() => openPreferencesWindow('actions', undefined, undefined, surfaceWindow)}
            >
                Customize
            </Button>
        </div>
    );
};

export default HomeLauncher;
