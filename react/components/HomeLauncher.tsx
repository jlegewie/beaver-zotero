import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import Button from "@beaver/agent-ui/primitives/Button";
import Tooltip from "@beaver/agent-ui/primitives/Tooltip";
import { Action } from "@beaver/agent-core/types/actions";
import { actionGroupsAtom, homeActionsAtom } from "../atoms/actions";
import { plusToolsAccessAtom } from "../atoms/chatAccess";
import { bindingForAction } from "../utils/actionVisibility";
import { balancedRows, homeActionUnavailableReason } from "../utils/homeActions";
import { useActionRunner } from "../hooks/useActionRunner";
import { actionIcon } from "./icons/categoryIcons";

/** Most buttons in a row, and the fewest the launcher drops to when a row of
 *  that many does not fit. */
const ROW_LENGTH = 3;
const NARROW_ROW_LENGTH = 2;

/**
 * Buttons per row: three when every row of three fits at the buttons' full
 * label widths, otherwise two (whose labels may then truncate). Measured, not
 * a width threshold, because custom titles vary in length. A ResizeObserver
 * rather than a CSS container query: before Firefox 133, `container-type` made
 * the launcher the containing block of its `position: fixed` tooltips, which
 * then render offset.
 */
function useRowLength(ref: React.RefObject<HTMLElement | null>, labelsKey: string): number {
    const [rowLength, setRowLength] = useState(ROW_LENGTH);
    useLayoutEffect(() => {
        const element = ref.current;
        const win = element?.ownerDocument.defaultView;
        if (!element || !win?.ResizeObserver) return;
        const update = () => {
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
 * click stages the action in the input, bound to the selection when the action
 * takes one. A button whose action cannot run now (it needs Plus Tools the next
 * message would not get, or a selection there is none of) stays on screen,
 * greyed, and its tooltip says why.
 */
const HomeLauncher: React.FC = () => {
    const actions = useAtomValue(homeActionsAtom);
    const groups = useAtomValue(actionGroupsAtom);
    const plusToolsAccess = useAtomValue(plusToolsAccessAtom);
    const { runAction } = useActionRunner({ replaceStaged: true });
    const reasonIdPrefix = useId();
    const rootRef = useRef<HTMLDivElement>(null);
    const rowLength = useRowLength(rootRef, actions.map(action => action.shortTitle ?? action.title).join('\n'));

    const renderButton = (action: Action) => {
        const unavailable = homeActionUnavailableReason(action, { groups, plusToolsAccess });
        const label = action.shortTitle ?? action.title;
        const reasonId = `${reasonIdPrefix}-${action.id}`;
        return (
            <Tooltip
                key={action.id}
                content={action.title}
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
                {/* Unavailable is aria-disabled, not disabled: Gecko sends no
                    mouse events to a disabled button, so its tooltip would
                    never say why. */}
                <Button
                    variant="outline"
                    icon={actionIcon(action)}
                    aria-disabled={unavailable !== null || undefined}
                    // The tooltip opens on hover only; assistive tech reads
                    // the reason from here.
                    aria-describedby={unavailable !== null ? reasonId : undefined}
                    onClick={(e) => {
                        if (unavailable !== null) return;
                        // An action that also takes a selection runs on it
                        // when one is in context, as from the slash menu.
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
        <div ref={rootRef} className="home-launcher py-1">
            {balancedRows(actions, rowLength).map(row => (
                <div key={row.map(action => action.id).join(' ')} className="home-launcher-row">
                    {row.map(renderButton)}
                </div>
            ))}
        </div>
    );
};

export default HomeLauncher;
