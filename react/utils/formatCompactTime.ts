import { convertUTCToLocal } from './dateUtils';

/**
 * Compact relative time: "now", "3m", "2h", "1d", "2w", "3mo"
 */
export function formatCompactTime(utcDateString: string): string {
    const localDate = convertUTCToLocal(utcDateString);
    const diffMs = Date.now() - localDate.getTime();
    const diffMin = Math.floor(diffMs / 60_000);
    const diffHours = Math.floor(diffMs / 3_600_000);
    const diffDays = Math.floor(diffMs / 86_400_000);
    const diffWeeks = Math.floor(diffDays / 7);

    if (diffMin < 1) return 'now';
    if (diffMin < 60) return `${diffMin}m`;
    if (diffHours < 24) return `${diffHours}h`;
    if (diffDays < 7) return `${diffDays}d`;
    if (diffWeeks < 5) return `${diffWeeks}w`;
    return `${Math.floor(diffDays / 30)}mo`;
}
