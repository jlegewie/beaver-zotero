import React from 'react';

/** Title widths of the placeholder rows, so they read as a list, not a block. */
const WIDTHS = ['72%', '56%', '64%'];

/**
 * Placeholder rows for the home footer while its list loads, so the header
 * (the Chats · Tables tabs and View All) keeps its place instead of dropping
 * to the bottom and rising again once the rows arrive. Each row takes the
 * height of a real one: the bars sit in the same text styles.
 */
const RecentRowsPlaceholder: React.FC<{ count: number }> = ({ count }) => (
    <div role="status" aria-label="Loading">
        {Array.from({ length: count }, (_, index) => (
            <div key={index} className="recent-chats-item recent-chats-placeholder" aria-hidden="true">
                <span className="recent-chats-item-name">
                    <span className="recent-chats-placeholder-bar" style={{ width: WIDTHS[index % WIDTHS.length] }} />
                    {'​'}
                </span>
                <span className="recent-chats-item-time">
                    <span className="recent-chats-placeholder-bar" style={{ width: '1.6em' }} />
                    {'​'}
                </span>
            </div>
        ))}
    </div>
);

export default RecentRowsPlaceholder;
