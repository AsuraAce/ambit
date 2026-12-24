import { useLayoutEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { AIImage } from '../types';
import { updateImagesQueryCaches } from './imageQueryCache';

type ImageChange = (image: AIImage) => AIImage;

/** A view that keeps its own copies of images while it is open. */
export interface LoadedImageHolder {
    find: (id: string) => AIImage | undefined;
    /** Applies `change` to every copy the view holds. `change` returns the same object for an image it leaves alone. */
    update: (change: ImageChange) => void;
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
            }),
        [view]
    );
};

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
};

/** `updateLoadedImages` for one image. */
export const updateLoadedImage = (id: string, change: ImageChange): void => {
    updateLoadedImages((image) => (image.id === id ? change(image) : image));
};

/** Applies `change` to a list; returns the same list when no image in it changed. */
export const changeImages = (images: AIImage[], change: ImageChange): AIImage[] => {
    const next = images.map(change);
    return next.some((image, index) => image !== images[index]) ? next : images;
};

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
});
