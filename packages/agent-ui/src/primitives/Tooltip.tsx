import React, { useEffect, useRef, useState, ReactNode } from 'react';
import { isImeKeyEvent } from './ime';
import { getWindowFromElement } from '../utils/windowContext';

/**
* Props for the Tooltip component
*/
export interface TooltipProps {
    /** The element that triggers the tooltip */
    children: ReactNode;
    /** Main text content of the tooltip */
    content: ReactNode;
    /** Secondary content displayed on the right side */
    secondaryContent?: ReactNode;
    /** Whether to show the arrow pointing to the anchor element */
    showArrow?: boolean;
    /** Whether to display all content on a single line */
    singleLine?: boolean;
    /** Additional CSS class names */
    classNames?: string;
    /** Whether the tooltip is disabled */
    disabled?: boolean;
    /** Padding */
    padding?: boolean;
    /** Whether to show the tooltip on hover */
    width?: string;
    /** Whether to parse HTML in the content (use with caution) */
    allowHtml?: boolean;
    /** Custom content to render instead of the default content */
    customContent?: ReactNode;
    /**
     * Identifies the *shape* of the current content. The tooltip is positioned
     * from its own measured size, so content that changes height while the
     * tooltip is open must trigger a re-measure. The content itself can't be a
     * dependency — a fresh element identity on every parent render would
     * re-measure constantly — so callers that swap content pass a stable key.
     */
    contentKey?: string | number;
    /** Whether the tooltip should stay open when clicking the anchor element */
    stayOpenOnAnchorClick?: boolean;
    /** Optional preferred placement ('top' or 'bottom') */
    placement?: 'top' | 'bottom';
    /** Horizontal alignment relative to the anchor element */
    horizontalAlign?: 'center' | 'start' | 'end';
    /** CSS display value for the anchor wrapper */
    anchorDisplay?: React.CSSProperties['display'];
    /** Also open while keyboard focus is on the anchor (`:focus-visible`), so
     *  a keyboard user sees what a pointer user sees on hover. */
    openOnFocus?: boolean;
}

/**
* A reusable tooltip component
*/
const Tooltip: React.FC<TooltipProps> = ({
    children,
    content,
    secondaryContent,
    showArrow = true,
    singleLine = false,
    classNames = '',
    disabled = false,
    padding = true,
    width,
    allowHtml = false,
    customContent,
    contentKey,
    stayOpenOnAnchorClick = false,
    placement: preferredPlacement,
    horizontalAlign = 'center',
    anchorDisplay = 'inline-block',
    openOnFocus = false,
}) => {
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const [position, setPosition] = useState<{ x: number; y: number; placement: 'top' | 'bottom' }>({ 
        x: 0, 
        y: 0, 
        placement: preferredPlacement || 'bottom'
    });
    const [arrowPosition, setArrowPosition] = useState<string>('50%');
    
    const anchorRef = useRef<HTMLDivElement | null>(null);
    const tooltipRef = useRef<HTMLDivElement | null>(null);
    
    // Add a ref to track if the click occurred on the anchor
    const anchorClicked = useRef<boolean>(false);
    
    // Calculate tooltip position
    const calculatePosition = () => {
        if (!anchorRef.current || !tooltipRef.current) return;
        
        // Get the correct window context for this component
        const win = getWindowFromElement(anchorRef.current);
        if (!win) return;
        const anchorRect = anchorRef.current.getBoundingClientRect();
        const tooltipRect = tooltipRef.current.getBoundingClientRect();
        
        // Calculate anchor points for horizontal positioning.
        const centerX = anchorRect.left + (anchorRect.width / 2);
        const arrowInsetFromEdge = Math.min(32, anchorRect.width / 2);
        const targetX = horizontalAlign === 'start'
            ? anchorRect.left + arrowInsetFromEdge
            : horizontalAlign === 'end'
                ? anchorRect.right - arrowInsetFromEdge
                : centerX;
        
        // Check if tooltip should be displayed below or above the anchor
        const spaceBelow = win.innerHeight - anchorRect.bottom;
        const spaceAbove = anchorRect.top;
        
        let placement: 'top' | 'bottom' = preferredPlacement || 'bottom';
        let posY = anchorRect.bottom + 10;
        
        // If not enough space below, place it above
        if (
            (preferredPlacement && preferredPlacement === 'top') ||
            (spaceBelow < tooltipRect.height + 12 && spaceAbove > tooltipRect.height + 12)
        ) {
            placement = 'top';
            posY = anchorRect.top - tooltipRect.height - 12;
        }
                
        let posX = horizontalAlign === 'start'
            ? anchorRect.left + (tooltipRect.width / 2)
            : horizontalAlign === 'end'
                ? anchorRect.right - (tooltipRect.width / 2)
                : centerX;
        
        // Adjust if tooltip would overflow right or left edge
        const rightEdge = posX + (tooltipRect.width / 2);
        if (rightEdge > win.innerWidth - 8) {
            // Shift left to avoid right overflow
            const adjustment = rightEdge - (win.innerWidth - 8);
            posX -= adjustment;
        }
        
        const leftEdge = posX - (tooltipRect.width / 2);
        if (leftEdge < 8) {
            // Shift right to avoid left overflow
            const adjustment = 8 - leftEdge;
            posX += adjustment;
        }
        
        const tooltipLeft = posX - (tooltipRect.width / 2);
        const minArrowOffset = 12;
        const maxArrowOffset = Math.max(minArrowOffset, tooltipRect.width - minArrowOffset);
        const arrowOffset = Math.min(
            Math.max(targetX - tooltipLeft, minArrowOffset),
            maxArrowOffset
        );
        
        setPosition({ x: posX, y: posY, placement });
        setArrowPosition(`${arrowOffset}px`);
    };
    
    // Update position when tooltip is shown
    useEffect(() => {
        if (!isOpen) return;

        // Get the correct window context for this component
        const win = getWindowFromElement(anchorRef.current);
        if (!win) return;

        // Initial position calculation with a slight delay to ensure
        // the tooltip has been rendered and can be measured
        const initialPositionTimer = setTimeout(() => {
            calculatePosition();
        }, 10);

        // Handle window resize
        const handleResize = () => calculatePosition();
        win.addEventListener('resize', handleResize);
        
        // Handle scroll events to close the tooltip
        const handleScroll = () => setIsOpen(false);
        win.addEventListener('scroll', handleScroll, true);
        
        // Handle click events to close the tooltip
        const handleClick = (e: MouseEvent) => {
            // If stayOpenOnAnchorClick is true and the click was on the anchor, don't close
            if (stayOpenOnAnchorClick && anchorClicked.current) {
                anchorClicked.current = false;
                return;
            }
            setIsOpen(false);
        };
        win.addEventListener('click', handleClick);
        
        return () => {
            clearTimeout(initialPositionTimer);
            win.removeEventListener('resize', handleResize);
            win.removeEventListener('scroll', handleScroll, true);
            win.removeEventListener('click', handleClick);
        };
    }, [isOpen, stayOpenOnAnchorClick, contentKey]);
    
    // Close tooltip when disabled prop changes to true
    useEffect(() => {
        if (disabled && isOpen) {
            setIsOpen(false);
        }
    }, [disabled]);
    
    // Handle mouse enter/leave for the anchor element
    const handleMouseEnter = () => {
        if (disabled) return;
        // Don't show tooltip if content is empty
        if (content === null || content === undefined || content === '') return;
        setIsOpen(true);
    };
    
    const handleMouseLeave = () => {
        setIsOpen(false);
    };
    
    // Keyboard focus only: a click also focuses the anchor, and the tooltip
    // must not then stay open after the pointer leaves.
    const handleFocus = (event: React.FocusEvent) => {
        const target = event.target as Element;
        let keyboard = false;
        try {
            keyboard = target.matches(':focus-visible');
        } catch {
            // No :focus-visible support: hover only.
        }
        if (keyboard) handleMouseEnter();
    };

    // Add a click handler to mark when anchor is clicked
    const handleAnchorClick = () => {
        anchorClicked.current = true;
    };
    
    // Wrap children to add mouse event handlers
    const wrappedChildren = (
        <span 
            ref={anchorRef}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onFocus={openOnFocus ? handleFocus : undefined}
            onBlur={openOnFocus ? handleMouseLeave : undefined}
            onKeyDown={openOnFocus && isOpen ? event => {
                if (!isImeKeyEvent(event.nativeEvent) && event.key === 'Escape') setIsOpen(false);
            } : undefined}
            onClickCapture={openOnFocus && !stayOpenOnAnchorClick ? handleMouseLeave : undefined}
            onClick={handleAnchorClick}
            style={{ display: anchorDisplay }}
        >
            {children}
        </span>
    );
    
    // Render content with HTML support if enabled
    const renderContent = () => {
        if (typeof content === 'string' && allowHtml) {
            return <span dangerouslySetInnerHTML={{ __html: content }} />;
        }
        return content;
    };
    
    // Render secondary content with HTML support if enabled
    const renderSecondaryContent = () => {
        if (typeof secondaryContent === 'string' && allowHtml) {
            return <span dangerouslySetInnerHTML={{ __html: secondaryContent }} />;
        }
        return secondaryContent;
    };
    
    // Tooltip element
    const tooltipElement = isOpen && (
        <span
            ref={tooltipRef}
            className={`
                bg-overlay rounded-md shadow-md fixed z-100000 border-popup block
                ${position.placement === 'bottom' ? 'tooltip-fade-in-bottom' : 'tooltip-fade-in-top'}
                ${classNames}
            `}
            style={{
                top: position.y,
                left: position.x,
                transform: 'translateX(-50%)',
                width: width,
                display: 'block'
            }}
            role="tooltip"
            aria-hidden={!isOpen}
        >
            <span className={`
                    ${padding && 'px-2 py-1'} block
                    ${singleLine ? 'display-flex items-center' : 'whitespace-normal'}
                    ${singleLine ? 'single-line' : ''}
                `}
                style={{ display: singleLine ? 'flex' : 'block' }}
            >
                {customContent ? (
                    customContent
                ) : (
                    <>
                        <span 
                            className={`text-base font-color-secondary overflow-hidden text-ellipsis ${singleLine ? 'single-line' : ''}`}
                            style={{ display: 'inline-block', verticalAlign: 'middle' }}
                        >
                            {renderContent()}
                        </span>
                        {secondaryContent && (
                            <span className={`
                                text-sm font-color-tertiary
                                ${singleLine ? 'ml-3' : 'mt-1'}
                                ${singleLine ? 'single-line' : ''}
                            `}
                            style={{ 
                                display: singleLine ? 'inline-block' : 'block',
                                verticalAlign: 'middle'
                            }}
                            >
                                {renderSecondaryContent()}
                            </span>
                        )}
                    </>
                )}
            </span>
            
            {showArrow && (
                <span 
                    className={`tooltip-arrow tooltip-arrow-${position.placement} block`}
                    style={{ left: arrowPosition, display: 'block' }}
                />
            )}
        </span>
    );
    
    // The tooltip is rendered inline, never through a portal: a host document
    // need not have an HTML `body` to portal into (a XUL chrome window is rooted
    // at `<window>`), and `createPortal` throws on a null container, taking the
    // whole tree down with it. `position: fixed` already escapes ancestor
    // overflow clipping, which is the only thing a portal would buy here.
    return (
        <>
        {wrappedChildren}
        {tooltipElement}
        </>
    );
};

export default Tooltip;
