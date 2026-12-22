import { describe, it, expect } from 'vitest';
import { sendTargetType } from '../../../react/utils/sendTargets';

const none = { collection: false, items: false };
const collection = { collection: true, items: false };
const items = { collection: false, items: true };

describe('sendTargetType — the target an action runs on at send', () => {
    it('keeps the bound target while it is still attached', () => {
        expect(sendTargetType('collection', ['items', 'collection'], { collection: true, items: true })).toBe('collection');
        expect(sendTargetType('items', ['items', 'collection'], { collection: true, items: true })).toBe('items');
        expect(sendTargetType(undefined, ['items'], items)).toBeUndefined();
        expect(sendTargetType('global', ['items', 'global'], none)).toBe('global');
    });

    it('moves to the attached items when the collection was removed', () => {
        expect(sendTargetType('collection', ['items', 'collection'], items)).toBe('items');
        expect(sendTargetType('collection', ['attachment', 'collection'], items)).toBe('attachment');
    });

    it('moves to an attached collection when the items were removed', () => {
        expect(sendTargetType('items', ['items', 'collection'], collection)).toBe('collection');
    });

    it('runs on the topic when nothing it takes is attached and it accepts one', () => {
        expect(sendTargetType('collection', ['items', 'collection', 'global'], none)).toBe('global');
        expect(sendTargetType('items', ['items', 'global'], collection)).toBe('global');
    });

    it('moves a topic run to what was attached since', () => {
        expect(sendTargetType('global', ['items', 'collection', 'global'], collection)).toBe('collection');
        expect(sendTargetType('global', ['items', 'collection', 'global'], items)).toBe('items');
    });

    it('reads an unset target as the attached items only for an action that takes items', () => {
        expect(sendTargetType(undefined, ['collection'], { collection: true, items: true })).toBe('collection');
        expect(sendTargetType(undefined, ['collection'], items)).toBeNull();
    });

    it('picks again when the action no longer takes its bound target', () => {
        expect(sendTargetType('global', ['attachment'], none)).toBeNull();
        expect(sendTargetType('collection', ['items'], { collection: true, items: true })).toBe('items');
    });

    it('refuses when nothing it takes is attached', () => {
        expect(sendTargetType('collection', ['items', 'collection'], none)).toBeNull();
        expect(sendTargetType('items', ['items', 'attachment'], collection)).toBeNull();
        expect(sendTargetType(undefined, ['attachment'], none)).toBeNull();
    });
});
