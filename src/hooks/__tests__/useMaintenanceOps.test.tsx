import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type AIImage, type AppSettings } from '../../types';
import { useMaintenanceOps } from '../useMaintenanceOps';
import { revertMetadata, saveMetadataEdit } from '../../services/metadataEdits';
import { galleryImageHolder, registerLoadedImages, updateLoadedImage } from '../../utils/loadedImages';
import { openEveryView } from '../../test/loadedImages';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../test/ownerSwitch';

const mockAddToast = vi.fn();
const mockImageToAnalysisBase64 = vi.fn();
const mockRecoverImageMetadata = vi.fn();
const mockUpdateImageMetadataFields = vi.fn();
const mockIncrementFacetCacheVersion = vi.fn();
const mockGetSettingsState = vi.fn();
const imageRepoMocks = vi.hoisted(() => ({
    getImagesByIds: vi.fn(),
    revertImageMetadata: vi.fn(),
    refreshFacetCacheForResourcesStrict: vi.fn(),
    removeImagesFromLibrary: vi.fn(),
}));

vi.mock('../useToast', () => ({
    useToast: () => ({ addToast: mockAddToast }),
}));

vi.mock('../../services/imageService', () => ({
    imageToAnalysisBase64: (...args: unknown[]) => mockImageToAnalysisBase64(...args),
}));

vi.mock('../../services/geminiService', () => ({
    recoverImageMetadata: (...args: unknown[]) => mockRecoverImageMetadata(...args),
}));

vi.mock('../../services/db/imageRepo', () => ({
    getImagesByIds: imageRepoMocks.getImagesByIds,
    revertImageMetadata: imageRepoMocks.revertImageMetadata,
    refreshFacetCacheForResourcesStrict: imageRepoMocks.refreshFacetCacheForResourcesStrict,
    removeImagesFromLibrary: imageRepoMocks.removeImagesFromLibrary,
    updateImageMetadataFields: (...args: unknown[]) => mockUpdateImageMetadataFields(...args),
}));

vi.mock('../../stores/libraryStore', () => ({
    useLibraryStore: (selector: (state: Record<string, () => void>) => unknown) =>
        selector({ incrementFacetCacheVersion: mockIncrementFacetCacheVersion, incrementLibraryContentVersion: vi.fn() }),
}));

vi.mock('../../stores/settingsStore', () => ({
    useSettingsStore: {
        getState: () => mockGetSettingsState(),
    },
}));

const image: AIImage = {
    id: 'C:/library/image.jpg',
    url: 'https://asset.localhost/C%3A/library/image.jpg',
    thumbnailUrl: 'thumb',
    filename: 'image.jpg',
    timestamp: 1,
    width: 100,
    height: 100,
    isFavorite: false,
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Unknown',
        seed: 0,
        steps: 0,
        cfg: 0,
        sampler: 'Unknown',
        positivePrompt: '',
        negativePrompt: '',
    },
};

const settings: AppSettings = {
    hasCompletedOnboarding: true,
    theme: 'dark',
    thumbnailSize: 240,
    confirmDelete: true,
    defaultTheaterMode: false,
    monitoredFolders: [],
    promptMaskingEnabled: true,
    maskedKeywords: [],
    maskingMode: 'blur',
    enableAI: true,
};

describe('useMaintenanceOps metadata recovery', () => {
    let loadedImages: AIImage[];

    beforeEach(() => {
        vi.clearAllMocks();
        loadedImages = [image];
        registerLoadedImages('gallery', {
            find: (id) => loadedImages.find((loaded) => loaded.id === id),
            update: (change) => {
                loadedImages = loadedImages.map(change);
            },
            remove: vi.fn(),
        });
        mockImageToAnalysisBase64.mockResolvedValue('data:image/webp;base64,sanitized');
        mockRecoverImageMetadata.mockResolvedValue({ positivePrompt: 'Recovered prompt' });
        mockUpdateImageMetadataFields.mockResolvedValue(undefined);
        mockGetSettingsState.mockReturnValue({ geminiApiKey: 'test-key' });
        imageRepoMocks.getImagesByIds.mockResolvedValue([]);
        imageRepoMocks.refreshFacetCacheForResourcesStrict.mockResolvedValue(undefined);
        imageRepoMocks.removeImagesFromLibrary.mockImplementation(async (ids: string[]) => ({
            affectedIds: ids,
            notFoundIds: [],
            membershipWarningIds: [],
            touchedResources: { checkpoints: [], loras: [], embeddings: [], hypernetworks: [], controlNets: [], ipAdapters: [], tools: [] },
        }));
    });

    it('reads the local path and persists the recovered prompt in store and query caches', async () => {
        const queryClient = new QueryClient();
        const queryKey = ['images', { scope: 'library' }] as const;
        queryClient.setQueryData(queryKey, {
            pages: [{ images: [image, { ...image, id: 'other' }], totalCount: 2, globalCount: 2 }],
            pageParams: [undefined],
        });
        loadedImages = [image, { ...image, id: 'other' }];
        const setImages = vi.fn((update: (previous: AIImage[]) => AIImage[]) => {
            loadedImages = update(loadedImages);
        });
        registerLoadedImages(
            'gallery',
            galleryImageHolder(queryClient, () => loadedImages, setImages)
        );
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        let recovered: boolean | undefined;
        await act(async () => {
            recovered = await result.current.recoverMetadata(image.id, 'generic');
        });

        expect(mockImageToAnalysisBase64).toHaveBeenCalledWith(image.id);
        expect(mockRecoverImageMetadata).toHaveBeenCalledWith(
            'data:image/webp;base64,sanitized',
            'generic',
            'test-key',
            'gemini-3.1-flash-lite',
            undefined,
            'default'
        );
        expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith(image.id, {
            positivePrompt: 'Recovered prompt',
        });

        expect(loadedImages[0].metadata.positivePrompt).toBe('Recovered prompt');
        expect(loadedImages[0].originalMetadata).toBeUndefined();
        expect(loadedImages[1]).toEqual({ ...image, id: 'other' });

        const cached = queryClient.getQueryData<{
            pages: Array<{ images: AIImage[] }>;
        }>(queryKey);
        expect(cached?.pages[0].images[0].metadata.positivePrompt).toBe('Recovered prompt');
        expect(cached?.pages[0].images[0].originalMetadata).toBeUndefined();
        expect(mockAddToast.mock.calls).toEqual([['Metadata recovered successfully!', 'success']]);
        expect(recovered).toBe(true);
    });

    // The answer can take many seconds, and the viewer stays usable meanwhile (#677).
    describe('while it waits for the answer', () => {
        const edited: AIImage = {
            ...image,
            notes: 'Old note',
            metadata: { ...image.metadata, positivePrompt: 'Edited', negativePrompt: 'Edited negative' },
        };
        const recoverAfter = async (meanwhile: () => Promise<unknown> | void) => {
            loadedImages = [edited];
            let answer: (value: { positivePrompt: string }) => void = () => undefined;
            mockRecoverImageMetadata.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
            const { result } = renderHook(() => useMaintenanceOps({ refreshCollections: vi.fn(), settings }), {
                wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>,
            });

            let recovering: Promise<boolean> = Promise.resolve(false);
            await act(async () => {
                recovering = result.current.recoverMetadata(image.id, 'generic');
            });
            await vi.waitFor(() => expect(mockRecoverImageMetadata).toHaveBeenCalled());
            await act(async () => void (await meanwhile()));
            await act(async () => {
                answer({ positivePrompt: 'Recovered prompt' });
                await recovering;
            });
            expect(result.current.isRecoveringMetadata).toBe(false);
            return recovering;
        };

        it('keeps edits made to other fields', async () => {
            await recoverAfter(async () => {
                updateLoadedImage(image.id, (current) => ({ ...current, notes: 'New note', isFavorite: true }));
                await saveMetadataEdit(loadedImages[0], 'negativePrompt', mockAddToast, {
                    updates: { negativePrompt: 'New negative' },
                    sourceFields: ['negativePrompt'],
                    failedMessage: 'Not saved',
                });
            });

            expect(loadedImages[0]).toMatchObject({
                notes: 'New note',
                isFavorite: true,
                metadata: { positivePrompt: 'Recovered prompt', negativePrompt: 'New negative' },
            });
        });

        it('keeps a revert, with the recovered prompt on top', async () => {
            const original = { ...image.metadata, positivePrompt: 'Original', negativePrompt: 'Original negative' };
            imageRepoMocks.revertImageMetadata.mockResolvedValueOnce(undefined);
            imageRepoMocks.getImagesByIds.mockResolvedValueOnce([{ ...image, metadata: original, originalMetadata: original }]);
            await recoverAfter(() => revertMetadata(image.id, mockAddToast));

            expect(loadedImages[0]).toMatchObject({
                notes: 'Old note',
                metadata: { positivePrompt: 'Recovered prompt', negativePrompt: 'Original negative' },
                originalMetadata: original,
            });
        });

        it('puts the prompt back when the recovered one cannot be saved', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            await recoverAfter(() => {
                mockUpdateImageMetadataFields.mockRejectedValueOnce(new Error('database is locked'));
            });

            expect(loadedImages).toEqual([edited]);
            expect(mockAddToast.mock.calls).toEqual([['AI Prompt Recovery failed. Please try again.', 'error']]);
            error.mockRestore();
        });

        // The backend scope already belongs to the new owner, so the prompt must not be saved or shown (#715).
        it('drops the answer when an InvokeAI owner switch started meanwhile', async () => {
            try {
                const recovered = await recoverAfter(startOwnerSwitchForTest);

                expect(mockUpdateImageMetadataFields).not.toHaveBeenCalled();
                expect(loadedImages).toEqual([edited]);
                expect(mockAddToast.mock.calls).toEqual([[OWNER_SWITCH_TOAST, 'info']]);
                expect(recovered).toBe(false);
            } finally {
                endOwnerSwitchForTest();
            }
        });
    });

    it('reports an error when the target image is absent from memory and the database', async () => {
        loadedImages = [];
        const queryClient = new QueryClient();
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        await act(async () => result.current.recoverMetadata('missing', 'generic'));

        expect(result.current.isRecoveringMetadata).toBe(false);
        expect(imageRepoMocks.getImagesByIds).toHaveBeenCalledWith(['missing']);
        expect(mockImageToAnalysisBase64).not.toHaveBeenCalled();
        expect(mockAddToast).toHaveBeenCalledWith('Prompt Recovery could not find this image in the library.', 'error');
    });

    it('recovers a Maintenance image fetched from the database when it is outside the Gallery query', async () => {
        loadedImages = [];
        imageRepoMocks.getImagesByIds.mockResolvedValueOnce([image]);
        const queryClient = new QueryClient();
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        let recovered: boolean | undefined;
        await act(async () => {
            recovered = await result.current.recoverMetadata(image.id, 'generic');
        });

        expect(imageRepoMocks.getImagesByIds).toHaveBeenCalledWith([image.id]);
        expect(mockImageToAnalysisBase64).toHaveBeenCalledWith(image.id);
        expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith(image.id, { positivePrompt: 'Recovered prompt' });
        expect(recovered).toBe(true);
    });

    it('reports missing API credentials and releases recovery state', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockGetSettingsState.mockReturnValue({ geminiApiKey: '' });
        const queryClient = new QueryClient();
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        await act(async () => result.current.recoverMetadata(image.id, 'generic'));

        expect(mockRecoverImageMetadata).not.toHaveBeenCalled();
        expect(mockAddToast).toHaveBeenCalledWith('AI Prompt Recovery failed. Please try again.', 'error');
        expect(result.current.isRecoveringMetadata).toBe(false);
        error.mockRestore();
    });

    it('persists an empty prompt when recovery omits positivePrompt', async () => {
        mockRecoverImageMetadata.mockResolvedValue({});
        const queryClient = new QueryClient();
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        await act(async () => result.current.recoverMetadata(image.id, 'generic'));

        expect(mockUpdateImageMetadataFields).toHaveBeenCalledWith(image.id, { positivePrompt: '' });
    });

    it('returns null and reports recovery service failures', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockRecoverImageMetadata.mockRejectedValue(new Error('provider unavailable'));
        const queryClient = new QueryClient();
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper }
        );

        let recovered: boolean | undefined;
        await act(async () => {
            recovered = await result.current.recoverMetadata(image.id, 'generic');
        });

        expect(mockAddToast).toHaveBeenCalledWith('AI Prompt Recovery failed. Please try again.', 'error');
        expect(recovered).toBe(false);
        expect(result.current.isRecoveringMetadata).toBe(false);
        error.mockRestore();
    });

    it('tombstones one image by default and reports downstream refresh failures', async () => {
        const refreshCollections = vi.fn().mockRejectedValue(new Error('refresh failed'));
        imageRepoMocks.refreshFacetCacheForResourcesStrict.mockRejectedValueOnce(new Error('facet failed'));
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections,
                    settings,
                }),
            { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> }
        );

        await act(async () => result.current.deleteImages([image.id]));

        expect(imageRepoMocks.removeImagesFromLibrary).toHaveBeenCalledWith([image.id]);
        expect(mockAddToast).toHaveBeenCalledWith('Removed 1 item from the library', 'success');
        expect(mockAddToast).toHaveBeenCalledWith('Removed from library, but collections may need a refresh.', 'warning');
        expect(mockAddToast).toHaveBeenCalledWith('Library update succeeded, but filters may take a moment to refresh.', 'info');
        expect(mockIncrementFacetCacheVersion).not.toHaveBeenCalled();
    });

    // #526: the question stayed on "Processing..." for seconds while everything else was read again.
    it('is done as soon as the images are removed, and refreshes the rest after that', async () => {
        let finishCollections = () => {};
        const refreshCollections = vi.fn(() => new Promise<void>((resolve) => (finishCollections = resolve)));
        let finishFacets = () => {};
        imageRepoMocks.refreshFacetCacheForResourcesStrict.mockImplementationOnce(
            () => new Promise<number>((resolve) => (finishFacets = () => resolve(1)))
        );
        const queryClient = new QueryClient();
        const reloadGallery = vi.spyOn(queryClient, 'invalidateQueries');
        const { result } = renderHook(() => useMaintenanceOps({ refreshCollections, settings }), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
        });

        let removed: boolean | undefined;
        await act(async () => {
            void result.current.deleteImages([image.id]).then((value) => (removed = value));
        });

        expect(removed).toBe(true);
        expect(mockAddToast).toHaveBeenCalledWith('Removed 1 item from the library', 'success');
        expect(refreshCollections).toHaveBeenCalledTimes(1);

        await act(async () => finishCollections());
        expect(reloadGallery).toHaveBeenCalledWith({ queryKey: ['images'] });
        expect(imageRepoMocks.refreshFacetCacheForResourcesStrict).toHaveBeenCalledTimes(1);
        expect(mockIncrementFacetCacheVersion).not.toHaveBeenCalled();

        await act(async () => finishFacets());
        expect(mockIncrementFacetCacheVersion).toHaveBeenCalledTimes(1);
    });

    it('evicts a committed removal from the gallery query cache before refresh', async () => {
        const queryClient = new QueryClient();
        const queryKey = ['images', { scope: 'library' }] as const;
        const other = { ...image, id: 'other' };
        queryClient.setQueryData(queryKey, {
            pages: [{ images: [image, other] }],
            pageParams: [undefined],
        });
        queryClient.setQueryData([...queryKey, 'counts'], { totalCount: 2, globalCount: 2 });
        const views = openEveryView(queryClient, [image, other]);
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn().mockResolvedValue(undefined),
                    settings,
                }),
            { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> }
        );

        await act(async () => result.current.deleteImages([image.id]));

        const cached = queryClient.getQueryData<{
            pages: Array<{ images: AIImage[]; totalCount: number; globalCount: number }>;
        }>(queryKey);
        expect(cached?.pages[0].images.map((item) => item.id)).toEqual(['other']);
        expect(queryClient.getQueryData([...queryKey, 'counts'])).toEqual({ totalCount: 1, globalCount: 1 });
        for (const [view, images] of Object.entries(views.shown())) expect(images).toEqual([{ ...other, notes: images[0].notes }]);
        views.close();
    });

    it('takes out only the images that were really removed', async () => {
        const removeAll = imageRepoMocks.removeImagesFromLibrary.getMockImplementation();
        imageRepoMocks.removeImagesFromLibrary.mockImplementationOnce(() => removeAll?.([image.id]));
        const queryClient = new QueryClient();
        const views = openEveryView(queryClient, [image, { ...image, id: 'other' }]);
        const { result } = renderHook(() => useMaintenanceOps({ refreshCollections: vi.fn(), settings }), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
        });

        await act(async () => result.current.deleteImages([image.id, 'other']));

        for (const images of Object.values(views.shown())) expect(images.map((item) => item.id)).toEqual(['other']);
        views.close();
    });

    it('keeps an image in every open view when it could not be removed', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        imageRepoMocks.removeImagesFromLibrary.mockRejectedValueOnce(new Error('write failed'));
        const queryClient = new QueryClient();
        const views = openEveryView(queryClient, [image]);
        const before = views.shown();
        const { result } = renderHook(() => useMaintenanceOps({ refreshCollections: vi.fn(), settings }), {
            wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
        });

        await act(async () => result.current.deleteImages([image.id]));

        expect(views.shown()).toEqual(before);
        views.close();
        error.mockRestore();
    });

    it('reports a failed library mutation', async () => {
        imageRepoMocks.removeImagesFromLibrary.mockRejectedValueOnce(new Error('write failed'));
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn(),
                    settings,
                }),
            { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> }
        );

        await act(async () => result.current.deleteImages([image.id]));

        expect(mockAddToast).toHaveBeenCalledWith('Failed to update library state', 'error');
    });

    it('uses plural library-removal copy', async () => {
        const other = { ...image, id: 'other' };
        const { result } = renderHook(
            () =>
                useMaintenanceOps({
                    refreshCollections: vi.fn().mockResolvedValue(undefined),
                    settings,
                }),
            { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> }
        );

        await act(async () => result.current.deleteImages([image.id, other.id]));

        expect(mockAddToast).toHaveBeenCalledWith('Removed 2 items from the library', 'success');
    });
    // #527: during a user owner switch the backend scope already belongs to the target owner. Removing or recovering an image now would act on the wrong owner's rows.
    describe('while an InvokeAI owner switch is pending', () => {
        beforeEach(startOwnerSwitchForTest);
        afterEach(endOwnerSwitchForTest);

        const renderOps = () =>
            renderHook(() => useMaintenanceOps({ refreshCollections: vi.fn(), settings }), {
                wrapper: ({ children }: { children: React.ReactNode }) => (
                    <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
                ),
            });

        it('refuses to remove images and reports that nothing was removed', async () => {
            const { result } = renderOps();
            let removed: boolean | undefined;

            await act(async () => {
                removed = await result.current.deleteImages([image.id]);
            });

            expect(removed).toBe(false);
            expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            expect(imageRepoMocks.removeImagesFromLibrary).not.toHaveBeenCalled();
        });

        it('refuses prompt recovery before reading the image or calling Gemini', async () => {
            const { result } = renderOps();
            let recovered: boolean | undefined;

            await act(async () => {
                recovered = await result.current.recoverMetadata(image.id, 'generic');
            });

            expect(recovered).toBe(false);
            expect(mockAddToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            expect(mockImageToAnalysisBase64).not.toHaveBeenCalled();
            expect(mockRecoverImageMetadata).not.toHaveBeenCalled();
            expect(mockUpdateImageMetadataFields).not.toHaveBeenCalled();
            expect(result.current.isRecoveringMetadata).toBe(false);
        });
    });
});
