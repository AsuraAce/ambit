import { useLayoutEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { AIImage } from '../types';
import { pendingImageFieldChange } from './imageFieldWrites';
import { removeImagesFromQueryCaches, updateImagesQueryCaches } from './imageQueryCache';

type ImageChange = (image: AIImage) => AIImage;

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

/** A change to a list; returns the same list when it changes nothing. */
type ListChange = (images: AIImage[]) => AIImage[];

// What changed since each running read started. The read may have missed it in the database, and its
// result replaces the copies the change was made to (#679).
const runningReads = new Set<ListChange[]>();

const recordForRunningReads = (change: ListChange): void => {
    runningReads.forEach((changes) => changes.push(change));
};

/**
 * Reads images from the database for an open view. `applyTo` puts the changes made on screen while the
 * read ran, and those still being saved when it started, on the images it returned.
 */
export const readWithChanges = async <T>(read: () => Promise<T>, applyTo: (result: T, change: ListChange) => T): Promise<T> => {
    const pendingChange = pendingImageFieldChange();
    const changes: ListChange[] = [(images) => changeImages(images, pendingChange)];
    runningReads.add(changes);
    try {
        const result = await read();
        return applyTo(result, (images) => changes.reduce((current, change) => change(current), images));
    } finally {
        runningReads.delete(changes);
    }
};

/** `readWithChanges` for a read that returns one list. */
export const readImagesWithChanges = (read: () => Promise<AIImage[]>): Promise<AIImage[]> =>
    readWithChanges(read, (images, change) => change(images));

/** The image as an open view shows it, or undefined when no view holds it. */
export const findLoadedImage = (id: string): AIImage | undefined => {
    for (const view of VIEWS) {
        const image = holders.get(view)?.find(id);
        if (image) return image;
    }
    return undefined;
};

/**
 * Changes images in every open view. Return only the changed fields on top of the given image: each
 * view passes its own copy, and another action may have changed the other fields meanwhile.
 */
export const updateLoadedImages = (change: ImageChange): void => {
    holders.forEach((holder) => holder.update(change));
    recordForRunningReads((images) => changeImages(images, change));
};

/** `updateLoadedImages` for one image. */
export const updateLoadedImage = (id: string, change: ImageChange): void => {
    updateLoadedImages((image) => (image.id === id ? change(image) : image));
};

/** Takes images that left the library out of every open view. */
export const removeLoadedImages = (ids: Iterable<string>): void => {
    const removedIds = new Set(ids);
    if (removedIds.size === 0) return;
    holders.forEach((holder) => holder.remove(removedIds));
    recordForRunningReads((images) => withoutImages(images, removedIds));
};

/** Applies `change` to a list; returns the same list when no image in it changed. */
export const changeImages = (images: AIImage[], change: ImageChange): AIImage[] => {
    const next = images.map(change);
    return next.some((image, index) => image !== images[index]) ? next : images;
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
