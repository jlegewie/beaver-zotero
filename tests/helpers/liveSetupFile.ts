import { afterAll, beforeAll } from 'vitest';
import { ensureSavedScope } from './liveExclusions';

// One Zotero instance outlives the worker, including failed tests and hooks.
beforeAll(ensureSavedScope, 30000);
afterAll(ensureSavedScope, 30000);
