import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { hasCreditPlanAtom, profileProjectionAtom } from '../../../react/atoms/profile';

describe('hasCreditPlanAtom', () => {
    // A canceled plan stays `active` until its period ends; `canceled` means it is over.
    it.each([
        ['active', true], ['past_due', true], ['canceled', false], ['none', false], [undefined, false],
    ])('treats a plan that is %s as current: %s', (credit_plan_status, expected) => {
        const store = createStore();
        store.set(profileProjectionAtom as never, { credit_plan_status } as never);
        expect(store.get(hasCreditPlanAtom)).toBe(expected);
    });
});
