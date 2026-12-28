import { renderHook } from '../../test/testUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIImage, AppSettings, Collection, PaginationCursor, SortOption } from '../../types';
import { createDefaultFilters } from '../../utils/filterState';
import { useImagesQuery, type ImagesQueryKey } from '../useImagesQuery';
import { useInvokeOwnerScopeStore } from '../../stores/invokeOwnerScopeStore';

type QueryPage = { images: AIImage[]; nextCursor?: PaginationCursor };
type CountsQueryConfig = {
    queryKey: readonly unknown[];
    queryFn: () => Promise<{ totalCount: number; globalCount: number }>;
    placeholderData: (
        previousData?: { totalCount: number; globalCount: number },
        previousQuery?: { queryKey: readonly unknown[] }
    ) => { totalCount: number; globalCount: number } | undefined;
    enabled: boolean;
};
type InfiniteQueryConfig = {
    queryKey: ImagesQueryKey;
    queryFn: (context: { pageParam: PaginationCursor | undefined }) => Promise<QueryPage>;
    getNextPageParam: (lastPage: QueryPage) => PaginationCursor | undefined;
    placeholderData: (
        previousData?: { pages: QueryPage[] },
        previousQuery?: { queryKey: readonly unknown[] }
    ) => { pages: QueryPage[] } | undefined;
    enabled: boolean;
};

const mocks = vi.hoisted(() => ({
    config: undefined as unknown,
    countsConfig: undefined as unknown,
    countsResult: { status: 'pending', data: undefined, isError: false } as { status: string; data: unknown; isError: boolean },
    browserMockMode: false,
    searchBrowserMockImages: vi.fn(),
    buildSqlWhereClause: vi.fn(),
    searchImages: vi.fn(),
    countImages: vi.fn(),
    countGlobalImages: vi.fn(),
    countLibraryScopes: vi.fn(),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@tanstack/react-query')>()),
    useInfiniteQuery: (config: unknown) => {
        mocks.config = config;
        return { status: 'success', data: undefined };
    },
    useQuery: (config: unknown) => {
        mocks.countsConfig = config;
        return mocks.countsResult;
    },
}));

vi.mock('../../services/runtime', () => ({
    isBrowserMockMode: () => mocks.browserMockMode,
}));

vi.mock('../../services/browserMockData', () => ({
    searchBrowserMockImages: mocks.searchBrowserMockImages,
}));

vi.mock('../../utils/sqlHelpers', () => ({
    buildSqlWhereClause: mocks.buildSqlWhereClause,
}));

vi.mock('../../services/db/searchRepo', () => ({
    searchImages: mocks.searchImages,
    countImages: mocks.countImages,
    countGlobalImages: mocks.countGlobalImages,
    countLibraryScopes: mocks.countLibraryScopes,
}));

const settings: AppSettings = {
    hasCompletedOnboarding: true,
    theme: 'dark',
    thumbnailSize: 200,
    confirmDelete: true,
    defaultTheaterMode: false,
    monitoredFolders: [],
    promptMaskingEnabled: true,
    maskedKeywords: ['secret'],
    maskingMode: 'blur',
    enableAI: false,
};

const image = (overrides: Partial<AIImage> = {}): AIImage =>
    ({
        id: 'image-1',
        path: 'C:/images/image.png',
        filename: 'image.png',
        timestamp: 100,
        fileSize: 50,
        isPinned: false,
        ...overrides,
    }) as AIImage;

const renderImagesHook = (
    sortOption: SortOption = 'date_desc',
    collections: Collection[] = [],
    settingsLoaded = true,
    querySettings: AppSettings = settings
) =>
    renderHook(() =>
        useImagesQuery({
            filters: createDefaultFilters({ collectionId: collections[0]?.id ?? null }),
            sortOption,
            settings: querySettings,
            privacyEnabled: true,
            allCollections: collections,
            settingsLoaded,
        })
    );

/** The query as the hook set it up, called with the cancel signal React Query always passes. */
const config = (): InfiniteQueryConfig => {
    const given = mocks.config as InfiniteQueryConfig & {
        queryFn: (context: { pageParam: PaginationCursor | undefined; signal: AbortSignal }) => Promise<QueryPage>;
    };
    const { signal } = new AbortController();
    return { ...given, queryFn: (context) => given.queryFn({ ...context, signal }) };
};
const countsConfig = (): CountsQueryConfig => mocks.countsConfig as CountsQueryConfig;

describe('useImagesQuery', () => {
    it.each(['pending', 'failed'] as const)('delivers the gallery independently of %s optional scope counts', async (state) => {
        mocks.countLibraryScopes.mockImplementation(() =>
            state === 'pending' ? new Promise(() => {}) : Promise.reject(new Error('Optional counts unavailable'))
        );
        mocks.searchImages.mockResolvedValue([image()]);
        renderImagesHook();
        // Drain the immediately resolved page requests; no wall-clock timing assumption.
        let page: QueryPage | undefined;
        let failure: unknown;
        void config()
            .queryFn({ pageParam: undefined })
            .then(
                (value) => {
                    page = value;
                },
                (error) => {
                    failure = error;
                }
            );
        for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        expect(failure).toBeUndefined();
        expect(page?.images).toEqual([image()]);
        expect(mocks.countLibraryScopes).not.toHaveBeenCalled();
    });
    it('keeps the query identity when only an ordinary count becomes ready', () => {
        const row: Collection = { id: 'ordinary', name: 'Ordinary', createdAt: 1, imageIds: [], countState: 'pending' };
        renderImagesHook('date_desc', [row]);
        const pendingKey = config().queryKey;
        renderImagesHook('date_desc', [{ ...row, count: 14, countState: 'ready' }]);
        expect(config().queryKey).toEqual(pendingKey);
        expect(mocks.searchImages).not.toHaveBeenCalled();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.countsResult = { status: 'pending', data: undefined, isError: false };
        mocks.browserMockMode = false;
        mocks.buildSqlWhereClause.mockReturnValue({
            where: 'WHERE hidden = ?',
            params: [0],
            collectionId: 'collection-1',
            loraName: 'detail',
        });
        mocks.searchImages.mockResolvedValue([]);
        mocks.countImages.mockResolvedValue(7);
        mocks.countGlobalImages.mockResolvedValue(20);
        mocks.countLibraryScopes.mockResolvedValue({
            media: { all: 7, image: 7, video: 0 },
            imageKinds: { all: 7, generated: 4, photograph: 2, other: 1 },
        });
        mocks.searchBrowserMockImages.mockReturnValue({ images: [] });
        useInvokeOwnerScopeStore.getState().resetOwnerScopeState();
    });

    it('builds a smart-collection-aware query key and honors the settings gate', () => {
        const filters = createDefaultFilters({ searchQuery: 'portrait' });
        const collections = [
            {
                id: 'smart',
                name: 'Smart',
                imageIds: [],
                createdAt: 1,
                filters,
            } satisfies Collection,
        ];

        const { result } = renderImagesHook('date_desc', collections, false);

        expect(result.current.queryKey).toEqual([
            'images',
            expect.objectContaining({ collectionId: 'smart' }),
            'date_desc',
            true,
            'blur',
            ['secret'],
            JSON.stringify(filters),
            'invoke:none',
        ]);
        expect(config().enabled).toBe(false);
    });

    it('uses a null smart-filter fingerprint for regular and missing collections', () => {
        renderImagesHook('date_desc', [{ id: 'regular', name: 'Regular', imageIds: [], createdAt: 1 }]);
        expect(config().queryKey.at(-2)).toBeNull();

        renderImagesHook();
        expect(config().queryKey.at(-2)).toBeNull();
        expect(config().enabled).toBe(true);
    });

    it('enables fetching when settingsLoaded is omitted', () => {
        renderHook(() =>
            useImagesQuery({
                filters: createDefaultFilters(),
                sortOption: 'date_desc',
                settings,
                privacyEnabled: false,
                allCollections: [],
            })
        );

        expect(config().enabled).toBe(true);
    });

    it('uses an empty query scope without deleting stored keywords when prompt masking is disabled', async () => {
        const disabledSettings = {
            ...settings,
            promptMaskingEnabled: false,
            maskedKeywords: ['retained'],
        };
        renderImagesHook('date_desc', [], true, disabledSettings);

        expect(config().queryKey[5]).toEqual([]);
        await config().queryFn({ pageParam: undefined });
        expect(mocks.buildSqlWhereClause).toHaveBeenCalledWith(expect.any(Object), true, 'blur', [], []);
        expect(disabledSettings.maskedKeywords).toEqual(['retained']);
    });

    it('delegates browser pages using the optional cursor id', async () => {
        mocks.browserMockMode = true;
        const browserPage = { images: [image()] };
        mocks.searchBrowserMockImages.mockReturnValue(browserPage);
        renderImagesHook('name_asc');

        await expect(config().queryFn({ pageParam: undefined })).resolves.toEqual({ images: browserPage.images });
        await expect(config().queryFn({ pageParam: { val: 'image.png', id: 'cursor', isPinned: 0 } })).resolves.toEqual({
            images: browserPage.images,
        });
        expect(mocks.searchBrowserMockImages).toHaveBeenNthCalledWith(
            1,
            expect.any(Object),
            'name_asc',
            1000,
            undefined,
            expect.objectContaining({ settings: expect.any(Object) })
        );
        expect(mocks.searchBrowserMockImages).toHaveBeenNthCalledWith(
            2,
            expect.any(Object),
            'name_asc',
            1000,
            'cursor',
            expect.objectContaining({ settings: expect.any(Object) })
        );
        expect(mocks.buildSqlWhereClause).not.toHaveBeenCalled();
    });

    it.each([
        ['date_asc', 'display_timestamp', 'ASC'],
        ['name_asc', 'path', 'ASC'],
        ['name_desc', 'path', 'DESC'],
        ['size_desc', 'file_size', 'DESC'],
        ['size_asc', 'file_size', 'ASC'],
        ['date_desc', 'display_timestamp', 'DESC'],
    ] as const)('maps %s to the expected database ordering', async (sortOption, field, order) => {
        const firstPageImages = [image()];
        mocks.searchImages.mockResolvedValue(firstPageImages);
        renderImagesHook(sortOption);

        await expect(config().queryFn({ pageParam: undefined })).resolves.toEqual({ images: firstPageImages });
        expect(mocks.buildSqlWhereClause).toHaveBeenCalledWith(expect.any(Object), true, 'blur', ['secret'], []);
        expect(mocks.searchImages).toHaveBeenCalledWith(
            'WHERE hidden = ?',
            [0],
            1000,
            field,
            order,
            false,
            'collection-1',
            'detail',
            undefined
        );
    });

    it('loads cursor pages without rerunning counts and prioritizes collection pins', async () => {
        const collection: Collection = { id: 'collection-1', name: 'Pinned', imageIds: [], createdAt: 1 };
        const cursor = { val: 100, id: 'cursor', isPinned: 1 } satisfies PaginationCursor;
        const nextImages = [image({ id: 'next' })];
        mocks.searchImages.mockResolvedValue(nextImages);
        renderImagesHook('date_desc', [collection]);

        await expect(config().queryFn({ pageParam: cursor })).resolves.toEqual({ images: nextImages });
        expect(mocks.searchImages).toHaveBeenCalledWith(
            'WHERE hidden = ?',
            [0],
            1000,
            'display_timestamp',
            'DESC',
            true,
            'collection-1',
            'detail',
            cursor
        );
        expect(mocks.countImages).not.toHaveBeenCalled();
        expect(mocks.countGlobalImages).not.toHaveBeenCalled();
    });

    it('shows the first page while its counts are still running', async () => {
        // On a large library a count can take tens of seconds; the gallery must not wait for it.
        mocks.countImages.mockImplementation(() => new Promise(() => {}));
        mocks.countGlobalImages.mockImplementation(() => new Promise(() => {}));
        mocks.searchImages.mockResolvedValue([image()]);
        renderImagesHook();

        await expect(config().queryFn({ pageParam: undefined })).resolves.toEqual({ images: [image()] });
        expect(mocks.countImages).not.toHaveBeenCalled();
        expect(mocks.countGlobalImages).not.toHaveBeenCalled();
    });

    it('counts the same filtered scope in its own query under the images key', async () => {
        renderImagesHook();

        // Nested under the images key, so every ['images'] invalidation also refreshes the counts.
        expect(countsConfig().queryKey).toEqual([...config().queryKey, 'counts']);
        expect(countsConfig().enabled).toBe(true);
        await expect(countsConfig().queryFn()).resolves.toEqual({ totalCount: 7, globalCount: 20 });
        expect(mocks.countImages).toHaveBeenCalledWith('WHERE hidden = ?', [0], 'collection-1', 'detail');
        expect(mocks.buildSqlWhereClause).toHaveBeenCalledWith(expect.any(Object), true, 'blur', ['secret'], []);
    });

    it('reports a failed count read only while no count is cached', () => {
        // The gallery uses this to show "no matches" instead of a blank grid for an empty page.
        mocks.countsResult = { status: 'error', data: undefined, isError: true };
        expect(renderImagesHook().result.current.countsFailed).toBe(true);

        mocks.countsResult = { status: 'error', data: { totalCount: 7, globalCount: 20 }, isError: true };
        expect(renderImagesHook().result.current.countsFailed).toBe(false);
    });

    it('keeps the last count while a search or sort change loads, so the header does not flash', () => {
        renderImagesHook();
        const counts = { totalCount: 7, globalCount: 20 };
        const key = countsConfig().queryKey;
        const otherSearch = [key[0], createDefaultFilters({ searchQuery: 'previous' }), 'name_asc', ...key.slice(3)];

        expect(countsConfig().placeholderData(counts, { queryKey: otherSearch })).toBe(counts);
        expect(countsConfig().placeholderData(undefined, { queryKey: otherSearch })).toBeUndefined();
    });

    it('never shows a count from another privacy or owner scope while the new count loads', () => {
        // That count would describe images this scope may not show, so it reads as "—" instead.
        renderImagesHook();
        const counts = { totalCount: 7, globalCount: 20 };
        const key = countsConfig().queryKey;

        expect(countsConfig().placeholderData(counts, { queryKey: [...key.slice(0, 3), false, ...key.slice(4)] })).toBeUndefined();
        expect(countsConfig().placeholderData(counts, { queryKey: [...key.slice(0, 4), 'hide', ...key.slice(5)] })).toBeUndefined();
        expect(countsConfig().placeholderData(counts, { queryKey: [...key.slice(0, 7), 'invoke:owner:other', 'counts'] })).toBeUndefined();
        expect(countsConfig().placeholderData(counts)).toBeUndefined();
    });

    it('counts browser mock pages without the database', async () => {
        mocks.browserMockMode = true;
        mocks.searchBrowserMockImages.mockReturnValue({ images: [image()], totalCount: 3, globalCount: 9 });
        renderImagesHook();

        await expect(countsConfig().queryFn()).resolves.toEqual({ totalCount: 3, globalCount: 9 });
        expect(mocks.countImages).not.toHaveBeenCalled();
    });

    it('creates sort-aware next-page cursors only for full pages', async () => {
        const cursorAfter = async (sortOption: SortOption, images: AIImage[]) => {
            mocks.searchImages.mockResolvedValue(images);
            renderImagesHook(sortOption);
            return config().getNextPageParam(await config().queryFn({ pageParam: undefined }));
        };
        const pageEndingWith = (lastImage: AIImage) => [
            ...Array.from({ length: 999 }, (_, index) => image({ id: `filler-${index}` })),
            lastImage,
        ];

        await expect(cursorAfter('date_desc', [image()])).resolves.toBeUndefined();

        // The database sorts by the full path, so the file name alone would continue somewhere else (#733).
        const named = image({ id: 'C:/images/z.png', filename: 'z.png', isPinned: true });
        await expect(cursorAfter('name_desc', pageEndingWith(named))).resolves.toEqual({
            val: 'C:/images/z.png',
            id: 'C:/images/z.png',
            isPinned: 1,
        });

        await expect(cursorAfter('size_asc', pageEndingWith(image({ id: 'size', fileSize: undefined })))).resolves.toEqual({
            val: 0,
            id: 'size',
            isPinned: 0,
        });

        await expect(cursorAfter('date_asc', pageEndingWith(image({ id: 'date', timestamp: 321 })))).resolves.toEqual({
            val: 321,
            id: 'date',
            isPinned: 0,
        });
    });

    it('retains privacy-compatible placeholder data even when the previous result is empty', () => {
        renderImagesHook();
        const populated = { pages: [{ images: [image()] }] };
        const empty = { pages: [{ images: [] }] };
        const previousSearchKey: ImagesQueryKey = [
            'images',
            createDefaultFilters({ searchQuery: 'previous' }),
            'date_desc',
            true,
            'blur',
            ['secret'],
            null,
            'invoke:none',
        ];
        const previousQuery = { queryKey: previousSearchKey };

        expect(config().placeholderData(populated, previousQuery)).toBe(populated);
        expect(config().placeholderData(empty, previousQuery)).toBe(empty);
        expect(config().placeholderData()).toBeUndefined();
    });

    it('rejects placeholder data when the privacy query scope changed or cannot be verified', () => {
        renderImagesHook();
        const previousData = { pages: [{ images: [image()] }] };
        const key = config().queryKey;

        expect(
            config().placeholderData(previousData, {
                queryKey: [...key.slice(0, 3), false, ...key.slice(4)],
            })
        ).toBeUndefined();
        expect(
            config().placeholderData(previousData, {
                queryKey: [...key.slice(0, 4), 'hide', ...key.slice(5)],
            })
        ).toBeUndefined();
        expect(
            config().placeholderData(previousData, {
                queryKey: [...key.slice(0, 5), ['different'], ...key.slice(6)],
            })
        ).toBeUndefined();
        expect(config().placeholderData(previousData)).toBeUndefined();
    });

    describe('opening another view (#479)', () => {
        // A collection's grid must never show images from outside it, so the first page of a newly
        // opened view shows the loading skeleton and "—" instead of the previous view's page and count.
        const library: Collection[] = [];
        const holiday: Collection = { id: 'holiday', name: 'Holiday', createdAt: 1, imageIds: ['image-1'] };
        const portraits: Collection = {
            id: 'portraits',
            name: 'Portraits',
            createdAt: 2,
            imageIds: [],
            filters: createDefaultFilters({ searchQuery: 'portrait' }),
        };
        const landscapes: Collection = {
            id: 'landscapes',
            name: 'Landscapes',
            createdAt: 3,
            imageIds: [],
            filters: createDefaultFilters({ searchQuery: 'landscape' }),
        };
        const keysFor = (view: Collection[]) => {
            renderImagesHook('date_desc', view);
            return { images: config().queryKey, counts: countsConfig().queryKey };
        };

        it.each([
            ['the Library', 'a collection', library, [holiday]],
            ['the Library', 'a smart collection', library, [portraits]],
            ['a collection', 'another collection', [holiday], [portraits]],
            ['a smart collection', 'another smart collection', [portraits], [landscapes]],
            ['a collection', 'the Library', [holiday], library],
        ])('drops the page and count of %s when %s opens', (_from, _to, fromView, toView) => {
            const previous = keysFor(fromView);
            keysFor(toView);
            const previousPage = { pages: [{ images: [image()] }] };
            const previousCounts = { totalCount: 7, globalCount: 20 };

            expect(config().placeholderData(previousPage, { queryKey: previous.images })).toBeUndefined();
            expect(countsConfig().placeholderData(previousCounts, { queryKey: previous.counts })).toBeUndefined();
        });

        it('keeps the page and count while a search or sort change inside the same collection loads', () => {
            renderImagesHook('date_desc', [holiday]);
            const key = config().queryKey;
            const countsKey = countsConfig().queryKey;
            const previousPage = { pages: [{ images: [image()] }] };
            const previousCounts = { totalCount: 7, globalCount: 20 };
            const otherSearch = createDefaultFilters({ collectionId: 'holiday', searchQuery: 'beach' });

            expect(config().placeholderData(previousPage, { queryKey: [key[0], otherSearch, ...key.slice(2)] })).toBe(previousPage);
            expect(config().placeholderData(previousPage, { queryKey: [key[0], key[1], 'name_asc', ...key.slice(3)] })).toBe(previousPage);
            expect(countsConfig().placeholderData(previousCounts, { queryKey: [countsKey[0], otherSearch, ...countsKey.slice(2)] })).toBe(
                previousCounts
            );
        });

        it('keeps the page and count while an edited rule of the open smart collection loads', () => {
            // Same view, new rules: like a search change, the grid stays until the new page arrives.
            const previous = keysFor([portraits]);
            keysFor([{ ...portraits, filters: createDefaultFilters({ searchQuery: 'portrait studio' }) }]);
            expect(config().queryKey[6]).not.toBe(previous.images[6]);
            const previousPage = { pages: [{ images: [image()] }] };
            const previousCounts = { totalCount: 7, globalCount: 20 };

            expect(config().placeholderData(previousPage, { queryKey: previous.images })).toBe(previousPage);
            expect(countsConfig().placeholderData(previousCounts, { queryKey: previous.counts })).toBe(previousCounts);
        });
    });

    it('isolates cached pages when the admitted InvokeAI owner changes', () => {
        const invokeSettings = { ...settings, invokeAiPath: 'C:/Invoke' };
        useInvokeOwnerScopeStore.getState().setOwnerScopeState({
            status: 'ready',
            rootPath: 'C:/Invoke',
            scope: { mode: 'all', dbPath: 'C:/Invoke/databases/invokeai.db', imagesRoot: 'C:/Invoke' },
        });
        renderImagesHook('date_desc', [], true, invokeSettings);
        const allUsersKey = config().queryKey;
        const allUsersData = { pages: [{ images: [image()] }] };

        useInvokeOwnerScopeStore.getState().setOwnerScopeState({
            status: 'ready',
            rootPath: 'C:/Invoke',
            scope: {
                mode: 'owner',
                ownerId: 'jupiter',
                dbPath: 'C:/Invoke/databases/invokeai.db',
                imagesRoot: 'C:/Invoke',
            },
        });
        renderImagesHook('date_desc', [], true, invokeSettings);

        expect(config().queryKey).not.toEqual(allUsersKey);
        expect(config().placeholderData(allUsersData, { queryKey: allUsersKey })).toBeUndefined();
    });
});
