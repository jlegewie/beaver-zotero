/**
 * The agent actions the instance has claimed for a window's apply or undo
 * (`ActionClaims`), from every window, as this window shows them. Projected
 * from `addon.agentRuns` (`react/runtime/actionClaimsProjection.ts`).
 */

import { atom } from 'jotai';

export const instanceActionClaimsAtom = atom<ReadonlySet<string>>(new Set<string>());
