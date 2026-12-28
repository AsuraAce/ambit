import type { AIImage } from '../types';

export type ImageChange = (image: AIImage) => AIImage;

/** A change to a list; returns the same list when it changes nothing. */
export type ListChange = (images: AIImage[]) => AIImage[];

// What changed since each running read started. The read may have missed it in the database, and its
// result replaces the copies the change was made to (#679).
const runningReads = new Set<ListChange[]>();

export const recordForRunningReads = (change: ListChange): void => {
    runningReads.forEach((changes) => changes.push(change));
};

/** Records the changes made from now on, after `first`, until `stop`. `apply` makes them to a list, in order. */
export const recordChanges = (first: ListChange): { apply: ListChange; stop: () => void } => {
    const changes = [first];
    runningReads.add(changes);
    return {
        apply: (images) => changes.reduce((current, change) => change(current), images),
        stop: () => runningReads.delete(changes),
    };
};

/** For tests only: the number of reads that still record changes. */
export const countRunningReadsForTests = (): number => runningReads.size;

/** Applies `change` to a list; returns the same list when no image in it changed. */
export const changeImages = (images: AIImage[], change: ImageChange): AIImage[] => {
    const next = images.map(change);
    return next.some((image, index) => image !== images[index]) ? next : images;
};
