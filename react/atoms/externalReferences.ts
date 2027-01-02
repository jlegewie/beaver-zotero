import { atom } from 'jotai';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';

/** The session these rows belong to, including in a standalone table. */
export const citationPortAtom = atom<Pick<SessionPort, 'sessionId' | 'checkCitations'> | null>(null);
