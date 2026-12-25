import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type AIImage } from '../../types';
import { useSearchStore } from '../searchStore';

const image = (id: string, overrides: Partial<AIImage> = {}): AIImage => ({
    id,
    url: `asset://${id}`,
    thumbnailUrl: `asset://${id}-thumb`,
    filename: `${id}.png`,
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    isPinned: false,
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: '',
        steps: 20,
        cfg: 7,
        sampler: '',
        positivePrompt: '',
        negativePrompt: '',
    },
    ...overrides,
});

describe('searchStore', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        const state = useSearchStore.getState();
        state.setImages([]);
        state.setRecentSearches([]);
        state.setFilters({ showIntermediates: false, showGrids: false, showInvokeImageAssets: false });
        state.clearAllFilters();
        state.setSortOption('date_desc');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    it('supports direct and functional state setters', () => {
        const state = useSearchStore.getState();
        state.setImages([image('one')]);
        state.setImages((previous) => [...previous, image('two')]);
        state.setRecentSearches(['first']);
        state.setRecentSearches((previous) => [...previous, 'second']);
        state.setFilters({ searchQuery: 'portrait', favoritesOnly: true });
        state.setFilters((previous) => ({ searchQuery: `${previous.searchQuery} refined`, pinnedOnly: true }));
        state.setSortOption('name_asc');

        const next = useSearchStore.getState();
        expect(next.images.map((item) => item.id)).toEqual(['one', 'two']);
        expect(next.recentSearches).toEqual(['first', 'second']);
        expect(next.filters).toMatchObject({ searchQuery: 'portrait refined', favoritesOnly: true, pinnedOnly: true });
        expect(next.sortOption).toBe('name_asc');

        next.clearAllFilters();
        expect(useSearchStore.getState().filters).toMatchObject({
            searchQuery: '',
            favoritesOnly: false,
            pinnedOnly: false,
            collectionId: null,
        });
    });

    it('clears result criteria while preserving collection scope and view options', () => {
        const state = useSearchStore.getState();
        state.setFilters({
            searchQuery: 'portrait',
            favoritesOnly: true,
            pinnedOnly: true,
            collectionId: 'collection-1',
            models: ['model'],
            samplers: ['Euler'],
            generationTypes: ['txt2img'],
            minSteps: 10,
            maxCfg: 8,
            showIntermediates: true,
            showGrids: true,
            showInvokeImageAssets: true,
        });

        state.clearAllFilters();

        expect(useSearchStore.getState().filters).toMatchObject({
            searchQuery: '',
            favoritesOnly: false,
            pinnedOnly: false,
            collectionId: 'collection-1',
            models: [],
            samplers: [],
            generationTypes: [],
            showIntermediates: true,
            showGrids: true,
            showInvokeImageAssets: true,
        });
    });

    it('keeps the deprecated fetch action as a resolved no-op', async () => {
        await expect(useSearchStore.getState().fetchData(true, ['dependency'])).resolves.toBeUndefined();
    });
});
