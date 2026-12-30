import { describe, expect, it } from 'vitest';
import { FilterState, GeneratorTool } from '../../types';
import {
    createCollectionSelectionFilters,
    createDefaultFilters,
    getEffectiveImageKind,
    hasActiveResultFilters,
    hasCollectionRules,
    hasNonCollectionResultFilters,
    shouldPrefetchResultPages,
} from '../filterState';

const activeFilters: FilterState = {
    searchQuery: 'portrait',
    models: ['model-a'],
    tools: [GeneratorTool.INVOKEAI],
    loras: ['lora-a'],
    embeddings: ['embedding-a'],
    hypernetworks: ['hypernetwork-a'],
    controlNets: ['controlnet-a'],
    ipAdapters: ['ipadapter-a'],
    samplers: ['sampler-a'],
    generationTypes: ['txt2img'],
    dateRange: 'custom',
    dateFrom: '2026-04-01',
    dateTo: '2026-04-30',
    favoritesOnly: true,
    collectionId: null,
    minSteps: 10,
    maxSteps: 30,
    minCfg: 4,
    maxCfg: 8,
    pinnedOnly: true,
    showIntermediates: true,
    showGrids: true,
    showInvokeImageAssets: true,
    sortOption: 'name_asc',
    matchModes: {
        loras: 'all',
        controlNets: 'all',
    },
    assetFilterAliases: {
        loras: {
            'lora-a': ['lora-a', 'lora_a'],
        },
    },
};

describe('filterState', () => {
    it.each(['image', 'video', 'all'] as const)(
        'opens collections in All Media from %s without retaining a hidden subtype',
        (mediaType) => {
            const previous = { ...activeFilters, mediaType, sourceKind: 'photograph' as const };
            const next = { ...previous, ...createCollectionSelectionFilters(previous, 'collection-1') };
            expect(next).toMatchObject({ mediaType: 'all', sourceKind: 'all', collectionId: 'collection-1', searchQuery: '' });
            expect(getEffectiveImageKind(next)).toBe('all');
            expect(getEffectiveImageKind({ ...next, mediaType: 'image' })).toBe('all');
        }
    );

    it('clears all non-view filters when selecting a collection', () => {
        const nextFilters = createCollectionSelectionFilters(activeFilters, 'collection-1');

        expect(nextFilters).toMatchObject({
            searchQuery: '',
            sourceKind: 'all',
            models: [],
            tools: [],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            controlNets: [],
            ipAdapters: [],
            samplers: [],
            generationTypes: [],
            dateRange: 'all',
            favoritesOnly: false,
            pinnedOnly: false,
            collectionId: 'collection-1',
        });
        expect(nextFilters.minSteps).toBeUndefined();
        expect(nextFilters.maxSteps).toBeUndefined();
        expect(nextFilters.minCfg).toBeUndefined();
        expect(nextFilters.maxCfg).toBeUndefined();
        expect(nextFilters.dateFrom).toBeUndefined();
        expect(nextFilters.dateTo).toBeUndefined();
        expect(nextFilters.matchModes).toBeUndefined();
        expect(nextFilters.assetFilterAliases).toBeUndefined();
    });

    it('preserves view state and clears optional filters when merged by the store', () => {
        const nextFilters = createCollectionSelectionFilters(activeFilters, 'collection-1');
        const mergedFilters = { ...activeFilters, ...nextFilters };

        expect(mergedFilters.showIntermediates).toBe(true);
        expect(mergedFilters.showGrids).toBe(true);
        expect(mergedFilters.showInvokeImageAssets).toBe(true);
        expect(mergedFilters.sortOption).toBe('name_asc');
        expect(mergedFilters.minSteps).toBeUndefined();
        expect(mergedFilters.maxSteps).toBeUndefined();
        expect(mergedFilters.minCfg).toBeUndefined();
        expect(mergedFilters.maxCfg).toBeUndefined();
        expect(mergedFilters.dateFrom).toBeUndefined();
        expect(mergedFilters.dateTo).toBeUndefined();
        expect(mergedFilters.matchModes).toBeUndefined();
        expect(mergedFilters.assetFilterAliases).toBeUndefined();
    });

    it('identifies default browsing as unfiltered for prefetching', () => {
        expect(hasActiveResultFilters(createDefaultFilters())).toBe(false);
        expect(hasActiveResultFilters(createDefaultFilters({ minSteps: null as unknown as number }))).toBe(false);
    });

    it('normalizes persisted image-kind filters at the query boundary', () => {
        expect(createDefaultFilters({ sourceKind: 'photograph' }).sourceKind).toBe('photograph');
        expect(createDefaultFilters({ sourceKind: 'invalid' as FilterState['sourceKind'] }).sourceKind).toBe('all');
    });

    it('interprets old filters without mutating legacy saved collection rules', () => {
        const photos = createDefaultFilters({ mediaType: 'image', sourceKind: 'photograph' });
        expect(getEffectiveImageKind(photos)).toBe('photograph');
        expect(getEffectiveImageKind({ ...photos, mediaType: 'video' })).toBe('all');
        const allMedia = { ...photos, mediaType: 'all' as const };
        expect(getEffectiveImageKind(allMedia)).toBe('all');
        expect(hasNonCollectionResultFilters(allMedia)).toBe(false);
        expect(getEffectiveImageKind({ ...allMedia, mediaType: 'image' })).toBe('photograph');
        expect(getEffectiveImageKind({ ...photos, mediaType: undefined })).toBe('photograph');
    });

    it('identifies result filters that should disable proactive prefetching', () => {
        expect(hasActiveResultFilters(createDefaultFilters({ searchQuery: 'date:2026' }))).toBe(true);
        expect(hasActiveResultFilters(createDefaultFilters({ models: ['model-a'] }))).toBe(true);
        expect(hasActiveResultFilters(createDefaultFilters({ dateRange: 'today' }))).toBe(true);
        expect(hasActiveResultFilters(createDefaultFilters({ showGrids: true }))).toBe(true);
        expect(hasActiveResultFilters(createDefaultFilters({ showInvokeImageAssets: true }))).toBe(true);
    });

    it.each([{ mediaType: 'video' as const }, { samplers: ['Euler'] }, { generationTypes: ['txt2img'] }, { minSteps: 0 }, { maxCfg: 0 }])(
        'identifies non-collection result criteria for filter controls: $mediaType$samplers$generationTypes$minSteps$maxCfg',
        (overrides) => {
            expect(hasNonCollectionResultFilters(createDefaultFilters(overrides))).toBe(true);
        }
    );

    it('excludes collection navigation scope from non-collection result criteria', () => {
        expect(hasNonCollectionResultFilters(createDefaultFilters({ collectionId: 'collection-1' }))).toBe(false);
        expect(hasActiveResultFilters(createDefaultFilters({ collectionId: 'collection-1' }))).toBe(true);
    });

    it('does not count view options or the open collection as collection rules', () => {
        const viewOnly = { showGrids: true, showIntermediates: true, showInvokeImageAssets: true, collectionId: 'collection-1' };
        expect(hasCollectionRules(createDefaultFilters(viewOnly))).toBe(false);
        expect(hasCollectionRules(createDefaultFilters({ ...viewOnly, searchQuery: '  ' }))).toBe(false);
        expect(hasCollectionRules(createDefaultFilters({ ...viewOnly, searchQuery: 'castle' }))).toBe(true);
        expect(hasCollectionRules(createDefaultFilters({ pinnedOnly: true }))).toBe(true);
    });

    it('prefetches only for unfiltered result browsing', () => {
        expect(shouldPrefetchResultPages(createDefaultFilters(), true, false, 1)).toBe(true);
        expect(shouldPrefetchResultPages(createDefaultFilters({ searchQuery: 'portrait' }), true, false, 1)).toBe(false);
        expect(shouldPrefetchResultPages(createDefaultFilters(), true, false, 3)).toBe(false);
        expect(shouldPrefetchResultPages(createDefaultFilters(), true, true, 1)).toBe(false);
    });
});
