import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIImage, AppSettings } from '../../types';
import { saveMetadataEdit } from '../../services/metadataEdits';
import { createDefaultFilters } from '../../utils/filterState';
import { beginImageFieldWrite } from '../../utils/imageFieldWrites';
import { cancelFirstLoads } from '../../utils/imageQueryCache';
import { galleryImageHolder, registerLoadedImages, removeLoadedImages, updateLoadedImage } from '../../utils/loadedImages';
import { countRunningReadsForTests } from '../../utils/runningReads';
import { useImagesQuery } from '../useImagesQuery';

const mocks = vi.hoisted(() => ({ searchImages: vi.fn(), countImages: vi.fn(), updateImageMetadataFields: vi.fn() }));

vi.mock('../../services/runtime', () => ({ isBrowserMockMode: () => false }));
vi.mock('../../services/db/searchRepo', () => ({
    searchImages: mocks.searchImages,
    countImages: mocks.countImages,
    countGlobalImages: vi.fn().mockResolvedValue(0),
}));
vi.mock('../../services/db/imageRepo', () => ({
    getImagesByIds: vi.fn(),
    revertImageMetadata: vi.fn(),
    updateImageMetadataFields: mocks.updateImageMetadataFields,
}));

const PAGE_SIZE = 1000;
const settings = { maskingMode: 'blur', maskedKeywords: [], promptMaskingEnabled: false } as unknown as AppSettings;

const image = (id: string, overrides: Partial<AIImage> = {}): AIImage =>
    ({
        id,
        filename: `${id}.png`,
        timestamp: 1,
        isFavorite: false,
        isPinned: false,
        metadata: { positivePrompt: 'old prompt' },
        ...overrides,
    }) as AIImage;

const fullPage = (prefix: string): AIImage[] => Array.from({ length: PAGE_SIZE }, (_, index) => image(`${prefix}${index}`));

/** Reads that end when the test says so, in the order they were started. */
const heldReads = () => {
    const reads: { resolve: (images: AIImage[]) => void; reject: (error: Error) => void }[] = [];
    mocks.searchImages.mockImplementation(() => new Promise<AIImage[]>((resolve, reject) => reads.push({ resolve, reject })));
    return {
        end: async (index: number, images: AIImage[]) => {
            await waitFor(() => expect(reads.length).toBeGreaterThan(index));
            await act(async () => reads[index].resolve(images));
        },
        fail: async (index: number) => {
            await waitFor(() => expect(reads.length).toBeGreaterThan(index));
            await act(async () => reads[index].reject(new Error('database is locked')));
        },
        started: (count: number) => waitFor(() => expect(reads).toHaveLength(count)),
    };
};

// What the user changes while images load must stay on screen: the read may have started before the
// change reached the database, and its result replaces what is shown (#679).
describe('useImagesQuery: changes made while images load', () => {
    let queryClient: QueryClient;
    let closeGallery: () => void;

    beforeEach(() => {
        mocks.searchImages.mockReset();
        mocks.countImages.mockReset().mockResolvedValue(0);
        mocks.updateImageMetadataFields.mockReset();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        closeGallery = registerLoadedImages(
            'gallery',
            galleryImageHolder(
                queryClient,
                () => [],
                () => {}
            )
        );
    });

    afterEach(() => {
        closeGallery();
        queryClient.clear();
        vi.restoreAllMocks();
    });

    const openGallery = (collectionId: string | null = null) => {
        const filters = createDefaultFilters({ collectionId });
        const { result, unmount } = renderHook(
            () => useImagesQuery({ filters, sortOption: 'date_desc', settings, privacyEnabled: false, allCollections: [] }),
            { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> }
        );
        const shown = () => result.current.data?.pages.flatMap((page) => page.images) ?? [];
        return { result, shown, close: unmount, find: (id: string) => shown().find((item) => item.id === id) };
    };

    const reload = () => act(async () => void queryClient.invalidateQueries({ queryKey: ['images'] }));

    it('keeps a favorite set during the first load', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        await reads.started(1);

        updateLoadedImage('a', (current) => ({ ...current, isFavorite: true }));
        await reads.end(0, [image('a'), image('b')]);

        await waitFor(() => expect(gallery.find('a')?.isFavorite).toBe(true));
        expect(gallery.find('b')?.isFavorite).toBe(false);
    });

    it('keeps an edit to an image whose page was already read when the other pages still load', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        const [first, second] = [fullPage('a'), [image('b0')]];
        await reads.end(0, first);
        await act(async () => void gallery.result.current.fetchNextPage());
        await reads.end(1, second);
        await waitFor(() => expect(gallery.shown()).toHaveLength(PAGE_SIZE + 1));

        await reload();
        await reads.end(2, first);
        await reads.started(4);
        updateLoadedImage('a0', (current) => ({ ...current, notes: 'edited' }));
        await reads.end(3, second);

        await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
        expect(gallery.find('a0')?.notes).toBe('edited');
    });

    it('keeps an edit to a loaded image while more images load', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, fullPage('a'));
        await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));

        await act(async () => void gallery.result.current.fetchNextPage());
        await reads.started(2);
        act(() => updateLoadedImage('a0', (current) => ({ ...current, notes: 'edited' })));
        await reads.end(1, [image('b0')]);

        await waitFor(() => expect(gallery.find('b0')).toBeDefined());
        expect(gallery.find('a0')?.notes).toBe('edited');
    });

    it('keeps an edit made before loading more failed once and was tried again', async () => {
        queryClient.setDefaultOptions({ queries: { retry: 1, retryDelay: 1 } });
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, fullPage('a'));
        await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));

        await act(async () => void gallery.result.current.fetchNextPage());
        await reads.started(2);
        act(() => updateLoadedImage('a0', (current) => ({ ...current, notes: 'edited' })));
        await reads.fail(1);
        await reads.end(2, [image('b0')]);

        await waitFor(() => expect(gallery.find('b0')).toBeDefined());
        expect(gallery.find('a0')?.notes).toBe('edited');
    });

    // The second try goes on after the pages the first one read, which may have missed the change (#737).
    describe('when a refresh fails once and is tried again', () => {
        const refreshWithRetry = async (whileFirstTryRuns: () => void, betweenTries: () => void = () => {}) => {
            let tryAgain!: () => void;
            const retryStarted = new Promise<void>((resolve) => (tryAgain = resolve));
            queryClient.setDefaultOptions({ queries: { retry: 1, retryDelay: () => (tryAgain(), 20) } });
            const reads = heldReads();
            const gallery = openGallery();
            const [first, second] = [fullPage('a'), [image('b0')]];
            await reads.end(0, first);
            await act(async () => void gallery.result.current.fetchNextPage());
            await reads.end(1, second);
            await waitFor(() => expect(gallery.find('b0')).toBeDefined());

            await reload();
            await reads.end(2, first);
            await reads.started(4);
            act(whileFirstTryRuns);
            await reads.fail(3);
            await retryStarted;
            act(betweenTries);
            await reads.end(4, second);
            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
            return gallery;
        };

        it('keeps a favorite set during the first try', async () => {
            const gallery = await refreshWithRetry(() => {
                const write = beginImageFieldWrite('isFavorite', [{ id: 'a0', previous: false, next: true }]);
                write.settle();
            });
            expect(gallery.find('a0')?.isFavorite).toBe(true);
        });

        it('leaves out an image removed during the first try', async () => {
            const gallery = await refreshWithRetry(() => removeLoadedImages(['a0']));
            expect(gallery.find('a0')).toBeUndefined();
            expect(gallery.shown()).toHaveLength(PAGE_SIZE);
        });

        it('keeps an edit made between the two tries', async () => {
            const gallery = await refreshWithRetry(
                () => {},
                () => updateLoadedImage('a0', (current) => ({ ...current, notes: 'edited' }))
            );
            expect(gallery.find('a0')?.notes).toBe('edited');
        });
    });

    it('stops recording changes when a load ends, also when it fails or its view is left', async () => {
        const reads = heldReads();
        const loaded = openGallery();
        await reads.end(0, [image('a')]);
        await waitFor(() => expect(loaded.find('a')).toBeDefined());
        expect(countRunningReadsForTests()).toBe(0);

        await reload();
        await reads.started(2);
        expect(countRunningReadsForTests()).toBe(1);
        await reads.fail(1);
        await waitFor(() => expect(countRunningReadsForTests()).toBe(0));

        await reload();
        await reads.started(3);
        loaded.close();
        await waitFor(() => expect(countRunningReadsForTests()).toBe(0));
    });

    it('keeps a prompt edit that was still being saved when the load started', async () => {
        let endSave!: () => void;
        mocks.updateImageMetadataFields.mockReturnValue(new Promise<void>((resolve) => (endSave = resolve)));
        const reads = heldReads();
        const saved = saveMetadataEdit(image('a'), 'positivePrompt', vi.fn(), {
            updates: { positivePrompt: 'new prompt' },
            sourceFields: ['positivePrompt'],
            failedMessage: 'Failed',
        });

        const gallery = openGallery();
        await reads.started(1);
        endSave();
        await saved;
        await reads.end(0, [image('a')]);

        await waitFor(() => expect(gallery.find('a')).toBeDefined());
        expect(gallery.find('a')?.metadata.positivePrompt).toBe('new prompt');
        expect(gallery.find('a')?.metadata.fieldSources).toEqual({ positivePrompt: 'user_override' });
        expect(gallery.find('a')?.originalMetadata?.positivePrompt).toBe('old prompt');
    });

    it('shows the saved prompt again when the save fails during the load', async () => {
        let failSave!: (error: Error) => void;
        mocks.updateImageMetadataFields.mockReturnValue(new Promise<void>((_, reject) => (failSave = reject)));
        const reads = heldReads();
        const saved = saveMetadataEdit(image('a'), 'positivePrompt', vi.fn(), {
            updates: { positivePrompt: 'new prompt' },
            sourceFields: ['positivePrompt'],
            failedMessage: 'Failed',
        });

        const gallery = openGallery();
        await reads.started(1);
        failSave(new Error('database is locked'));
        await saved;
        await reads.end(0, [image('a')]);

        await waitFor(() => expect(gallery.find('a')).toBeDefined());
        expect(gallery.find('a')?.metadata).toEqual({ positivePrompt: 'old prompt' });
    });

    // The value from before the edit can be older than what a sync wrote meanwhile (#711).
    it('shows the synced prompt when an edit made during the reload is not saved', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, [image('a')]);
        await waitFor(() => expect(gallery.find('a')).toBeDefined());

        await reload();
        await reads.started(2);
        mocks.updateImageMetadataFields.mockRejectedValue(new Error('database is locked'));
        await act(async () => {
            await saveMetadataEdit(image('a'), 'positivePrompt', vi.fn(), {
                updates: { positivePrompt: 'new prompt' },
                sourceFields: ['positivePrompt'],
                failedMessage: 'Failed',
            });
        });
        expect(gallery.find('a')?.metadata.positivePrompt).toBe('old prompt');
        await reads.end(1, [image('a', { metadata: { positivePrompt: 'synced prompt' } as AIImage['metadata'] })]);

        await waitFor(() => expect(gallery.find('a')?.metadata).toEqual({ positivePrompt: 'synced prompt' }));
    });

    // Leaving the view cancels its reload. Its images are then still the old ones, also after a change to them.
    it('reloads a view that was left during its reload when it opens again', async () => {
        queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 5 * 60 * 1000 } });
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, [image('a')]);
        await waitFor(() => expect(gallery.find('a')).toBeDefined());

        await reload();
        await reads.started(2);
        act(() => updateLoadedImage('a', (current) => ({ ...current, isMissing: true })));
        gallery.close();

        const reopened = openGallery();
        await reads.started(3);
        await reads.end(2, [image('synced'), image('a')]);
        await waitFor(() => expect(reopened.find('synced')).toBeDefined());
    });

    // A first load goes on when a reload is asked for, and loading more cancels a running reload. The end of
    // either clears the outdated mark, although what was read can be older than the change (#739, #740).
    describe('when a reload is asked for that the running load cannot answer', () => {
        const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

        /** A gallery with one full page, whose reload is still running. */
        const reloading = async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.end(0, fullPage('a'));
            await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));
            await reload();
            await reads.started(2);
            return { reads, gallery };
        };

        it('reads a view once more after its first load, however many changes were saved', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.started(1);
            await reload();
            await reload();

            await reads.end(0, [image('a')]);
            await reads.end(1, [image('imported'), image('a')]);

            await waitFor(() => expect(gallery.find('imported')).toBeDefined());
            await settled();
            await reads.started(2);
        });

        it("replaces a collection's first load by a reload when an image leaves the collection", async () => {
            const reads = heldReads();
            const gallery = openGallery('collection-a');
            await reads.started(1);
            await act(async () => {
                await cancelFirstLoads(queryClient, 'collection-a');
                void queryClient.invalidateQueries({ queryKey: ['images'] });
            });
            await reads.started(2);

            await reads.end(0, [image('left'), image('a')]);
            expect(gallery.find('left')).toBeUndefined();
            await reads.end(1, [image('a')]);

            await waitFor(() => expect(gallery.shown().map(({ id }) => id)).toEqual(['a']));
            await settled();
            await reads.started(2);
        });

        it('leaves the first load of other views alone when an image leaves a collection', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.started(1);
            await act(async () => cancelFirstLoads(queryClient, 'collection-a'));

            await reads.end(0, [image('left')]);

            await waitFor(() => expect(gallery.find('left')).toBeDefined());
            await reads.started(1);
        });

        it('counts the images of a view again after its first count', async () => {
            let endCount!: (count: number) => void;
            mocks.countImages.mockReturnValueOnce(new Promise<number>((resolve) => (endCount = resolve))).mockResolvedValueOnce(6);
            heldReads();
            const gallery = openGallery();
            await waitFor(() => expect(mocks.countImages).toHaveBeenCalledOnce());
            await reload();

            await act(async () => endCount(5));

            await waitFor(() => expect(gallery.result.current.counts?.totalCount).toBe(6));
        });

        it('reads a view once when the reload was asked for before its load started', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.fail(0);
            await waitFor(() => expect(gallery.result.current.isError).toBe(true));

            await reload();
            await reads.end(1, [image('a')]);

            await waitFor(() => expect(gallery.find('a')).toBeDefined());
            await settled();
            await reads.started(2);
        });

        it('reloads after loading more cancelled the reload', async () => {
            const { reads, gallery } = await reloading();

            await act(async () => void gallery.result.current.fetchNextPage());
            await reads.end(2, [image('b0')]);
            await waitFor(() => expect(gallery.find('b0')).toBeDefined());
            await reads.end(3, [image('imported'), ...fullPage('a').slice(1)]);
            await reads.end(4, [image('b0')]);

            await waitFor(() => expect(gallery.find('imported')).toBeDefined());
            await settled();
            await reads.started(5);
        });

        it('reloads after loading more when the reload had failed', async () => {
            const { reads, gallery } = await reloading();
            await reads.fail(1);
            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));

            await act(async () => void gallery.result.current.fetchNextPage());
            await reads.end(2, [image('b0')]);

            await reads.started(4);
        });

        it('reloads after loading more in a view that was left during its reload', async () => {
            queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 5 * 60 * 1000 } });
            const { reads, gallery } = await reloading();
            act(() => updateLoadedImage('a0', (current) => ({ ...current, isMissing: true })));
            gallery.close();
            const reopened = openGallery();
            await reads.started(3);

            await act(async () => void reopened.result.current.fetchNextPage());
            await reads.end(3, [image('b0')]);

            await reads.started(5);
        });

        it('does not reload after loading more in an up-to-date view', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.end(0, fullPage('a'));
            await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));

            await act(async () => void gallery.result.current.fetchNextPage());
            await reads.end(1, [image('b0')]);

            await waitFor(() => expect(gallery.find('b0')).toBeDefined());
            await settled();
            await reads.started(2);
        });

        it('reads nothing more when the first load fails', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.started(1);
            await reload();

            await reads.fail(0);

            await waitFor(() => expect(gallery.result.current.isError).toBe(true));
            await settled();
            await reads.started(1);
        });

        it('reads nothing more when the view is left during its first load', async () => {
            const reads = heldReads();
            const gallery = openGallery();
            await reads.started(1);
            await reload();
            gallery.close();

            await reads.end(0, [image('a')]);

            await settled();
            await reads.started(1);
        });

        it('reads nothing more when the view is left while it loads more', async () => {
            const { reads, gallery } = await reloading();
            await act(async () => void gallery.result.current.fetchNextPage());
            await reads.started(3);
            gallery.close();

            await reads.end(2, [image('b0')]);

            await settled();
            await reads.started(3);
        });
    });

    it('stops reading the pages of a view that was left', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, fullPage('a'));
        await act(async () => void gallery.result.current.fetchNextPage());
        await reads.end(1, [image('b0')]);
        await waitFor(() => expect(gallery.find('b0')).toBeDefined());

        await reload();
        await reads.started(3);
        gallery.close();
        await reads.end(2, fullPage('a'));

        await reads.started(3);
    });

    it('can still load more after every image of the last page was removed', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        const page = fullPage('a');
        await reads.end(0, page);
        await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));

        act(() => removeLoadedImages(page.map(({ id }) => id)));

        await waitFor(() => expect(gallery.shown()).toEqual([]));
        expect(gallery.result.current.hasNextPage).toBe(true);
    });

    it('leaves out an image removed during the load, and can still load more', async () => {
        const reads = heldReads();
        const gallery = openGallery();
        await reads.started(1);

        removeLoadedImages(['a0']);
        await reads.end(0, fullPage('a'));

        await waitFor(() => expect(gallery.shown()).toHaveLength(PAGE_SIZE - 1));
        expect(gallery.find('a0')).toBeUndefined();
        // One image short of a page does not mean the library ends here.
        expect(gallery.result.current.hasNextPage).toBe(true);
    });

    it('moves an image pinned during a collection load to the pinned ones', async () => {
        const reads = heldReads();
        const gallery = openGallery('collection-1');
        await reads.started(1);

        updateLoadedImage('c', (current) => ({ ...current, isPinned: true }));
        await reads.end(0, [image('a', { isPinned: true }), image('b'), image('c')]);

        await waitFor(() => expect(gallery.shown().map(({ id }) => id)).toEqual(['a', 'c', 'b']));
    });

    // An unpinned image waits at the end of the loaded ones, and is read again with the page it belongs to.
    it('shows an image pinned again while its page loads once, with the pinned ones', async () => {
        const reads = heldReads();
        const gallery = openGallery('collection-1');
        await reads.end(0, fullPage('a'));
        await waitFor(() => expect(gallery.result.current.hasNextPage).toBe(true));

        await act(async () => void gallery.result.current.fetchNextPage());
        await reads.started(2);
        const waiting = `a${PAGE_SIZE - 1}`;
        act(() => updateLoadedImage(waiting, (current) => ({ ...current, isPinned: true })));
        await reads.end(1, [image('b0'), image(waiting), image('b1')]);

        await waitFor(() => expect(gallery.find('b1')).toBeDefined());
        expect(gallery.shown()[0].id).toBe(waiting);
        expect(gallery.shown().filter(({ id }) => id === waiting)).toHaveLength(1);
        expect(gallery.shown()).toHaveLength(PAGE_SIZE + 2);
    });

    it('takes the database value once a change was saved before the load started', async () => {
        const write = beginImageFieldWrite('isFavorite', [{ id: 'a', previous: false, next: true }]);
        write.settle();
        const reads = heldReads();
        const gallery = openGallery();
        await reads.end(0, [image('a', { isFavorite: false })]);

        await waitFor(() => expect(gallery.find('a')?.isFavorite).toBe(false));
    });
});
