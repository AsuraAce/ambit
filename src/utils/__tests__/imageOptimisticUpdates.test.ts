import { describe, expect, it } from 'vitest';
import type { AIImage, SortOption } from '../../types';
import { applyOptimisticPinOrder } from '../imageOptimisticUpdates';

const image = (id: string, timestamp: number, isPinned = false) =>
    ({
        id,
        timestamp,
        isPinned,
    }) as AIImage;

describe('applyOptimisticPinOrder', () => {
    it('patches selected ids without reordering when pin priority is disabled', () => {
        const first = image('first', 1);
        const second = image('second', 2);

        const result = applyOptimisticPinOrder([first, second], ['second'], true, null);

        expect(result.map((item) => item.id)).toEqual(['first', 'second']);
        expect(result[0]).toBe(first);
        expect(result[1].isPinned).toBe(true);
    });

    // The gallery query sorts both groups by the chosen sort, so a reload after the pin must find the same order.
    const a = { ...image('a', 1), displayTimestamp: 30, fileSize: 2 };
    const b = { ...image('b', 2), displayTimestamp: 10, fileSize: 3 };
    const c = { ...image('c', 3), displayTimestamp: 20, fileSize: 1 };
    const sorts: [SortOption, AIImage[]][] = [
        ['date_desc', [a, c, b]],
        ['date_asc', [b, c, a]],
        ['name_asc', [a, b, c]],
        ['name_desc', [c, b, a]],
        ['size_desc', [b, a, c]],
        ['size_asc', [c, a, b]],
    ];
    const idsOf = (images: AIImage[]) => images.map((item) => item.id);

    it.each(sorts)('with %s, moves an image to the pinned group and back to its place', (sort, images) => {
        for (const { id } of images) {
            const pinned = applyOptimisticPinOrder(images, [id], true, sort);
            expect(idsOf(pinned)).toEqual([id, ...idsOf(images).filter((other) => other !== id)]);
            expect(idsOf(applyOptimisticPinOrder(pinned, [id], false, sort))).toEqual(idsOf(images));
        }
    });

    it.each(sorts)('with %s, sorts the images pinned together', (sort, images) => {
        const pinned = applyOptimisticPinOrder(images, ['c', 'a', 'b'], true, sort);
        expect(idsOf(pinned)).toEqual(idsOf(images));
    });

    it.each([
        ['date_desc', ['b', 'a']],
        ['date_asc', ['a', 'b']],
    ] as [SortOption, string[]][])('with %s, orders images of the same time by id, as the query does', (sort, order) => {
        const pinned = applyOptimisticPinOrder([image('a', 1), image('b', 1)], ['a', 'b'], true, sort);
        expect(idsOf(pinned)).toEqual(order);
    });

    it('leaves an image that already has the pin where it is', () => {
        const images = [image('older', 1, true), image('newer', 2, true), image('other', 3)];
        expect(idsOf(applyOptimisticPinOrder(images, ['older'], true, 'date_desc'))).toEqual(['older', 'newer', 'other']);
    });
});
