import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../react/utils/annotationUtils', () => ({}));

import { applyRotationToBoundingBox } from '../../../react/utils/pdfUtils';

// An unrotated 600 x 800 page and a box in its lower-left area.
const WIDTH = 600;
const HEIGHT = 800;
const box = { l: 50, b: 100, r: 250, t: 130, coord_origin: 'b' } as never;

describe('applyRotationToBoundingBox', () => {
    // PDF.js reports the page as displayed, so 90 and 270 swap width and height.
    it.each([
        [0, WIDTH, HEIGHT, { l: 50, b: 100, r: 250, t: 130 }],
        [90, HEIGHT, WIDTH, { l: 670, b: 50, r: 700, t: 250 }],
        [180, WIDTH, HEIGHT, { l: 350, b: 670, r: 550, t: 700 }],
        [270, HEIGHT, WIDTH, { l: 100, b: 350, r: 130, t: 550 }],
        [-90, HEIGHT, WIDTH, { l: 100, b: 350, r: 130, t: 550 }],
    ])('moves the box with a page rotated by %i degrees', (rotation, width, height, expected) => {
        expect(applyRotationToBoundingBox(box, rotation, width, height)).toMatchObject(expected);
    });
});
