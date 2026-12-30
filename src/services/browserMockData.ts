import {
    AIImage,
    AppSettings,
    Collection,
    FacetType,
    FilterState,
    GeneratorTool,
    LibraryScopeCounts,
    SmartCollection,
    SortOption,
    getEffectiveSourceKind,
} from '../types';
import type { AppState, IRepository } from './repository';
import type { Facets, LibraryStats, LibraryStatsSummary, ValidFacetNames } from './db/searchRepo';
import { getDateFilterBounds, getSearchDateBounds } from '../utils/dateFilters';
import { createDefaultAppSettings, inferPromptMaskingEnabled } from '../constants/defaultSettings';
import { getEffectiveDisplayTimestamp, imageMatchesDateBounds } from '../utils/imageDates';
import { isKnownInvokeImageAsset } from '../utils/invokeImageSource';
import { createDefaultFilters, getEffectiveImageKind, normalizeMediaTypeFilter } from '../utils/filterState';
import { addLibraryScopeCount, createEmptyLibraryScopeCounts } from '../utils/libraryScopeCounts';
import { getEffectiveMaskedKeywords, isImageMasked } from '../utils/maskingUtils';

const STORAGE_KEY = 'ambit_browser_mock_state_v1';
const MOCK_COUNT = 180;

const DEFAULT_SETTINGS: AppSettings = createDefaultAppSettings({
    hasCompletedOnboarding: true,
    autoCheckForUpdates: false,
    monitoredFolders: [
        { id: 'mock-folder-1', path: 'C:/Mock/ComfyUI/output', isActive: true, imageCount: MOCK_COUNT, variant: GeneratorTool.COMFYUI },
        { id: 'mock-folder-2', path: 'D:/Mock/A1111/outputs', isActive: true, imageCount: 42, variant: GeneratorTool.AUTOMATIC1111 },
    ],
    maskedKeywords: ['nsfw', 'blood', 'gore'],
    importOrphans: true,
    enableAutoThumbnailHealing: false,
    devMode: true,
});

interface BrowserMockPrivacyOptions {
    privacyEnabled: boolean;
    settings: AppSettings;
}

const MODELS = ['Flux.1 Dev', 'SDXL 1.0 Base', 'Pony Diffusion V6', 'Illustrious XL', 'DreamShaper 8'];
const LORAS = ['detail_tweaker_v1', 'cinematic_lighting', 'soft_portrait', 'isometric_world', 'lineart_boost'];
const EMBEDDINGS = ['easynegative', 'bad-hands-5', 'unaestheticXL'];
const CONTROL_NETS = ['control_v11p_sd15_canny', 'control_v11f1p_sd15_depth', 'control_openpose'];
const IP_ADAPTERS = ['ip-adapter-plus_sd15', 'ip-adapter-faceid_sd15'];
const SAMPLERS = ['DPM++ 2M Karras', 'Euler a', 'UniPC', 'DPM++ SDE'];
const PROMPTS = [
    'neon rain, reflective street, cinematic cyberpunk portrait',
    'quiet solarpunk garden city, glass towers, morning light',
    'fantasy character study, ornate armor, soft rim light',
    'cozy studio desk, concept art, warm practical lights',
    'surreal mountain observatory, clouds below, matte painting',
    'isometric workshop, tiny tools, clean product render',
];
const INVOKE_IMAGE_CATEGORIES = ['general', 'user', 'control', 'mask', 'other', 'future-category', undefined] as const;

// Token exception (docs/design-system.md): these hex values are mock image content and
// user-selected collection colours in browser mock data, not application UI colours.
const colorForIndex = (index: number): string => {
    const colors = ['#3b6f6a', '#8b5e34', '#5e6f9f', '#7b4f72', '#637047', '#9a5b54'];
    return colors[index % colors.length];
};

const makeImageDataUrl = (index: number, width: number, height: number): string => {
    const bg = colorForIndex(index);
    const accent = colorForIndex(index + 2);
    const label = `Ambit Mock ${index + 1}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${bg}"/><stop offset="1" stop-color="#18181b"/></linearGradient></defs>
<rect width="100%" height="100%" fill="url(#g)"/>
<circle cx="${Math.round(width * 0.75)}" cy="${Math.round(height * 0.22)}" r="${Math.round(Math.min(width, height) * 0.18)}" fill="${accent}" opacity="0.45"/>
<rect x="${Math.round(width * 0.1)}" y="${Math.round(height * 0.58)}" width="${Math.round(width * 0.8)}" height="${Math.round(height * 0.18)}" rx="10" fill="#ffffff" opacity="0.14"/>
<text x="50%" y="50%" fill="#f8fafc" font-family="Inter, Arial, sans-serif" font-size="${Math.max(20, Math.round(width / 18))}" font-weight="700" text-anchor="middle">${label}</text>
</svg>`;

    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
};

const createMockImages = (): AIImage[] => {
    const now = Date.now();

    return Array.from({ length: MOCK_COUNT }, (_, index) => {
        const isPhoto = index >= 120 && index < 150;
        const isOther = index >= 150;
        const isVideo = index >= 170;
        const sourceKind = isPhoto ? 'photograph' : isOther ? 'other' : 'generated';
        const isPortrait = index % 3 === 0;
        const width = isPortrait ? 832 : 1216;
        const height = isPortrait ? 1216 : 832;
        const tool = index % 5 === 0 ? GeneratorTool.AUTOMATIC1111 : index % 4 === 0 ? GeneratorTool.INVOKEAI : GeneratorTool.COMFYUI;
        const model = MODELS[index % MODELS.length];
        const prompt = PROMPTS[index % PROMPTS.length];
        const filename = isPhoto
            ? `mock_photo_${String(index - 119).padStart(4, '0')}.jpg`
            : isOther
              ? `mock_reference_${String(index - 149).padStart(4, '0')}.webp`
              : `mock_generation_${String(index + 1).padStart(4, '0')}.png`;
        const invokeImageCategory =
            tool === GeneratorTool.INVOKEAI ? INVOKE_IMAGE_CATEGORIES[Math.floor(index / 4) % INVOKE_IMAGE_CATEGORIES.length] : undefined;
        const timestamp = now - index * 6 * 60 * 60 * 1000;
        const captureDate = new Date(timestamp - 14 * 24 * 60 * 60 * 1000);
        const captureWallTimeMs = isPhoto
            ? Date.UTC(
                  captureDate.getFullYear(),
                  captureDate.getMonth(),
                  captureDate.getDate(),
                  captureDate.getHours(),
                  captureDate.getMinutes(),
                  captureDate.getSeconds()
              )
            : undefined;
        const pad = (value: number) => String(value).padStart(2, '0');
        const capturedAt = `${captureDate.getFullYear()}:${pad(captureDate.getMonth() + 1)}:${pad(captureDate.getDate())} ${pad(captureDate.getHours())}:${pad(captureDate.getMinutes())}:${pad(captureDate.getSeconds())}`;
        const loras = index % 2 === 0 ? [LORAS[index % LORAS.length]] : [];
        const embeddings = index % 7 === 0 ? [EMBEDDINGS[index % EMBEDDINGS.length]] : [];
        const controlNets = index % 6 === 0 ? [CONTROL_NETS[index % CONTROL_NETS.length]] : [];
        const ipAdapters = index % 9 === 0 ? [IP_ADAPTERS[index % IP_ADAPTERS.length]] : [];

        return {
            id: `mock_${index + 1}`,
            url: makeImageDataUrl(index, width, height),
            thumbnailUrl: makeImageDataUrl(index, 360, 360),
            microThumbnail: makeImageDataUrl(index, 48, 48),
            filename,
            fileSize: 1_200_000 + index * 17_321,
            timestamp,
            displayTimestamp: captureWallTimeMs ?? timestamp,
            detectedSourceKind: sourceKind,
            sourceKind,
            captureWallTimeMs,
            mediaType: isVideo ? 'video' : 'image',
            ...(isVideo
                ? {
                      mediaContainer: 'mp4',
                      mediaMimeType: 'video/mp4',
                      durationMs: 45_000 + index * 1_000,
                      videoCodec: 'h264',
                      videoProfile: 'High',
                      audioPresent: true,
                      audioCodec: 'aac',
                      frameRateNum: 30,
                      frameRateDen: 1,
                      rotationDegrees: 0 as const,
                      probeStatus: 'ready' as const,
                      playbackStatus: 'external_required' as const,
                  }
                : {}),
            photoMetadata: isPhoto
                ? {
                      capturedAt: { local: capturedAt, offset: index % 2 === 0 ? '+02:00' : null, subsecond: null },
                      captureTimeRaw: capturedAt,
                      cameraMake: index % 2 === 0 ? 'Fujifilm' : 'Sony',
                      cameraModel: index % 2 === 0 ? 'X-T5' : 'ILCE-7M4',
                      lensMake: index % 3 === 0 ? null : 'Mock Optics',
                      lensModel: index % 3 === 0 ? null : '35mm F1.8',
                      focalLengthMm: 35,
                      focalLength35Mm: 35,
                      apertureFNumber: 2.8,
                      exposureTimeSeconds: 0.004,
                      iso: 200 + (index % 4) * 100,
                      orientation: index % 2 === 0 ? 6 : 1,
                      artist: null,
                      copyright: null,
                      gpsLatitude: index % 5 === 0 ? 52.52 : null,
                      gpsLongitude: index % 5 === 0 ? 13.405 : null,
                  }
                : undefined,
            thumbnailVersion: 2,
            width,
            height,
            isFavorite: index % 8 === 0,
            isPinned: index % 19 === 0,
            isIntermediate: sourceKind === 'generated' && index % 11 === 0,
            userMasked: index % 37 === 0,
            notes: index % 10 === 0 ? 'Browser mock note for UI review.' : undefined,
            invokeImageName: tool === GeneratorTool.INVOKEAI ? filename : undefined,
            invokeImageCategory,
            invokeImageOrigin: tool === GeneratorTool.INVOKEAI ? (index % 2 === 0 ? 'internal' : 'external') : undefined,
            metadata:
                sourceKind === 'generated'
                    ? {
                          tool,
                          model,
                          seed: 100_000 + index * 1337,
                          steps: 18 + (index % 32),
                          cfg: Number((4 + (index % 8) * 0.5).toFixed(1)),
                          sampler: SAMPLERS[index % SAMPLERS.length],
                          positivePrompt: prompt,
                          negativePrompt: 'low quality, blurry, watermark',
                          workflowJson: tool === GeneratorTool.COMFYUI ? '{"mock":true,"nodes":[]}' : undefined,
                          rawParameters: `${prompt}\nSteps: ${18 + (index % 32)}, Sampler: ${SAMPLERS[index % SAMPLERS.length]}`,
                          loras,
                          embeddings,
                          controlNets,
                          ipAdapters,
                          generationType: index % 5 === 0 ? 'img2img' : 'txt2img',
                          isGrid: index % 17 === 0,
                          isIntermediate: index % 11 === 0,
                          modelHash: `mockhash${index % MODELS.length}`,
                      }
                    : {
                          tool: GeneratorTool.UNKNOWN,
                          model: 'Unknown',
                          steps: 0,
                          cfg: 0,
                          sampler: 'Unknown',
                          positivePrompt: '',
                          negativePrompt: '',
                          generationType: 'unknown',
                      },
        };
    });
};

const createMockCollections = (images: AIImage[]): Collection[] => [
    {
        id: 'mock_showcase',
        name: 'Mock Showcase',
        description: 'Static browser mock collection',
        imageIds: images.slice(0, 18).map((image) => image.id),
        count: 18,
        thumbnail: images[0]?.thumbnailUrl,
        color: '#3b6f6a',
        createdAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
        updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        isPinned: true,
        source: 'ambit',
    },
    {
        id: 'mock_favorites',
        name: 'Favorite Mock Images',
        description: 'Smart browser mock collection',
        imageIds: [],
        count: images.filter((image) => image.isFavorite).length,
        thumbnail: images.find((image) => image.isFavorite)?.thumbnailUrl,
        color: '#7b4f72',
        createdAt: Date.now() - 5 * 24 * 60 * 60 * 1000,
        updatedAt: Date.now() - 60 * 60 * 1000,
        source: 'ambit',
        filters: {
            searchQuery: '',
            models: [],
            tools: [],
            loras: [],
            embeddings: [],
            hypernetworks: [],
            samplers: [],
            generationTypes: [],
            controlNets: [],
            ipAdapters: [],
            dateRange: 'all',
            favoritesOnly: true,
            collectionId: null,
            showIntermediates: false,
            showGrids: false,
            showInvokeImageAssets: false,
        },
    },
];

const defaultState = (): AppState => {
    const images = createMockImages();
    return {
        images,
        collections: createMockCollections(images),
        smartCollections: [],
        settings: DEFAULT_SETTINGS,
        recentSearches: ['cinematic', 'flux', 'portrait'],
    };
};

interface BrowserMockState extends AppState {
    invokeBoardMemberships?: Record<string, string[]>;
}

let state: BrowserMockState = defaultState();

const normalizeMockSettings = (settings: Partial<AppSettings>): AppSettings =>
    createDefaultAppSettings({
        ...DEFAULT_SETTINGS,
        ...settings,
        // Omitted legacy media settings must be inferred from the raw remembered kind.
        libraryMediaType: settings.libraryMediaType,
        promptMaskingEnabled: inferPromptMaskingEnabled(settings),
    });

const loadStoredState = (): BrowserMockState => {
    if (typeof localStorage === 'undefined') return state;

    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (!saved) return state;
        const parsed = JSON.parse(saved) as Partial<BrowserMockState>;
        const savedSettings = parsed.settings ?? {};

        state = {
            ...state,
            ...parsed,
            images: state.images,
            settings: normalizeMockSettings(savedSettings),
            collections: parsed.collections?.length ? parsed.collections : state.collections,
            smartCollections: parsed.smartCollections ?? [],
            recentSearches: parsed.recentSearches ?? state.recentSearches,
        };
    } catch (error) {
        console.error('[BrowserMock] Failed to load mock state', error);
    }

    return state;
};

const persistState = (): void => {
    if (typeof localStorage === 'undefined') return;

    try {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                collections: state.collections,
                smartCollections: state.smartCollections,
                settings: state.settings,
                recentSearches: state.recentSearches,
                invokeBoardMemberships: state.invokeBoardMemberships,
            })
        );
    } catch (error) {
        console.error('[BrowserMock] Failed to persist mock state', error);
        throw error;
    }
};

export class BrowserMockRepository implements IRepository {
    async load(): Promise<AppState> {
        return loadStoredState();
    }

    async save(nextState: AppState): Promise<void> {
        state = {
            ...state,
            ...nextState,
            images: state.images,
            settings: normalizeMockSettings(nextState.settings),
        };
        persistState();
    }

    async update(updater: (currentState: AppState) => AppState): Promise<AppState> {
        const nextState = updater(loadStoredState());
        state = {
            ...state,
            ...nextState,
            images: state.images,
            settings: normalizeMockSettings(nextState.settings),
        };
        persistState();
        return state;
    }

    async schedulePurge(updater: (currentState: AppState) => AppState) {
        const transactionId = crypto.randomUUID();
        const nextState = await this.update(updater);
        return {
            transactionId,
            state: nextState,
            message: 'Browser mock library cleared for this session.',
        };
    }
}

export const getBrowserMockImages = (): AIImage[] => loadStoredState().images;

export const getBrowserMockCollections = (): Collection[] => {
    const current = loadStoredState();
    const collections = [...current.collections, ...current.smartCollections];
    return collections.map((collection) => ({
        ...collection,
        invokeNameOverridden: collection.invokeNameOverridden ?? false,
        count: getCollectionCount(collection, collections),
        thumbnail: collection.customThumbnail
            ? current.images.find((image) => image.id === collection.customThumbnail)?.thumbnailUrl
            : collection.thumbnail,
    }));
};

const getCollectionCount = (collection: Collection, collections: Collection[]): number => {
    if (collection.filters) {
        return filterImages(state.images, createDefaultFilters({ collectionId: collection.id }), collections).length;
    }

    return collection.imageIds.length;
};

const isSmartCollection = (collection: Collection): collection is SmartCollection => !!collection.filters;

const matchesSelectedValues = (values: string[] | undefined, selected: string[] | undefined, matchMode: 'any' | 'all' = 'any'): boolean => {
    if (!selected || selected.length === 0) return true;
    const lowerValues = new Set((values ?? []).map((value) => value.toLowerCase()));
    const matches = (value: string) => lowerValues.has(value.toLowerCase());
    return matchMode === 'all' ? selected.every(matches) : selected.some(matches);
};

interface BrowserSearchToken {
    term: string;
    isNegative: boolean;
    isOrOperator: boolean;
}

const tokenizeBrowserSearchQuery = (query: string): BrowserSearchToken[] => {
    const termRegex = /(-|!)?("(?:[^"\\]|\\.)*"|\S+)/g;
    const tokens: BrowserSearchToken[] = [];
    let match: RegExpExecArray | null;

    while ((match = termRegex.exec(query)) !== null) {
        const isNegative = !!match[1];
        const rawTerm = match[2];
        const isQuoted = rawTerm.startsWith('"') && rawTerm.endsWith('"');
        const term = isQuoted ? rawTerm.slice(1, -1).replace(/\\"/g, '"') : rawTerm;

        tokens.push({
            term,
            isNegative,
            isOrOperator: !isNegative && !isQuoted && term.toLowerCase() === 'or',
        });
    }

    return tokens;
};

const isPositivePromptSearchToken = (token: BrowserSearchToken): boolean => {
    const lowerTerm = token.term.toLowerCase();
    return !token.isNegative && !token.isOrOperator && !(lowerTerm.includes(':') && !lowerTerm.startsWith(':'));
};

const includesText = (value: string | number | undefined, term: string): boolean =>
    value !== undefined && String(value).toLowerCase().includes(term);

const matchesNumberExpression = (value: number | undefined, expression: string): boolean => {
    if (value === undefined) return false;
    if (expression.startsWith('>')) return value > Number(expression.slice(1));
    if (expression.startsWith('<')) return value < Number(expression.slice(1));
    return value === Number(expression);
};

const matchesScopedSearchToken = (image: AIImage, token: BrowserSearchToken): boolean | null => {
    const lowerTerm = token.term.toLowerCase();
    if (!lowerTerm.includes(':') || lowerTerm.startsWith(':')) return null;

    const separatorIndex = lowerTerm.indexOf(':');
    const key = lowerTerm.slice(0, separatorIndex);
    const val = lowerTerm.slice(separatorIndex + 1);

    const haystack = [
        image.filename,
        image.notes,
        image.metadata.model,
        image.metadata.tool,
        image.metadata.positivePrompt,
        image.metadata.negativePrompt,
        ...(image.metadata.loras ?? []),
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    let matched: boolean | null = null;
    const dateBounds = getSearchDateBounds(key, val);
    if (dateBounds) matched = imageMatchesDateBounds(image, dateBounds);
    else if (key === 'steps') matched = matchesNumberExpression(image.metadata.steps, val);
    else if (key === 'cfg') matched = matchesNumberExpression(image.metadata.cfg, val);
    else if (key === 'w' || key === 'width') matched = matchesNumberExpression(image.width, val);
    else if (key === 'h' || key === 'height') matched = matchesNumberExpression(image.height, val);
    else if (key === 'model') matched = includesText(image.metadata.model, val);
    else if (key === 'seed') matched = includesText(image.metadata.seed, val);
    else if (key === 'neg' || key === 'negative') matched = includesText(image.metadata.negativePrompt, val);
    else if (key === 'file' || key === 'filename' || key === 'path') matched = includesText(image.filename, val);
    else if (key === 'all') matched = haystack.includes(val);
    else if (key === 'sampler') matched = includesText(image.metadata.sampler, val);
    else if (key === 'tool') matched = includesText(image.metadata.tool, val);
    else if (key === 'lora') matched = (image.metadata.loras ?? []).some((name) => includesText(name, val));
    else if (key === 'cn' || key === 'controlnet') matched = (image.metadata.controlNets ?? []).some((name) => includesText(name, val));
    else if (key === 'ip' || key === 'ipadapter') matched = (image.metadata.ipAdapters ?? []).some((name) => includesText(name, val));
    else if (key === 'upscaled') matched = Boolean(image.metadata.upscaled) === (val === 'true');

    if (matched === null) return null;
    return token.isNegative ? !matched : matched;
};

const matchesSearchToken = (image: AIImage, token: BrowserSearchToken): boolean | null => {
    const scopedMatch = matchesScopedSearchToken(image, token);
    if (scopedMatch !== null) return scopedMatch;

    const prompt = image.metadata.positivePrompt.toLowerCase();
    const term = token.term.toLowerCase();
    const matched = prompt.includes(term);
    return token.isNegative ? !matched : matched;
};

const matchesSearchQuery = (image: AIImage, query: string): boolean => {
    const tokens = tokenizeBrowserSearchQuery(query);
    let index = 0;

    while (index < tokens.length) {
        const token = tokens[index];
        if (token.isOrOperator) {
            index += 1;
            continue;
        }

        if (isPositivePromptSearchToken(token)) {
            const prompt = image.metadata.positivePrompt.toLowerCase();
            const groupTerms = [token.term.toLowerCase()];
            let nextIndex = index + 1;

            while (nextIndex + 1 < tokens.length && tokens[nextIndex].isOrOperator && isPositivePromptSearchToken(tokens[nextIndex + 1])) {
                groupTerms.push(tokens[nextIndex + 1].term.toLowerCase());
                nextIndex += 2;
            }

            if (!groupTerms.some((term) => prompt.includes(term))) return false;
            index = nextIndex;
            continue;
        }

        const matched = matchesSearchToken(image, token);
        if (matched === false) return false;
        index += 1;
    }

    return true;
};

const filterImages = (
    images: AIImage[],
    filters: FilterState,
    collections: Collection[],
    excludeScopeFilters = false,
    applyVisibilityFilters = true,
    privacy?: BrowserMockPrivacyOptions
): AIImage[] => {
    const text = filters.searchQuery.trim().toLowerCase();
    const dateBounds = getDateFilterBounds(filters);
    const hasGlobalDateFilter = dateBounds.start !== undefined || dateBounds.end !== undefined;
    const mediaType = normalizeMediaTypeFilter(filters.mediaType, filters.sourceKind);
    const imageKind = getEffectiveImageKind(filters);
    const maskedKeywords = privacy ? getEffectiveMaskedKeywords(privacy.settings) : [];
    const selectedCollection = filters.collectionId ? collections.find((collection) => collection.id === filters.collectionId) : null;
    const collectionIds = selectedCollection && !selectedCollection.filters ? new Set(selectedCollection.imageIds) : null;
    const smartFilters = selectedCollection?.filters
        ? {
              ...selectedCollection.filters,
              collectionId: null,
              ...(hasGlobalDateFilter ? { dateRange: 'all' as const, dateFrom: undefined, dateTo: undefined } : {}),
          }
        : null;
    const smartMatches = smartFilters
        ? new Set(filterImages(images, smartFilters, collections, false, false, privacy).map((image) => image.id))
        : null;
    const smartExclusions = smartFilters ? new Set(selectedCollection?.manualExclusions) : null;

    return images.filter((image) => {
        if (image.isDeleted) return false;
        if (privacy?.privacyEnabled && privacy.settings.maskingMode === 'hide' && isImageMasked(image, true, maskedKeywords)) return false;
        if (!excludeScopeFilters && mediaType !== 'all' && (image.mediaType ?? 'image') !== mediaType) return false;
        if (applyVisibilityFilters && !filters.showIntermediates && (image.isIntermediate || image.metadata.isIntermediate)) return false;
        if (applyVisibilityFilters && !filters.showGrids && image.metadata.isGrid) return false;
        if (applyVisibilityFilters && !filters.showInvokeImageAssets && isKnownInvokeImageAsset(image.invokeImageCategory)) return false;
        if (filters.favoritesOnly && !image.isFavorite) return false;
        if (filters.pinnedOnly && !image.isPinned) return false;
        if (!excludeScopeFilters && imageKind !== 'all' && getEffectiveSourceKind(image) !== imageKind) return false;
        if (!imageMatchesDateBounds(image, dateBounds)) return false;
        if (collectionIds && !collectionIds.has(image.id)) return false;
        if (smartMatches && !smartMatches.has(image.id)) return false;
        if (smartExclusions?.has(image.id)) return false;
        if (!matchesSelectedValues([image.metadata.model], filters.models)) return false;
        if (!matchesSelectedValues([image.metadata.tool], filters.tools)) return false;
        if (!matchesSelectedValues(image.metadata.loras, filters.loras, filters.matchModes?.loras)) return false;
        if (!matchesSelectedValues(image.metadata.embeddings, filters.embeddings, filters.matchModes?.embeddings)) return false;
        if (!matchesSelectedValues(image.metadata.hypernetworks, filters.hypernetworks, filters.matchModes?.hypernetworks)) return false;
        if (!matchesSelectedValues(image.metadata.controlNets, filters.controlNets, filters.matchModes?.controlNets)) return false;
        if (!matchesSelectedValues(image.metadata.ipAdapters, filters.ipAdapters, filters.matchModes?.ipAdapters)) return false;
        if (!matchesSelectedValues([image.metadata.sampler], filters.samplers)) return false;
        if (!matchesSelectedValues([image.metadata.generationType ?? 'unknown'], filters.generationTypes)) return false;
        if (filters.minSteps !== undefined && image.metadata.steps < filters.minSteps) return false;
        if (filters.maxSteps !== undefined && image.metadata.steps > filters.maxSteps) return false;
        if (filters.minCfg !== undefined && image.metadata.cfg < filters.minCfg) return false;
        if (filters.maxCfg !== undefined && image.metadata.cfg > filters.maxCfg) return false;

        if (text && !matchesSearchQuery(image, text)) return false;

        return true;
    });
};

const sortImages = (images: AIImage[], sortOption: SortOption): AIImage[] => {
    const sorted = [...images];
    sorted.sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        switch (sortOption) {
            case 'date_asc':
                return getEffectiveDisplayTimestamp(a) - getEffectiveDisplayTimestamp(b) || a.id.localeCompare(b.id);
            case 'name_asc':
                return a.filename.localeCompare(b.filename);
            case 'name_desc':
                return b.filename.localeCompare(a.filename);
            case 'size_asc':
                return (a.fileSize ?? 0) - (b.fileSize ?? 0);
            case 'size_desc':
                return (b.fileSize ?? 0) - (a.fileSize ?? 0);
            case 'date_desc':
            default:
                return getEffectiveDisplayTimestamp(b) - getEffectiveDisplayTimestamp(a) || b.id.localeCompare(a.id);
        }
    });
    return sorted;
};

export const searchBrowserMockImages = (
    filters: FilterState,
    sortOption: SortOption,
    limit: number,
    cursorId?: string,
    privacy?: BrowserMockPrivacyOptions
): { images: AIImage[]; totalCount: number; globalCount: number } => {
    const current = loadStoredState();
    const collections = getBrowserMockCollections();
    const filtered = sortImages(filterImages(current.images, filters, collections, false, true, privacy), sortOption);
    const start = cursorId ? Math.max(0, filtered.findIndex((image) => image.id === cursorId) + 1) : 0;
    return {
        images: filtered.slice(start, start + limit),
        totalCount: filtered.length,
        globalCount: current.images.filter(
            (image) =>
                !image.isDeleted &&
                !(
                    privacy?.privacyEnabled &&
                    privacy.settings.maskingMode === 'hide' &&
                    isImageMasked(image, true, getEffectiveMaskedKeywords(privacy.settings))
                )
        ).length,
    };
};

/** Contextual dropdown counts are optional work, separate from gallery retrieval. */
export const getBrowserMockScopeCounts = (filters: FilterState, privacy?: BrowserMockPrivacyOptions): LibraryScopeCounts => {
    const current = loadStoredState();
    const images = filterImages(
        current.images,
        { ...filters, mediaType: 'all', sourceKind: 'all' },
        getBrowserMockCollections(),
        true,
        true,
        privacy
    );
    const counts = createEmptyLibraryScopeCounts();
    images.forEach((image) => addLibraryScopeCount(counts, image.mediaType, getEffectiveSourceKind(image)));
    return counts;
};

export const getBrowserMockScopeAvailability = (filters: FilterState, privacy: BrowserMockPrivacyOptions): LibraryScopeCounts => {
    const current = loadStoredState();
    const visibilityFilters = createDefaultFilters({
        showIntermediates: filters.showIntermediates,
        showGrids: filters.showGrids,
        showInvokeImageAssets: filters.showInvokeImageAssets,
    });
    const counts = createEmptyLibraryScopeCounts();
    filterImages(current.images, visibilityFilters, getBrowserMockCollections(), false, true, privacy).forEach((image) =>
        addLibraryScopeCount(counts, image.mediaType, getEffectiveSourceKind(image))
    );
    return counts;
};

const buildFacetItems = (images: AIImage[], type: FacetType) => {
    const counts = new Map<string, number>();
    const add = (value: string | undefined) => {
        if (!value) return;
        counts.set(value, (counts.get(value) ?? 0) + 1);
    };

    images.forEach((image) => {
        if (type === 'checkpoints') add(image.metadata.model);
        if (type === 'tools') add(image.metadata.tool);
        if (type === 'loras') image.metadata.loras?.forEach(add);
        if (type === 'embeddings') image.metadata.embeddings?.forEach(add);
        if (type === 'hypernetworks') image.metadata.hypernetworks?.forEach(add);
        if (type === 'controlNets') image.metadata.controlNets?.forEach(add);
        if (type === 'ipAdapters') image.metadata.ipAdapters?.forEach(add);
    });

    return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name, count]) => ({ name, count, lastUsedAt: Date.now() - count * 1000 }));
};

const getFacetSourceFilters = (filters: FilterState, type: FacetType): FilterState => {
    if (type === 'checkpoints' && filters.models.length > 0) {
        return { ...filters, models: [] };
    }
    if (type === 'tools' && filters.tools.length > 0 && filters.matchModes?.tools !== 'all') {
        return { ...filters, tools: [] };
    }
    if (type === 'loras' && filters.loras.length > 0 && filters.matchModes?.loras !== 'all') {
        return { ...filters, loras: [] };
    }
    if (type === 'embeddings' && filters.embeddings.length > 0 && filters.matchModes?.embeddings !== 'all') {
        return { ...filters, embeddings: [] };
    }
    if (type === 'hypernetworks' && filters.hypernetworks.length > 0 && filters.matchModes?.hypernetworks !== 'all') {
        return { ...filters, hypernetworks: [] };
    }
    if (type === 'controlNets' && filters.controlNets.length > 0 && filters.matchModes?.controlNets !== 'all') {
        return { ...filters, controlNets: [] };
    }
    if (type === 'ipAdapters' && filters.ipAdapters.length > 0 && filters.matchModes?.ipAdapters !== 'all') {
        return { ...filters, ipAdapters: [] };
    }

    return filters;
};

export const getBrowserMockFacets = (filters?: FilterState): Facets => {
    const current = loadStoredState();
    const collections = getBrowserMockCollections();
    const sourceFor = (type: FacetType) =>
        filters ? filterImages(current.images, getFacetSourceFilters(filters, type), collections) : current.images;
    const tools = buildFacetItems(sourceFor('tools'), 'tools').map((item) => item.name);

    return {
        checkpoints: buildFacetItems(sourceFor('checkpoints'), 'checkpoints'),
        loras: buildFacetItems(sourceFor('loras'), 'loras'),
        embeddings: buildFacetItems(sourceFor('embeddings'), 'embeddings'),
        hypernetworks: buildFacetItems(sourceFor('hypernetworks'), 'hypernetworks'),
        controlNets: buildFacetItems(sourceFor('controlNets'), 'controlNets'),
        ipAdapters: buildFacetItems(sourceFor('ipAdapters'), 'ipAdapters'),
        tools,
    };
};

export const getBrowserMockStatsSummary = (filters: FilterState): LibraryStatsSummary => {
    const current = loadStoredState();
    const images = filterImages(current.images, filters, getBrowserMockCollections());
    const recordedSteps = images.map((image) => image.metadata.steps).filter((steps) => steps > 0);
    const modelCounts = new Map<string, number>();

    images.forEach((image) => {
        modelCounts.set(image.metadata.model, (modelCounts.get(image.metadata.model) ?? 0) + 1);
    });

    return {
        totalItems: images.length,
        totalImages: images.filter((image) => (image.mediaType ?? 'image') === 'image').length,
        totalVideos: images.filter((image) => image.mediaType === 'video').length,
        totalBytes: images.reduce((sum, image) => sum + (image.fileSize ?? 0), 0),
        totalGenerations: images.length,
        avgSteps: recordedSteps.length ? Math.round(recordedSteps.reduce((sum, steps) => sum + steps, 0) / recordedSteps.length) : 0,
        estSizeMB: (images.reduce((sum, image) => sum + (image.fileSize ?? 0), 0) / (1024 * 1024)).toFixed(1),
        modelStats: Array.from(modelCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .map(([name, count]) => ({ name, fullName: name, count })),
    };
};

export const getBrowserMockKeywordStats = (filters: FilterState): LibraryStats['keywordStats'] => {
    const current = loadStoredState();
    const images = filterImages(current.images, filters, getBrowserMockCollections());
    const keywordCounts = new Map<string, number>();

    images.forEach((image) => {
        image.metadata.positivePrompt
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .forEach((word) => {
                if (word.length > 3) keywordCounts.set(word, (keywordCounts.get(word) ?? 0) + 1);
            });
    });

    return Array.from(keywordCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40)
        .map(([text, value]) => ({ text, value }));
};

export const getBrowserMockStats = (filters: FilterState): LibraryStats => {
    const summary = getBrowserMockStatsSummary(filters);
    return {
        ...summary,
        keywordStats: getBrowserMockKeywordStats(filters),
    };
};

export const getBrowserMockValidFacetNames = (filters: FilterState): ValidFacetNames => {
    const facets = getBrowserMockFacets(filters);
    return {
        checkpoints: facets.checkpoints.map((item) => item.name),
        loras: facets.loras.map((item) => item.name),
        embeddings: facets.embeddings.map((item) => item.name),
        hypernetworks: facets.hypernetworks.map((item) => item.name),
        tools: facets.tools,
        controlNets: facets.controlNets.map((item) => item.name),
        ipAdapters: facets.ipAdapters.map((item) => item.name),
    };
};

export const setBrowserMockInvokeMembershipSnapshot = (collectionId: string, imageIds: string[]): void => {
    loadStoredState();
    state.invokeBoardMemberships = { ...state.invokeBoardMemberships, [collectionId]: [...imageIds] };
    persistState();
};

export const getBrowserMockInvokeMembershipSnapshot = (collectionId: string): string[] => [
    ...(loadStoredState().invokeBoardMemberships?.[collectionId] ?? []),
];

export const upsertBrowserMockCollection = (collection: Partial<Collection> & { id: string; name: string }): void => {
    const collections = getBrowserMockCollections();
    const existingIndex = collections.findIndex((item) => item.id === collection.id);
    const existing = collections[existingIndex];
    const { imageIds, createdAt, ...collectionFields } = collection;
    const next: Collection = {
        source: 'ambit',
        ...existing,
        ...collectionFields,
        imageIds: imageIds ?? existing?.imageIds ?? [],
        createdAt: createdAt ?? existing?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
    };

    const nextCollections =
        existingIndex >= 0 ? collections.map((item) => (item.id === collection.id ? next : item)) : [...collections, next];

    state.collections = nextCollections.filter((item) => !isSmartCollection(item));
    state.smartCollections = nextCollections.filter(isSmartCollection);
    persistState();
};

export const deleteBrowserMockCollection = (id: string): void => {
    state.collections = state.collections.filter((collection) => collection.id !== id);
    state.smartCollections = state.smartCollections.filter((collection) => collection.id !== id);
    persistState();
};

export const countBrowserMockImagesLeavingCollection = (collectionId: string, nextRules: FilterState | undefined): number => {
    const { images } = loadStoredState();
    const collections = getBrowserMockCollections();
    const nextCollections = collections.map((item) => (item.id === collectionId ? { ...item, filters: nextRules } : item));
    const isNormal = !collections.find((item) => item.id === collectionId)?.filters;
    const view = createDefaultFilters({
        collectionId,
        showGrids: isNormal,
        showIntermediates: isNormal,
        showInvokeImageAssets: isNormal,
    });
    const staying = new Set(filterImages(images, view, nextCollections).map((image) => image.id));
    return filterImages(images, view, collections).filter((image) => !staying.has(image.id)).length;
};

export const addBrowserMockImagesToCollection = (collectionId: string, imageIds: string[]): void => {
    const collection = getBrowserMockCollections().find((item) => item.id === collectionId);
    if (!collection) return;
    const addedIds = new Set(imageIds);
    upsertBrowserMockCollection({
        ...collection,
        imageIds: Array.from(new Set([...collection.imageIds, ...imageIds])),
        manualExclusions: collection.filters
            ? (collection.manualExclusions ?? []).filter((id) => !addedIds.has(id))
            : collection.manualExclusions,
    });
};

export const removeBrowserMockImagesFromCollection = (collectionId: string, imageIds: string[]): void => {
    const removeIds = new Set(imageIds);
    const collection = getBrowserMockCollections().find((item) => item.id === collectionId);
    if (!collection) return;
    upsertBrowserMockCollection({
        ...collection,
        imageIds: collection.imageIds.filter((id) => !removeIds.has(id)),
        manualExclusions: collection.filters
            ? Array.from(new Set([...(collection.manualExclusions ?? []), ...imageIds]))
            : collection.manualExclusions,
    });
};

export const updateBrowserMockImage = (id: string, update: Partial<AIImage>): void => {
    state.images = state.images.map((image) => (image.id === id ? { ...image, ...update } : image));
};

export const deleteBrowserMockImages = (ids: string[]): void => {
    const deletedIds = new Set(ids);
    state.images = state.images.filter((image) => !deletedIds.has(image.id));
    state.collections = state.collections.map((collection) => ({
        ...collection,
        imageIds: collection.imageIds.filter((id) => !deletedIds.has(id)),
    }));
    state.smartCollections = state.smartCollections.map((collection) => ({
        ...collection,
        imageIds: collection.imageIds.filter((id) => !deletedIds.has(id)),
    }));
    persistState();
};
