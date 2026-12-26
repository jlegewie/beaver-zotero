import React from 'react';
import { Icon } from '../icons';

interface LinkIconProps {
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
}

/**
 * A link's leading icon. It is an inline box whose start padding holds the
 * glyph, not an atomic one: a line can break after an inline-block, but never
 * between an inline box's start edge and the text that follows it, so the icon
 * stays with the link's first word whatever markup that word is in.
 */
export function LinkIcon({ icon }: LinkIconProps) {
    return (
        <span className="markdown-link-icon" aria-hidden="true">
            <Icon icon={icon} />
        </span>
    );
}
