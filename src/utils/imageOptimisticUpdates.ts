import type { AIImage, SortOption } from '../types';

const compareValues = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/** The order the gallery query sorts by (`useImagesQuery`, `searchImages`), pins aside. An image's id is its path. */
const compareBySort = (sortOption: SortOption) => {
    const [field, direction] = sortOption.split('_');
    const sign = direction === 'asc' ? 1 : -1;
    return (a: AIImage, b: AIImage): number => {
        let order = 0;
        if (field === 'size') order = compareValues(a.fileSize ?? 0, b.fileSize ?? 0);
        else if (field === 'date') order = compareValues(a.displayTimestamp ?? a.timestamp, b.displayTimestamp ?? b.timestamp);
        return sign * (order || compareValues(a.id, b.id));
    };
};

/** Puts `moved` at their sorted places in `images`, which keep the order they have. */
const insertSorted = (images: AIImage[], moved: AIImage[], compare: (a: AIImage, b: AIImage) => number): AIImage[] => {
    const waiting = [...moved].sort(compare);
    const result: AIImage[] = [];
    let next = 0;
    for (const image of images) {
        while (next < waiting.length && compare(waiting[next], image) < 0) result.push(waiting[next++]);
        result.push(image);
    }
    return [...result, ...waiting.slice(next)];
};

/**
 * The list after a pin change. With `pinnedFirstSort`, the sort of a view that shows pinned images first,
 * the images whose pin changed move to their place in the other group and the rest stay in order.
 */
export const applyOptimisticPinOrder = (
    images: readonly AIImage[],
    ids: Iterable<string>,
    isPinned: boolean,
    pinnedFirstSort: SortOption | null
): AIImage[] => {
    const idSet = new Set(ids);
    const updated = images.map((image) => (idSet.has(image.id) ? { ...image, isPinned } : image));

    if (!pinnedFirstSort) return updated;

    const isMoved = (_: AIImage, index: number) => !!images[index].isPinned !== !!updated[index].isPinned;
    const moved = updated.filter(isMoved);
    const staying = updated.filter((image, index) => !isMoved(image, index));
    const group = (pinned: boolean) => {
        const members = staying.filter((image) => !!image.isPinned === pinned);
        return pinned === isPinned ? insertSorted(members, moved, compareBySort(pinnedFirstSort)) : members;
    };
    return [...group(true), ...group(false)];
};
