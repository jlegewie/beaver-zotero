import React from 'react';

/** Title widths of the placeholder rows, so they read as a list, not a block. */
const WIDTHS = ['72%', '56%', '64%'];

interface RecentRowsPlaceholderProps {
    count: number;
    /**
     * Empty space of `count` rows instead of loading rows: what the shorter
     * of the Chats and Tables views adds, so both take the same height.
     */
    spacer?: boolean;
}

/**
 * Placeholder rows for the home footer while its list loads, so the header
 * (the Chats · Tables tabs and View All) keeps its place instead of dropping
 * to the bottom and rising again once the rows arrive. Each row takes the
 * height of a real one: the bars sit in the same text styles.
 */
const RecentRowsPlaceholder: React.FC<RecentRowsPlaceholderProps> = ({ count, spacer = false }) => {
    if (count <= 0) return null;
    const rows = Array.from({ length: count }, (_, index) => (
        <div key={index} className="history-row history-row-compact history-row-placeholder" aria-hidden="true">
            <span className="history-row-main">
                <span className="history-row-line">
                    <span className="history-row-name">
                        <span className="history-row-placeholder-bar" style={{ width: WIDTHS[index % WIDTHS.length] }} />
                        {'​'}
                    </span>
                    <span className="history-row-meta">
                        <span className="history-row-placeholder-bar" style={{ width: '1.6em' }} />
                        {'​'}
                    </span>
                </span>
            </span>
        </div>
    ));
    return spacer
        ? <div className="recent-rows-spacer" aria-hidden="true">{rows}</div>
        : <div role="status" aria-label="Loading">{rows}</div>;
};

export default RecentRowsPlaceholder;
