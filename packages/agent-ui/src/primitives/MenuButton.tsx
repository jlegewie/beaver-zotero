import React, { useState, useRef, ReactNode, useEffect, useLayoutEffect } from 'react';
import ContextMenu, { MenuFooter, MenuItem, MenuPosition } from './ContextMenu';
import Icon from '../icons/Icon';
import Tooltip from './Tooltip';
import { getDocumentFromElement } from '../utils/windowContext';

interface MenuButtonProps {
    menuItems: MenuItem[];
    /** Close a changing menu before a different command takes the selected index. */
    menuKey?: string;
    variant?: string;
    width?: string;
    maxWidth?: string;
    maxHeight?: string;
    icon?: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    rightIcon?: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    className?: string;
    style?: React.CSSProperties;
    iconClassName?: string;
    rightIconClassName?: string;
    buttonLabel?: string;
    customContent?: ReactNode;
    disabled?: boolean;
    ariaLabel?: string;
    tooltipContent?: string;
    positionAdjustment?: {
        x?: number;
        y?: number;
    };
    /** Whether to show an arrow pointing to the button */
    showArrow?: boolean;
    /** Align the menu's left edge (`start`, default) or right edge (`end`)
     *  with the button's. */
    align?: 'start' | 'end';
    /** Optional custom header content to render at the top of the menu */
    header?: ReactNode;
    /** Optional custom footer content; see `MenuFooter` for the close-aware form. */
    footer?: MenuFooter;
    /** Optional callback to toggle the menu */
    toggleCallback?: (isOpen: boolean) => void;
    /** Optional callback to execute after the menu closes */
    onAfterClose?: () => void;
    /** Optional data-type attribute (e.g. for badge styling) */
    dataType?: string;
}

/**
* A button that displays a menu when clicked
*/
const MenuButton: React.FC<MenuButtonProps> = ({
    menuItems,
    menuKey = '',
    variant = 'surface',
    width = undefined,
    maxWidth = undefined,
    maxHeight = undefined,
    icon,
    rightIcon,
    className = '',
    style = {},
    iconClassName = '',
    rightIconClassName = '',
    buttonLabel,
    customContent,
    ariaLabel,
    disabled = false,
    positionAdjustment,
    tooltipContent,
    showArrow = false,
    align = 'start',
    header,
    footer,
    toggleCallback,
    onAfterClose,
    dataType,
}) => {
    const [openedKey, setOpenedKey] = useState<string | null>(null);
    const isMenuOpen = openedKey === menuKey;
    const [menuPosition, setMenuPosition] = useState<MenuPosition>({ x: 0, y: 0 });
    const buttonRef = useRef<HTMLButtonElement | null>(null);

    useLayoutEffect(() => {
        if (openedKey !== null && openedKey !== menuKey) {
            setOpenedKey(null);
            buttonRef.current?.focus({ preventScroll: true });
        }
    }, [openedKey, menuKey]);

    useEffect(() => {
        if (toggleCallback) {
            toggleCallback(isMenuOpen);
        }
    }, [isMenuOpen, toggleCallback]);
    
    const handleButtonClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        
        // Get button position
        if (buttonRef.current) {
            const rect = buttonRef.current.getBoundingClientRect();
            setMenuPosition({ 
                x: align === 'end' ? rect.right : rect.left,
                y: rect.bottom + 5
            });
            setOpenedKey(menuKey);
            
            // Remove focus from the button after opening the menu
            buttonRef.current.blur();
            
            // Force any active tooltip to close by triggering a mousedown event on document
            // Use the correct document context for this component
            const doc = getDocumentFromElement(buttonRef.current);
            doc?.dispatchEvent(new MouseEvent('click'));
        }
    };

    const buttonElement = (
        <button
            type="button"
            className={`
                variant-${variant}
                ${((icon || rightIcon) && !buttonLabel) ? 'icon-only' : ''}
                ${className}`
            }
            ref={buttonRef}
            onClick={handleButtonClick}
            style={style}
            aria-label={ariaLabel || buttonLabel}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            disabled={disabled}
            {...(dataType !== undefined && { 'data-type': dataType })}
        >
            {customContent ?
                customContent
            :
                <>
                    {icon && <Icon icon={icon} className={iconClassName} />}
                    {buttonLabel && <span>{buttonLabel}</span>}
                    {rightIcon && <Icon icon={rightIcon} className={rightIconClassName} />}
                </>
            }
            
        </button>
    );

    return (
        <>
            {tooltipContent ? (
                <Tooltip
                    content={tooltipContent} 
                    showArrow 
                    singleLine 
                    disabled={isMenuOpen}
                >
                    {buttonElement}
                </Tooltip>
            ) : (
                buttonElement
            )}
            <ContextMenu
                menuItems={menuItems}
                isOpen={isMenuOpen}
                maxWidth={maxWidth}
                maxHeight={maxHeight}
                onClose={() => setOpenedKey(null)}
                onAfterClose={onAfterClose}
                position={menuPosition}
                useFixedPosition={true}
                positionAdjustment={positionAdjustment}
                showArrow={showArrow}
                align={align}
                width={width}
                header={header}
                footer={footer}
            />
        </>
    );
};

export default MenuButton;
