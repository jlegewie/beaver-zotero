import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../react/atoms/messageComposition', () => ({ currentMessageContentAtom: {} }));
vi.mock('../../../react/atoms/actions', () => ({ actionGroupsAtom: {}, resolveActionForStagingAtom: {} }));
vi.mock('../../../react/atoms/plusToolsGate', () => ({ allowActionStartAtom: {} }));
vi.mock('../../../react/ui/openPreferencesWindow', () => ({ openPreferencesWindow: vi.fn() }));
vi.mock('../../../react/components/icons/GroupIcon', () => ({ default: () => null }));

import { searchNames } from '../../../react/hooks/useSlashMenu';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';

const builtin = (id: string) => BUILTIN_ACTIONS.find(action => action.id === id)!;

describe('slash menu search names', () => {
    it('finds an action by the short title its home button shows', () => {
        expect(searchNames(builtin('builtin-color-code'))).toContain('annotate');
        expect(searchNames(builtin('builtin-research-table'))).toContain('compare papers');
    });

    it('still finds it by its title and /command', () => {
        expect(searchNames(builtin('builtin-color-code'))).toEqual(expect.arrayContaining(['color-code this paper', 'color-code']));
    });
});
