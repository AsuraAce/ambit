import type { QueryClient } from '@tanstack/react-query';
import type { AIImage } from '../types';
import { galleryImageHolder, registerLoadedImages, withoutImages } from '../utils/loadedImages';
import { changeImages } from '../utils/runningReads';

const PAGES_KEY = ['images', { scope: 'open-views' }] as const;

/**
 * Opens Maintenance, the gallery with its saved pages, and the viewer, each with its own copies of
 * `images`. Another field (`notes`) differs per view, so a change that copies one view's image over
 * another's shows up.
 */
export const openEveryView = (queryClient: QueryClient, images: AIImage[]) => {
    const copies = (view: string) => images.map((image) => ({ ...image, notes: view }));
    const lists = { maintenance: copies('maintenance'), gallery: copies('gallery'), viewer: copies('viewer') };
    queryClient.setQueryData(PAGES_KEY, { pages: [{ images: lists.gallery }], pageParams: [undefined] });
    const closers = [
        registerLoadedImages(
            'gallery',
            galleryImageHolder(
                queryClient,
                () => lists.gallery,
                (update) => {
                    lists.gallery = update(lists.gallery) as typeof lists.gallery;
                }
            )
        ),
        ...(['maintenance', 'viewer'] as const).map((view) =>
            registerLoadedImages(view, {
                find: (id) => lists[view].find((image) => image.id === id),
                update: (change) => {
                    lists[view] = changeImages(lists[view], change) as typeof lists.viewer;
                },
                remove: (ids) => {
                    lists[view] = withoutImages(lists[view], ids) as typeof lists.viewer;
                },
            })
        ),
    ];
    return {
        /** What each view shows now. `pages` is what the gallery is refilled from at the next change (#679). */
        shown: (): Record<'maintenance' | 'gallery' | 'pages' | 'viewer', AIImage[]> => ({
            ...lists,
            pages: queryClient.getQueryData<{ pages: { images: AIImage[] }[] }>(PAGES_KEY)?.pages.flatMap((page) => page.images) ?? [],
        }),
        close: () => closers.forEach((close) => close()),
    };
};
