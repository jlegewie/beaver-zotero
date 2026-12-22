import type { ThreadData } from '../../src/services/threads/types';
import { getDateGroup } from './dateUtils';

/** The date groups a chat history is bucketed into, in display order. */
export const THREAD_DATE_GROUPS = ['Today', 'Yesterday', 'This Week', 'This Month', 'Older'] as const;
export type ThreadDateGroup = typeof THREAD_DATE_GROUPS[number];

export interface ThreadDateGroupRows {
    label: ThreadDateGroup;
    threads: ThreadData[];
}

/** Buckets rows by the age of a date (a UTC string) each carries, dropping empty groups. */
export function groupByDate<T>(rows: T[], dateOf: (row: T) => string): { label: ThreadDateGroup; rows: T[] }[] {
    const groups = new Map<ThreadDateGroup, T[]>(THREAD_DATE_GROUPS.map(label => [label, []]));
    for (const row of rows) {
        groups.get(getDateGroup(dateOf(row)) as ThreadDateGroup)?.push(row);
    }
    return THREAD_DATE_GROUPS
        .map(label => ({ label, rows: groups.get(label) ?? [] }))
        .filter(group => group.rows.length > 0);
}

/** Buckets chats by the age of their last update, dropping empty groups. */
export function groupThreadsByDate(threads: ThreadData[]): ThreadDateGroupRows[] {
    return groupByDate(threads, thread => thread.updatedAt).map(({ label, rows }) => ({ label, threads: rows }));
}
