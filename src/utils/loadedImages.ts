import { useLayoutEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { AIImage } from '../types';
import { pendingImageFieldChange } from './imageFieldWrites';
import { removeImagesFromQueryCaches, updateImagesQueryCaches } from './imageQueryCache';
import { changeImages, recordChanges, recordForRunningReads, type ImageChange, type ListChange } from './runningReads';

/** A view that keeps its own copies of images while it is open. */
export interface LoadedImageHolder {
    find: (id: string) => AIImage | undefined;
    /** Applies `change` to every copy the view holds. `change` returns the same object for an image it leaves alone. */
    update: (change: ImageChange) => void;
    /** Drops every copy the view holds of images that left the library. */
    remove: (ids: ReadonlySet<string>) => void;
}

// In lookup order: what Maintenance shows comes from its own lists, and the viewer prefers the gallery's
// row over the one it was opened with.
const VIEWS = ['maintenance', 'gallery', 'viewer'] as const;
type LoadedImageView = (typeof VIEWS)[number];

const holders = new Map<LoadedImageView, LoadedImageHolder>();

/** Registers a view until the returned function is called. */
export const registerLoadedImages = (view: LoadedImageView, holder: LoadedImageHolder): (() => void) => {
    holders.set(view, holder);
    return () => {
        if (holders.get(view) === holder) holders.delete(view);
    };
};

/** Registers a view while the calling component is mounted, always with the holder of its latest render. */
export const useLoadedImages = (view: LoadedImageView, holder: LoadedImageHolder): void => {
    const latest = useRef(holder);
    useLayoutEffect(() => {
        latest.current = holder;
    });
    useLayoutEffect(
        () =>
            registerLoadedImages(view, {
                find: (id) => latest.current.find(id),
                update: (change) => latest.current.update(change),
                remove: (ids) => latest.current.remove(ids),
            }),
        [view]
    );
};

/**
 * Reads images from the database for an open view. `applyTo` puts the changes made on screen while the
 * read ran, and those still being saved when it started, on the images it returned.
 */
export const readWithChanges = async <T>(read: () => Promise<T>, applyTo: (result: T, change: ListChange) => T): Promise<T> => {
    const changes = recordChanges(pendingImageFieldChange());
    try {
        return applyTo(await read(), changes.apply);
    } finally {
        changes.stop();
    }
};

/** `readWithChanges` for a read that returns one list. */
export const readImagesWithChanges = (read: () => Promise<AIImage[]>): Promise<AIImage[]> =>
    readWithChanges(read, (images, change) => change(images));

/**
 * The image as an open view shows it, or undefined when no view holds it. The views' copies can differ, as a
 * list row holds less than the full record: `matches` skips the copies it returns false for.
 */
export const findLoadedImage = (id: string, matches: (image: AIImage) => boolean = () => true): AIImage | undefined => {
    for (const view of VIEWS) {
        const image = holders.get(view)?.find(id);
        if (image && matches(image)) return image;
    }
    return undefined;
};

/** `change` for one image, leaving the others alone. */
export const onlyImage =
    (id: string, change: ImageChange): ImageChange =>
    (image) =>
        image.id === id ? change(image) : image;

/**
 * Changes images in every open view. Return only the changed fields on top of the given image: each
 * view passes its own copy, and another action may have changed the other fields meanwhile.
 */
export const updateLoadedImages = (change: ImageChange): void => {
    holders.forEach((holder) => holder.update(change));
    recordForRunningReads((images) => changeImages(images, change));
};

/** `updateLoadedImages` for one image. */
export const updateLoadedImage = (id: string, change: ImageChange): void => updateLoadedImages(onlyImage(id, change));

/**
 * `updateLoadedImages` for what `beginImageFieldWrite` records: showing the new value, and putting the old
 * one back. A running read takes the write itself, and only if it does not fail: the value put back can be
 * older than what the read finds.
 */
export const showImageFieldWrite = (change: ImageChange): void => {
    holders.forEach((holder) => holder.update(change));
};

/** Takes images that left the library out of every open view. */
export const removeLoadedImages = (ids: Iterable<string>): void => {
    const removedIds = new Set(ids);
    if (removedIds.size === 0) return;
    holders.forEach((holder) => holder.remove(removedIds));
    recordForRunningReads((images) => withoutImages(images, removedIds));
};

/** The list without the images in `ids`; the same list when it holds none of them. */
export const withoutImages = (images: AIImage[], ids: ReadonlySet<string>): AIImage[] =>
    images.some((image) => ids.has(image.id)) ? images.filter((image) => !ids.has(image.id)) : images;

/**
 * The gallery's list together with the saved pages it is refilled from: a change made only to the list
 * would disappear at the next refill (#672).
 */
export const galleryImageHolder = (
    queryClient: QueryClient,
    getImages: () => AIImage[],
    setImages: (update: (previous: AIImage[]) => AIImage[]) => void
): LoadedImageHolder => ({
    find: (id) => getImages().find((image) => image.id === id),
    update: (change) => {
        setImages((previous) => changeImages(previous, change));
        updateImagesQueryCaches(queryClient, change);
    },
    remove: (ids) => {
        setImages((previous) => withoutImages(previous, ids));
        removeImagesFromQueryCaches(queryClient, ids);
    },
});
