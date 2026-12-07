import React from 'react';

/**
 * The credits a feature-credit task earns, as a small tinted "+5": on the home
 * screen's action buttons, as their legend in the caption above them, and next
 * to Send's reward in a task's setup card. `locked`: the task waits for a
 * bigger library, so the badge is drawn as a quiet outline. Assistive tech
 * reads the words around it instead (`hidden` hides it).
 */
const FeatureCreditBadge: React.FC<{ credits: number; hidden?: boolean; locked?: boolean }> = ({ credits, hidden, locked }) => (
    <span className={`feature-credits-badge${locked ? ' is-locked' : ''}`} aria-hidden={hidden || undefined}>
        +{credits}
    </span>
);

export default FeatureCreditBadge;
