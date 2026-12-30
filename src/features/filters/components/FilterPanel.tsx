import * as React from 'react';
import {
    Filter,
    ExternalLink,
    FolderOpen,
    Sliders,
    Puzzle,
    Save,
    FolderSearch,
    Images,
    HardDrive,
    Layers3,
    type LucideIcon,
} from 'lucide-react';
import { AIImage, FilterState, type SmartCollection } from '../../../types';
import { useSearch } from '../../../contexts/SearchContext';
import { useCollections } from '../../../contexts/CollectionContext';
import { CollectionsSection } from './CollectionsSection';

import { ParameterSection } from './ParameterSection';
import { GeneratorSection } from './GeneratorSection';
import { ResourceSection, type AssetScope } from './ResourceSection';
import type { FacetItem } from '../../../services/db/searchRepo';
import { DateRangeSection } from './DateRangeSection';
import { getDateFilterLabel } from '../../../utils/dateFilters';
import { GuidanceSection } from './GuidanceSection';
import { APP_NAME } from '../../../constants/app';
import { REPOSITORY_URL } from '../../../constants/support';
import { useAppVersion } from '../../../hooks/useAppVersion';
import { openExternalUrl } from '../../../utils/externalLinks';
import { TooltipButton } from '../../../components/ui/InfoTooltip';
import { hasNonCollectionResultFilters, normalizeCollectionScope } from '../../../utils/filterState';
import { isOwnerSwitchPending, useInvokeOwnerScopeStore } from '../../../stores/invokeOwnerScopeStore';

interface FilterPanelProps {
    isInvokeCollectionCatchupPending?: boolean;
    filters: FilterState;
    setFilters: React.Dispatch<React.SetStateAction<FilterState>>;
    filteredImages?: AIImage[];
    onCreateCollection: (name: string) => void;
    onSaveSmartCollection: (name: string, filters: FilterState) => void;
    onDeleteSmartCollection: (id: string) => void;
    onDropOnCollection?: (collectionId: string, data: string) => void;
    onRenameCollection?: (colId: string, newName: string) => void;
    onDeleteCollection?: (colId: string) => void;
    onToggleArchiveCollection?: (colId: string) => void;
    onTogglePinCollection?: (colId: string) => void;
    onSetCollectionColor?: (colId: string, color: string | undefined) => void;
    onPlayCollection?: (colId: string) => void;
    onExportCollection?: (colId: string) => void;
    onResetCollectionThumbnail?: (colId: string) => void;
    onEditCollection?: (colId: string) => void;
    onUpdateCollectionFilters?: (colId: string, filters: FilterState) => void;
    onOpenResourceFolders?: () => void;
    isVisible?: boolean;
    className?: string;
}

type FilterTab = 'organize' | 'generate' | 'resources';

export const FilterPanel: React.FC<FilterPanelProps> = ({
    isInvokeCollectionCatchupPending = false,
    filteredImages: _filteredImages,
    onCreateCollection,
    onSaveSmartCollection,
    onDeleteSmartCollection: _onDeleteSmartCollection,
    onDropOnCollection,
    onRenameCollection,
    onDeleteCollection,
    onToggleArchiveCollection,
    onTogglePinCollection,
    onSetCollectionColor,
    onPlayCollection,
    onExportCollection,
    onResetCollectionThumbnail,
    onEditCollection,
    onUpdateCollectionFilters,
    onOpenResourceFolders,
    isVisible = true,
    className,
}) => {
    const appVersion = useAppVersion();
    const ownerSwitchPending = useInvokeOwnerScopeStore(isOwnerSwitchPending);

    const {
        filters: storeFilters,
        setFilters: setStoreFilters,
        facets,
        isFacetsLoading,
        clearAllFilters,
        validFacetNames,
        assetScope,
        setAssetScope,
        setFacetDrilldownActive,
    } = useSearch();

    // Contexts
    const { collections, smartCollections } = useCollections();

    // Prefer store values, fallback to props (migrating)
    const filters = storeFilters;
    const setFilters = setStoreFilters;

    // loadFacet is now provided by context
    // const loadFacet = ... removed

    const [activeTab, setActiveTab] = React.useState<FilterTab>('organize');

    React.useEffect(() => {
        const needsDrilldownFacets = isVisible && (activeTab === 'resources' || activeTab === 'generate');
        setFacetDrilldownActive(needsDrilldownFacets);

        return () => setFacetDrilldownActive(false);
    }, [activeTab, isVisible, setFacetDrilldownActive]);

    // Section expansion states (internal to tabs now)
    const [expanded, setExpanded] = React.useState<Record<string, boolean>>({
        collections: true,
        smart: true,
        params: true,
        generator: true,
        checkpoints: true,
        resources: true,
        embeddings: false,
        hypernetworks: false,
        controlNets: false,
        ipAdapters: false,
        guidance: true,
        date: true,
    });
    const toggleSection = (section: string) => {
        setExpanded((prev) => ({ ...prev, [section]: !prev[section] }));
        // All facet data is loaded upfront, no lazy loading needed
    };

    // Quick Update Logic
    const allCols = React.useMemo(() => [...collections, ...smartCollections], [collections, smartCollections]);
    const activeSmartCol = React.useMemo(
        () =>
            filters.collectionId
                ? (allCols.find(
                      (collection): collection is SmartCollection =>
                          collection.id === filters.collectionId && collection.filters !== undefined
                  ) ?? null)
                : null,
        [filters.collectionId, allCols]
    );
    // Check for Manual Edits (ignoring the collection ID itself)
    const hasManualEdits = hasNonCollectionResultFilters(filters);

    // The Update Button should show if we are in a smart collection AND have added manual edits.
    const showUpdateButton = activeSmartCol && hasManualEdits;
    const savedScope = activeSmartCol ? normalizeCollectionScope(activeSmartCol.filters) : null;
    const manualScope = normalizeCollectionScope(filters);
    const scopeConflicts =
        !!savedScope &&
        ((savedScope.mediaType !== 'all' && manualScope.mediaType !== 'all' && savedScope.mediaType !== manualScope.mediaType) ||
            (savedScope.sourceKind !== 'all' && manualScope.sourceKind !== 'all' && savedScope.sourceKind !== manualScope.sourceKind));

    const handleQuickUpdate = () => {
        if (!activeSmartCol || !savedScope || scopeConflicts) return;
        if (activeSmartCol && onUpdateCollectionFilters) {
            // MERGE Logic:
            // We want to ADD manual filters to the existing smart rules.
            // For lists (models, etc.), we UNION them.
            // For scalars (searchQuery), we OVERWRITE if manual is set (user intent to change).

            const saved = savedScope;
            const manual = manualScope;
            const hasManualDateFilter = !!getDateFilterLabel(manual);

            const mergedFilters: FilterState = {
                ...saved, // Start with saved rules
                // Concatenate scalars if manual is set (Additive refinement)
                searchQuery: [saved.searchQuery, manual.searchQuery].filter(Boolean).join(' ').trim(),
                sourceKind: manual.sourceKind !== 'all' ? manual.sourceKind : saved.sourceKind,
                dateRange: hasManualDateFilter ? manual.dateRange : saved.dateRange,
                dateFrom: hasManualDateFilter ? manual.dateFrom : saved.dateFrom,
                dateTo: hasManualDateFilter ? manual.dateTo : saved.dateTo,
                favoritesOnly: manual.favoritesOnly || !!saved.favoritesOnly,
                pinnedOnly: manual.pinnedOnly || !!saved.pinnedOnly,
                mediaType: manual.mediaType && manual.mediaType !== 'all' ? manual.mediaType : saved.mediaType,
                minSteps: manual.minSteps || saved.minSteps,
                maxSteps: manual.maxSteps || saved.maxSteps,
                minCfg: manual.minCfg || saved.minCfg,
                maxCfg: manual.maxCfg || saved.maxCfg,

                // Union Lists
                models: Array.from(new Set([...saved.models, ...manual.models])),
                tools: Array.from(new Set([...saved.tools, ...manual.tools])),
                loras: Array.from(new Set([...saved.loras, ...manual.loras])),
                embeddings: Array.from(new Set([...saved.embeddings, ...manual.embeddings])),
                hypernetworks: Array.from(new Set([...saved.hypernetworks, ...manual.hypernetworks])),
                controlNets: Array.from(new Set([...saved.controlNets, ...manual.controlNets])),
                ipAdapters: Array.from(new Set([...saved.ipAdapters, ...manual.ipAdapters])),

                // Keep Collection ID? Usually filters object for a collection definition doesn't contain its own ID or 'collectionId'.
                // But FilterState might. Let's explicitly NOT include collectionId in the saved rule "payload" if possible,
                // but types might require it.
                // However, onUpdateCollectionFilters generally treats this as the "rules blob".
                // We'll pass it as is, strict type compliance.
                collectionId: null, // Don't save circular self-ref
                showGrids: saved.showGrids, // Preserve
                showIntermediates: saved.showIntermediates, // Preserve
                showInvokeImageAssets: saved.showInvokeImageAssets, // Preserve
            };

            onUpdateCollectionFilters(activeSmartCol.id, mergedFilters);

            // Clear manual edits immediately so the UI reflects "Saved" state
            // and the Update button disappears.
            setFilters((prev) => ({
                ...prev,
                searchQuery: '',
                models: [],
                tools: [],
                loras: [],
                embeddings: [],
                hypernetworks: [],
                dateRange: 'all',
                dateFrom: undefined,
                dateTo: undefined,
                favoritesOnly: false,
                pinnedOnly: false,
                mediaType: 'all',
                sourceKind: 'all',
                minSteps: undefined,
                maxSteps: undefined,
                minCfg: undefined,
                maxCfg: undefined,
                controlNets: [],
                ipAdapters: [],
                // Preserve collectionId and view options
            }));
        } else {
            // Fallback
            onSaveSmartCollection(activeSmartCol.name, filters);
        }
    };

    // Collection membership is navigation scope; this action clears only result filters.
    const isDirty = hasManualEdits;

    // Tab-Specific Dirty Checks (for dot indicators)
    // Note: dateRange is NOT included in isOrganizeDirty because Date Range is a global section in the footer, not part of Organize tab
    const isOrganizeDirty = !!(filters.collectionId || filters.favoritesOnly || filters.pinnedOnly);
    const isGenerateDirty = !!(
        filters.tools.length > 0 ||
        filters.minSteps ||
        filters.maxSteps ||
        filters.minCfg ||
        filters.maxCfg ||
        (filters.samplers && filters.samplers.length > 0) ||
        (filters.generationTypes && filters.generationTypes.length > 0) ||
        filters.controlNets.length > 0 ||
        filters.ipAdapters.length > 0
    );
    const isResourcesDirty = !!(
        filters.models.length > 0 ||
        filters.loras.length > 0 ||
        (filters.embeddings && filters.embeddings.length > 0) ||
        (filters.hypernetworks && filters.hypernetworks.length > 0) ||
        filters.controlNets.length > 0 ||
        filters.ipAdapters.length > 0
    );

    const allResourceItems = React.useMemo(
        () => [
            ...facets.checkpoints,
            ...facets.loras,
            ...facets.embeddings,
            ...facets.hypernetworks,
            ...facets.controlNets,
            ...facets.ipAdapters,
        ],
        [facets]
    );

    const hasLocalDiskAssets = React.useMemo(() => allResourceItems.some((item) => item.isLocalDisk), [allResourceItems]);

    const hasScopedResourceItems = React.useCallback(
        (items: FacetItem[]) => {
            if (assetScope === 'used') return items.some((item) => item.count > 0);
            if (assetScope === 'local') return items.some((item) => item.isLocalDisk);
            return items.some((item) => item.count > 0 || item.isLocalDisk);
        },
        [assetScope]
    );

    const validNamesForScope = React.useCallback((names: string[] | undefined) => (assetScope === 'used' ? names : null), [assetScope]);

    const assetScopeOptions: { id: AssetScope; label: string; icon: LucideIcon }[] = [
        { id: 'used', label: 'Used in Library', icon: Images },
        { id: 'local', label: 'Local on Disk', icon: HardDrive },
        { id: 'all', label: 'All Assets', icon: Layers3 },
    ];
    const showLocalEmptyState = assetScope === 'local' && !isFacetsLoading && !hasLocalDiskAssets;
    const showResourceLists = assetScope !== 'local' || hasLocalDiskAssets || isFacetsLoading;

    return (
        <div
            aria-hidden={!isVisible}
            inert={isVisible ? undefined : true}
            className={`bg-white/90 dark:bg-zinc-900/95 backdrop-blur-xl border border-gray-200 dark:border-white/10 rounded-3xl flex flex-col h-full transition-all duration-500 ease-spring shadow-2xl ${isVisible ? 'w-72 opacity-100 translate-x-0' : 'w-0 opacity-0 -translate-x-4 overflow-hidden'} ${className}`}
        >
            {/* Header */}
            <div className="p-4 border-b border-gray-200 dark:border-white/10 flex items-center justify-between min-w-[18rem]">
                <div className="flex items-center gap-2 h-7">
                    <Filter className="w-4 h-4 text-sage-600 dark:text-sage-300" />
                    <h2 className="font-bold text-sm text-gray-800 dark:text-gray-200 uppercase tracking-wider">Library</h2>
                </div>

                <div className="flex items-center gap-2">
                    {showUpdateButton && !ownerSwitchPending && (
                        <TooltipButton
                            label="Update"
                            content={
                                scopeConflicts
                                    ? 'This scope conflicts with the collection rules. Use Edit Collection to change them.'
                                    : `Update ${activeSmartCol.name} with new filters`
                            }
                            aria-disabled={scopeConflicts}
                            onClick={handleQuickUpdate}
                            className="flex items-center gap-1.5 text-[10px] font-bold text-white bg-sage-500 hover:bg-sage-600 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 transition-all shadow-lg shadow-sage-500/20 px-3 py-1.5 rounded-full animate-in zoom-in duration-300"
                        >
                            <Save className="w-3 h-3" />
                            Update
                        </TooltipButton>
                    )}
                    {isDirty && !showUpdateButton && !ownerSwitchPending && (
                        <button
                            onClick={clearAllFilters}
                            className="text-[10px] font-bold text-sage-600 dark:text-sage-300 hover:text-sage-600 dark:hover:text-sage-300 transition-colors uppercase tracking-wider bg-sage-100 dark:bg-sage-900/30 px-2 py-1 rounded-md"
                        >
                            Clear filters
                        </button>
                    )}
                </div>
            </div>

            {ownerSwitchPending ? (
                // Browse only during a user owner switch (#527): collections, counts and facets would come from
                // the target owner's scoped views, and a new filter would search the target owner's library.
                <div role="status" className="flex-1 p-6 min-w-[18rem] text-center text-xs text-gray-500 dark:text-zinc-400">
                    <p className="font-semibold text-gray-700 dark:text-zinc-200">Paused while switching</p>
                    <p className="mt-1">Collections and filters return after the switch.</p>
                </div>
            ) : (
                <>
                    {/* Tab Toolbar */}
                    <div className="px-2 pt-2 border-b border-gray-100 dark:border-white/5 min-w-[18rem]">
                        <div className="flex items-center gap-1 bg-gray-100/50 dark:bg-black/20 p-1 rounded-xl">
                            <button
                                onClick={() => setActiveTab('organize')}
                                className={`flex-1 relative flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium transition-all duration-300 ease-out ${
                                    activeTab === 'organize'
                                        ? 'bg-white dark:bg-zinc-800 text-gray-900 dark:text-white shadow-sm'
                                        : 'text-gray-500 dark:text-zinc-500 hover:text-gray-700 dark:hover:text-zinc-300 hover:bg-white/50 dark:hover:bg-white/5'
                                }`}
                            >
                                <FolderOpen className="w-3.5 h-3.5" />
                                Organize
                                {isOrganizeDirty && <span className="absolute top-1 right-1 w-1.5 h-1.5 bg-sage-500 rounded-full" />}
                            </button>
                            <button
                                onClick={() => setActiveTab('resources')}
                                className={`flex-1 relative flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium transition-all duration-300 ease-out ${
                                    activeTab === 'resources'
                                        ? 'bg-white dark:bg-zinc-800 text-gray-900 dark:text-white shadow-sm'
                                        : 'text-gray-500 dark:text-zinc-500 hover:text-gray-700 dark:hover:text-zinc-300 hover:bg-white/50 dark:hover:bg-white/5'
                                }`}
                            >
                                <Puzzle className="w-3.5 h-3.5" />
                                Assets
                                {isResourcesDirty && <span className="absolute top-1 right-1 w-1.5 h-1.5 bg-sage-500 rounded-full" />}
                            </button>
                            <button
                                onClick={() => setActiveTab('generate')}
                                className={`flex-1 relative flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium transition-all duration-300 ease-out ${
                                    activeTab === 'generate'
                                        ? 'bg-white dark:bg-zinc-800 text-gray-900 dark:text-white shadow-sm'
                                        : 'text-gray-500 dark:text-zinc-500 hover:text-gray-700 dark:hover:text-zinc-300 hover:bg-white/50 dark:hover:bg-white/5'
                                }`}
                            >
                                <Sliders className="w-3.5 h-3.5" />
                                Filters
                                {isGenerateDirty && <span className="absolute top-1 right-1 w-1.5 h-1.5 bg-sage-500 rounded-full" />}
                            </button>
                        </div>
                    </div>

                    {/* Content Area */}
                    <div className="flex-1 overflow-y-auto custom-scrollbar p-4 flex flex-col min-w-[18rem]">
                        <div className="space-y-6">
                            {/* ORGANIZE TAB */}
                            {activeTab === 'organize' && (
                                <div className="space-y-6 animate-in slide-in-from-left-4 fade-in duration-300 ease-spring">
                                    <CollectionsSection
                                        isInvokeCollectionCatchupPending={isInvokeCollectionCatchupPending}
                                        collections={[...collections, ...smartCollections]}
                                        filters={filters}
                                        setFilters={setFilters}
                                        isOpen={expanded.collections}
                                        onToggle={() => toggleSection('collections')}
                                        onCreateCollection={onCreateCollection}
                                        onDropOnCollection={onDropOnCollection}
                                        onRenameCollection={onRenameCollection}
                                        onDeleteCollection={onDeleteCollection}
                                        onToggleArchiveCollection={onToggleArchiveCollection}
                                        onTogglePinCollection={onTogglePinCollection}
                                        onSetCollectionColor={onSetCollectionColor}
                                        onPlayCollection={onPlayCollection}
                                        onExportCollection={onExportCollection}
                                        onResetCollectionThumbnail={onResetCollectionThumbnail}
                                        isDirty={isDirty}
                                        onEditCollection={onEditCollection}
                                    />
                                </div>
                            )}

                            {/* RESOURCES TAB */}
                            {activeTab === 'resources' && (
                                <div className="space-y-6 animate-in slide-in-from-right-4 fade-in duration-300 ease-spring">
                                    <div className="space-y-3">
                                        <div className="grid grid-cols-3 gap-1 rounded-xl bg-gray-100/60 dark:bg-black/20 p-1">
                                            {assetScopeOptions.map((option) => {
                                                const ScopeIcon = option.icon;
                                                const isSelected = assetScope === option.id;

                                                return (
                                                    <TooltipButton
                                                        key={option.id}
                                                        label={option.label}
                                                        content={option.label}
                                                        onClick={() => setAssetScope(option.id)}
                                                        aria-pressed={isSelected}
                                                        className={`flex h-9 items-center justify-center rounded-lg transition-all ${
                                                            isSelected
                                                                ? 'bg-white text-gray-900 shadow-sm dark:bg-zinc-800 dark:text-white'
                                                                : 'text-gray-500 hover:bg-white/50 hover:text-gray-800 dark:text-zinc-500 dark:hover:bg-white/5 dark:hover:text-zinc-200'
                                                        }`}
                                                    >
                                                        <ScopeIcon className="h-4 w-4" aria-hidden="true" />
                                                    </TooltipButton>
                                                );
                                            })}
                                        </div>

                                        {showLocalEmptyState && (
                                            <div className="rounded-xl border border-dashed border-harbor-200 bg-harbor-50/70 p-4 text-center dark:border-harbor-500/30 dark:bg-harbor-500/10">
                                                <FolderSearch className="mx-auto mb-2 h-5 w-5 text-harbor-600 dark:text-harbor-300" />
                                                <p className="text-xs font-semibold text-harbor-600 dark:text-harbor-300">
                                                    No local resource folders scanned yet.
                                                </p>
                                                <p className="mt-1 text-[11px] leading-relaxed text-harbor-600 dark:text-harbor-300">
                                                    Add model, LoRA, embedding, ControlNet, or IP-Adapter folders to build a local asset
                                                    inventory.
                                                </p>
                                                {onOpenResourceFolders && (
                                                    <button
                                                        type="button"
                                                        onClick={onOpenResourceFolders}
                                                        className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-sage-600 px-3 py-1.5 text-[11px] font-bold text-white shadow-sm transition-colors hover:bg-sage-500"
                                                    >
                                                        <FolderSearch className="h-3.5 w-3.5" />
                                                        Add Resource Folder
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                    </div>

                                    {showResourceLists && (
                                        <>
                                            <ResourceSection
                                                title="Checkpoints"
                                                type="checkpoints"
                                                filters={filters}
                                                setFilters={setFilters}
                                                data={facets.checkpoints}
                                                isOpen={expanded.checkpoints}
                                                onToggle={() => toggleSection('checkpoints')}
                                                isLoading={isFacetsLoading}
                                                validNames={validNamesForScope(validFacetNames?.checkpoints)}
                                                assetScope={assetScope}
                                            />
                                            <ResourceSection
                                                title="Resources (LoRA)"
                                                type="loras"
                                                filters={filters}
                                                setFilters={setFilters}
                                                data={facets.loras}
                                                isOpen={expanded.resources}
                                                onToggle={() => toggleSection('resources')}
                                                isLoading={isFacetsLoading}
                                                validNames={validNamesForScope(validFacetNames?.loras)}
                                                assetScope={assetScope}
                                            />
                                            {hasScopedResourceItems(facets.embeddings) && (
                                                <ResourceSection
                                                    title="Resources (Embedding)"
                                                    type="embeddings"
                                                    filters={filters}
                                                    setFilters={setFilters}
                                                    data={facets.embeddings}
                                                    isOpen={expanded.embeddings}
                                                    onToggle={() => toggleSection('embeddings')}
                                                    isLoading={isFacetsLoading}
                                                    validNames={validNamesForScope(validFacetNames?.embeddings)}
                                                    assetScope={assetScope}
                                                />
                                            )}
                                            {hasScopedResourceItems(facets.hypernetworks) && (
                                                <ResourceSection
                                                    title="Resources (Hypernet)"
                                                    type="hypernetworks"
                                                    filters={filters}
                                                    setFilters={setFilters}
                                                    data={facets.hypernetworks}
                                                    isOpen={expanded.hypernetworks}
                                                    onToggle={() => toggleSection('hypernetworks')}
                                                    isLoading={isFacetsLoading}
                                                    validNames={validNamesForScope(validFacetNames?.hypernetworks)}
                                                    assetScope={assetScope}
                                                />
                                            )}
                                            {hasScopedResourceItems(facets.controlNets) && (
                                                <ResourceSection
                                                    title="Resources (ControlNet)"
                                                    type="controlNets"
                                                    filters={filters}
                                                    setFilters={setFilters}
                                                    data={facets.controlNets}
                                                    isOpen={expanded.controlNets}
                                                    onToggle={() => toggleSection('controlNets')}
                                                    isLoading={isFacetsLoading}
                                                    validNames={validNamesForScope(validFacetNames?.controlNets)}
                                                    assetScope={assetScope}
                                                />
                                            )}
                                            {hasScopedResourceItems(facets.ipAdapters) && (
                                                <ResourceSection
                                                    title="Resources (IP-Adapter)"
                                                    type="ipAdapters"
                                                    filters={filters}
                                                    setFilters={setFilters}
                                                    data={facets.ipAdapters}
                                                    isOpen={expanded.ipAdapters}
                                                    onToggle={() => toggleSection('ipAdapters')}
                                                    isLoading={isFacetsLoading}
                                                    validNames={validNamesForScope(validFacetNames?.ipAdapters)}
                                                    assetScope={assetScope}
                                                />
                                            )}
                                        </>
                                    )}
                                </div>
                            )}

                            {/* GENERATE TAB */}
                            {activeTab === 'generate' && (
                                <div className="space-y-6 animate-in slide-in-from-right-4 fade-in duration-300 ease-spring">
                                    <GeneratorSection
                                        filters={filters}
                                        setFilters={setFilters}
                                        tools={facets.tools}
                                        isOpen={expanded.generator}
                                        onToggle={() => toggleSection('generator')}
                                        isLoading={isFacetsLoading}
                                        validNames={validFacetNames?.tools}
                                    />

                                    <ParameterSection
                                        filters={filters}
                                        setFilters={setFilters}
                                        isOpen={expanded.params}
                                        onToggle={() => toggleSection('params')}
                                    />

                                    <GuidanceSection
                                        filters={filters}
                                        setFilters={setFilters}
                                        isOpen={expanded.guidance}
                                        onToggle={() => toggleSection('guidance')}
                                    />
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Global Date Range */}
                    <div className="p-4 pt-2 border-t border-gray-100 dark:border-white/5 bg-gray-50/50 dark:bg-black/10 min-w-[18rem]">
                        <DateRangeSection filters={filters} setFilters={setFilters} />
                    </div>
                </>
            )}

            {/* Footer / Status */}
            <div className="p-4 border-t border-gray-200 dark:border-white/5 text-[10px] text-gray-600 dark:text-zinc-400 flex items-center justify-between min-w-[18rem]">
                <div className="flex items-center gap-2">
                    <span className="font-medium hover:text-gray-900 dark:hover:text-zinc-200 transition-colors cursor-default">
                        {APP_NAME}
                    </span>
                </div>
                <div className="flex items-center gap-3">
                    <TooltipButton
                        label="Open Ambit on GitHub"
                        content="Open Ambit on GitHub"
                        onClick={() => openExternalUrl(REPOSITORY_URL)}
                        className="hover:text-gray-900 dark:hover:text-zinc-200 transition-colors opacity-80 hover:opacity-100"
                    >
                        <ExternalLink className="w-3 h-3" />
                    </TooltipButton>
                    <span className="hover:text-gray-900 dark:hover:text-zinc-200 transition-colors cursor-default">
                        v{appVersion ?? '...'}
                    </span>
                </div>
            </div>
        </div>
    );
};
