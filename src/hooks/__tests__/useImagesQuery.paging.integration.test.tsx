import * as React from 'react';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, SortOption } from '../../types';
import { getImageFieldsLight } from '../../services/db/repoUtils';
import { createDefaultFilters } from '../../utils/filterState';
import { applyOptimisticPinOrder } from '../../utils/imageOptimisticUpdates';
import { invalidateOtherPinViews, updateImagesQueryCaches } from '../../utils/imageQueryCache';
import { beginImageFieldWrite } from '../../utils/imageFieldWrites';
import { galleryImageHolder, onlyImage, registerLoadedImages, removeLoadedImages, showImageFieldWrite } from '../../utils/loadedImages';
import { useImagesQuery } from '../useImagesQuery';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../services/db/connection', () => ({ getDb: mocks.getDb, dbMutex: {} }));
vi.mock('../../services/runtime', () => ({ isBrowserMockMode: () => false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));

const PAGE_SIZE = 1000;
const TOTAL = 2 * PAGE_SIZE + 100;
const COLLECTION = 'collection-1';
const settings = { maskingMode: 'blur', maskedKeywords: [], promptMaskingEnabled: false } as unknown as AppSettings;

const imageColumns = [
    ...new Set([
        ...getImageFieldsLight('')
            .split(',')
            .map((column) => column.trim())
            .filter(Boolean),
        'invoke_scope_hidden',
        'is_invoke_asset_gen',
    ]),
];

// Seven folders that hold the same file names, so a file name alone never says where an image belongs.
const paths = Array.from(
    { length: TOTAL },
    (_, index) => `D:/Images/folder-${index % 7}/${String(Math.floor(index / 7)).padStart(4, '0')}.png`
);
const byPath = [...paths].sort();

// Each page must continue exactly where the last one ended: every image once, in the order of the sort.
describe('gallery paging over SQLite', () => {
    let db: DatabaseSync;
    let queryClient: QueryClient;
    let closeGallery: () => void;

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE images (${imageColumns.join(', ')});
            CREATE VIEW scoped_images AS SELECT * FROM images;
            CREATE VIEW scoped_count_images AS SELECT * FROM images;
            CREATE TABLE scoped_collections (id TEXT);
            CREATE TABLE collection_images (collection_id TEXT, image_id TEXT);
            INSERT INTO scoped_collections VALUES ('${COLLECTION}');
            BEGIN;
        `);
        const insertImage = db.prepare(
            `INSERT INTO images (id, path, timestamp, display_timestamp, file_size, is_pinned, invoke_scope_hidden, is_deleted, media_type, source_kind)
             VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'image', 'generated')`
        );
        const insertMember = db.prepare('INSERT INTO collection_images VALUES (?, ?)');
        paths.forEach((path, index) => {
            // Three images share each time and size, so the tie-break decides at the page ends too.
            const value = Math.floor(index / 3);
            insertImage.run(path, path, value, value, value);
            insertMember.run(COLLECTION, path);
        });
        db.exec('COMMIT');
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params),
        });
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
        db.close();
        vi.restoreAllMocks();
    });

    const pin = (path: string, isPinned: number) => db.prepare('UPDATE images SET is_pinned = ? WHERE id = ?').run(isPinned, path);

    const openGallery = async (sortOption: SortOption, collectionId: string | null = null, favoritesOnly = false) => {
        const filters = createDefaultFilters({ collectionId, favoritesOnly });
        const { result } = renderHook(() => useImagesQuery({ filters, sortOption, settings, privacyEnabled: false, allCollections: [] }), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
        });
        await waitFor(() => expect(result.current.isSuccess).toBe(true));
        const images = () => result.current.data?.pages.flatMap((page) => page.images) ?? [];
        const loadAll = async () => {
            // One read more than the images need, so a cursor that repeats itself fails instead of looping.
            for (let reads = 0; reads < 4 && result.current.hasNextPage; reads += 1) {
                await act(async () => void (await result.current.fetchNextPage()));
            }
        };
        return { result, images, shown: () => images().map(({ id }) => id), loadAll };
    };

    it.each([null, COLLECTION])('shows every image once, sorted by path, in view %s', async (collectionId) => {
        const ascending = await openGallery('name_asc', collectionId);
        await ascending.loadAll();
        expect(ascending.shown()).toEqual(byPath);

        const descending = await openGallery('name_desc', collectionId);
        await descending.loadAll();
        expect(descending.shown()).toEqual([...byPath].reverse());
    });

    it.each(['date_asc', 'date_desc', 'size_asc', 'size_desc'] as const)('shows every image once sorted by %s', async (sortOption) => {
        const gallery = await openGallery(sortOption);
        await gallery.loadAll();
        expect(gallery.shown()).toHaveLength(TOTAL);
        expect(new Set(gallery.shown()).size).toBe(TOTAL);
    });

    it('skips no image after an image from further down is unpinned (#734)', async () => {
        const late = paths[TOTAL - 1500];
        pin(late, 1);
        const gallery = await openGallery('date_desc', COLLECTION);
        expect(gallery.shown()[0]).toBe(late);

        // What the unpin action does: it changes the image on screen and moves it to its sorted place.
        pin(late, 0);
        const previousOrder = gallery.images();
        act(() =>
            updateImagesQueryCaches(queryClient, (image) => (image.id === late ? { ...image, isPinned: false } : image), {
                previousOrder,
                nextOrder: applyOptimisticPinOrder(previousOrder, [late], false, 'date_desc'),
                reorderQueryKey: gallery.result.current.queryKey,
            })
        );
        await waitFor(() => expect(gallery.shown().at(-1)).toBe(late));
        await gallery.loadAll();

        const newestFirst = (db.prepare('SELECT id FROM images ORDER BY display_timestamp DESC, id DESC').all() as { id: string }[]).map(
            ({ id }) => id
        );
        expect(gallery.shown()).toEqual(newestFirst);
    });

    it('continues after the last image read when that image was removed', async () => {
        const gallery = await openGallery('name_asc');
        const lastRead = byPath.slice(0, PAGE_SIZE);
        db.exec(`UPDATE images SET is_deleted = 1 WHERE id IN (${lastRead.map((path) => `'${path}'`).join(',')})`);
        act(() => removeLoadedImages(lastRead));
        await waitFor(() => expect(gallery.shown()).toEqual([]));

        await gallery.loadAll();

        expect(gallery.shown()).toEqual(byPath.slice(PAGE_SIZE));
    });

    // A refresh reads the loaded pages one after another, so a pin can be saved between two of them (#737).
    describe('when a pin is saved after the first page of a refresh was read', () => {
        const newestFirst = [...paths.entries()]
            .sort(([a, left], [b, right]) => Math.floor(b / 3) - Math.floor(a / 3) || (left < right ? 1 : -1))
            .map(([, path]) => path);

        const savePin = (path: string, isPinned: boolean) => {
            const write = beginImageFieldWrite('isPinned', [{ id: path, previous: !isPinned, next: isPinned }]);
            showImageFieldWrite(onlyImage(path, (image) => ({ ...image, isPinned })));
            pin(path, isPinned ? 1 : 0);
            write.settle();
        };

        // The first load has no shown images to compare with, so the view is read again after it (#739).
        it('shows an image that was pinned while the collection loaded for the first time', async () => {
            const pinned = newestFirst[1500];
            let saved = false;
            mocks.getDb.mockResolvedValue({
                select: async (sql: string, params: SQLInputValue[] = []) => {
                    const rows = db.prepare(sql).all(...params);
                    if (!saved && sql.includes(`LIMIT ${PAGE_SIZE}`)) {
                        saved = true;
                        savePin(pinned, true);
                        void invalidateOtherPinViews(queryClient, ['images', createDefaultFilters()]);
                    }
                    return rows;
                },
            });

            const gallery = await openGallery('date_desc', COLLECTION);
            await waitFor(() => expect(gallery.shown()[0]).toBe(pinned));
            await gallery.loadAll();

            expect(gallery.shown()).toEqual([pinned, ...newestFirst.filter((path) => path !== pinned)]);
        });

        // Scrolling to the end of the loaded images during a reload cancels it (#740).
        it('shows an image that was pinned when more images load during the reload', async () => {
            const pinned = newestFirst[1500];
            const gallery = await openGallery('date_desc', COLLECTION);
            savePin(pinned, true);

            await act(async () => {
                void queryClient.invalidateQueries({ queryKey: ['images'] });
                await gallery.result.current.fetchNextPage();
            });
            await waitFor(() => expect(gallery.shown()[0]).toBe(pinned));
            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
            await gallery.loadAll();

            expect(gallery.shown()).toEqual([pinned, ...newestFirst.filter((path) => path !== pinned)]);
        });

        /** Refreshes three pages and saves the pin after the first one. `afterCheck` runs once a missed image was looked up. */
        const refreshAndPin = async (
            path: string,
            isPinned: boolean,
            { afterSecondPage = () => {}, afterCheck = () => {} }: { afterSecondPage?: () => void; afterCheck?: () => void } = {}
        ) => {
            let reads = 0;
            mocks.getDb.mockResolvedValue({
                select: async (sql: string, params: SQLInputValue[] = []) => {
                    const rows = db.prepare(sql).all(...params);
                    if (sql.includes(`LIMIT ${PAGE_SIZE}`)) {
                        reads += 1;
                        if (reads === 1) savePin(path, isPinned);
                        if (reads === 2) afterSecondPage();
                    } else if (sql.includes('images.id IN (')) {
                        afterCheck();
                    }
                    return rows;
                },
            });
            await act(async () => void (await queryClient.invalidateQueries({ queryKey: ['images'] })));
            expect(reads).toBe(3);
        };

        it('shows an image that was pinned', async () => {
            const gallery = await openGallery('date_desc', COLLECTION);
            await gallery.loadAll();
            const pinned = newestFirst[1500];

            await refreshAndPin(pinned, true);

            await waitFor(() => expect(gallery.shown()).toEqual([pinned, ...newestFirst.filter((path) => path !== pinned)]));
        });

        it('shows an image that was unpinned once, at its sorted place', async () => {
            const unpinned = newestFirst[1500];
            pin(unpinned, 1);
            const gallery = await openGallery('date_desc', COLLECTION);
            await gallery.loadAll();

            await refreshAndPin(unpinned, false);

            await waitFor(() => expect(gallery.shown()).toEqual(newestFirst));
        });

        it('shows an image that was pinned and unpinned again', async () => {
            const gallery = await openGallery('date_desc', COLLECTION);
            await gallery.loadAll();
            const changed = newestFirst[1500];

            await refreshAndPin(changed, true, { afterSecondPage: () => savePin(changed, false) });

            await waitFor(() => expect([...gallery.shown()].sort()).toEqual(byPath));
        });

        // A sync can take an image out of the collection while the gallery still shows it.
        it.each([true, false])('does not bring back an image that left the collection (pinned: %s)', async (isPinned) => {
            const left = newestFirst[1500];
            if (!isPinned) pin(left, 1);
            const gallery = await openGallery('date_desc', COLLECTION);
            await gallery.loadAll();
            db.prepare('DELETE FROM collection_images WHERE image_id = ?').run(left);

            await refreshAndPin(left, isPinned);

            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
            expect(gallery.shown()).toEqual(newestFirst.filter((path) => path !== left));
        });

        it('does not bring back an image that no longer matches the filters', async () => {
            db.exec('UPDATE images SET is_favorite = 1');
            const gallery = await openGallery('date_desc', COLLECTION, true);
            await gallery.loadAll();
            const unfavorited = newestFirst[1500];
            db.prepare('UPDATE images SET is_favorite = 0 WHERE id = ?').run(unfavorited);

            await refreshAndPin(unfavorited, true);

            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
            expect(gallery.shown()).toEqual(newestFirst.filter((path) => path !== unfavorited));
        });

        it('does not bring back an image that is removed while it is looked up', async () => {
            const gallery = await openGallery('date_desc', COLLECTION);
            await gallery.loadAll();
            const removed = newestFirst[1500];
            const afterCheck = vi.fn(() => removeLoadedImages([removed]));

            await refreshAndPin(removed, true, { afterCheck });

            expect(afterCheck).toHaveBeenCalledOnce();
            await waitFor(() => expect(gallery.result.current.isFetching).toBe(false));
            expect(gallery.shown()).toEqual(newestFirst.filter((path) => path !== removed));
        });
    });
});
