import * as React from 'react';
import { useState } from 'react';
import { AIImage, isVideoAsset } from '../../../types';
import { AlertTriangle, Check, EyeOff, Eye, Clock, Zap, Fingerprint, GitCompare, X, RefreshCw, Video } from 'lucide-react';
import { useDuplicateFinder, DuplicateGroup } from '../../../hooks/useDuplicateFinder';
import { isImageMasked } from '../../../utils/maskingUtils';
import { getThumbnailSrc } from '../../../utils/thumbnailUtils';
import { useSettingsStore } from '../../../stores/settingsStore';
import { VirtualGrid } from '../../library/components/VirtualGrid';
import { type SyncProgress } from '../../../stores/libraryStore';
import { TooltipButton } from '../../../components/ui/InfoTooltip';
import type { ExactDuplicateResolution, FileHashBackfillResult } from '../../../bindings';

// --- Sub-Component for Individual Duplicate Image in a Group ---
const DuplicateItem: React.FC<{
    img: AIImage;
    onKeepOnly: (imgId: string) => void;
    onView: (img: AIImage, revealGranted?: boolean) => void;
    onCompare: (img: AIImage) => void;
    maskedKeywords: string[];
    isLatestModified?: boolean;
    canCompare: boolean;
    disabled?: boolean;
}> = ({ img, onKeepOnly, onView, onCompare, maskedKeywords, isLatestModified, canCompare, disabled = false }) => {
    const privacyEnabled = useSettingsStore((s) => s.privacyEnabled);
    const [isRevealed, setRevealed] = useState(false);
    const effectiveMasked = isImageMasked(img, privacyEnabled, maskedKeywords);
    const isMasked = !isRevealed && effectiveMasked;
    const useVideoPlaceholder = isVideoAsset(img) && img.thumbnailSource !== 'ambit-video-v1';

    return (
        <div
            className="group relative flex flex-col min-w-[160px] w-[calc(50%-0.5rem)] flex-shrink-0"
            onMouseLeave={() => isRevealed && setRevealed(false)}
        >
            {/* Image Preview */}
            <div className="relative aspect-[2/3] bg-gray-100 dark:bg-slate-950 rounded-lg overflow-hidden border border-gray-200 dark:border-white/10 group-hover:border-sage-500/50 transition-colors">
                {useVideoPlaceholder ? (
                    <div
                        className={`flex h-full w-full items-center justify-center bg-gradient-to-br from-zinc-800 to-black transition-all ${isMasked ? 'blur-xl scale-110' : ''}`}
                    >
                        <Video className="h-10 w-10 text-white/30" aria-hidden="true" />
                    </div>
                ) : (
                    <img
                        src={getThumbnailSrc(img)}
                        alt=""
                        // No transition while blurred: the picture must be hidden in the first frame (#802).
                        className={`w-full h-full object-cover ${isMasked ? 'blur-xl scale-110' : 'transition-all'}`}
                    />
                )}

                {isMasked && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-gray-100/50 dark:bg-slate-950/20 backdrop-blur-sm z-10">
                        <EyeOff className="w-8 h-8 text-gray-500 dark:text-gray-400 drop-shadow-md mb-2" />
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                setRevealed(true);
                            }}
                            className="px-3 py-1 bg-black/50 hover:bg-black/70 text-white text-[10px] font-bold uppercase tracking-wider rounded-full backdrop-blur-md transition-colors flex items-center gap-1"
                        >
                            <Eye className="w-3 h-3" /> Reveal
                        </button>
                    </div>
                )}

                {/* Badges Overlay */}
                <div className="absolute top-2 left-2 right-2 flex justify-between items-start pointer-events-none z-20">
                    <div className="flex flex-col gap-1">
                        {isLatestModified && (
                            <div className="bg-sage-500 text-white text-[9px] font-bold uppercase tracking-wider px-2 py-0.5 rounded shadow-lg flex items-center gap-1">
                                <Clock className="w-2.5 h-2.5" />
                                Latest Modified
                            </div>
                        )}
                    </div>
                    <div className="bg-black/60 backdrop-blur-md text-[10px] font-mono text-white px-2 py-0.5 rounded border border-white/10 shadow-sm">
                        {img.width}x{img.height}
                    </div>
                </div>

                {/* Overlay Actions (Only show if UNMASKED) */}
                {!isMasked && (
                    <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex flex-col items-center justify-center gap-2 backdrop-blur-[1px] z-30">
                        <div className="flex items-center gap-2">
                            <TooltipButton
                                label="Open in Viewer"
                                content="Open in Viewer"
                                onClick={() => onView(img, effectiveMasked && isRevealed)}
                                className="p-2 bg-white/90 hover:bg-white text-gray-900 rounded-full shadow-lg transform hover:scale-105 transition-all"
                            >
                                <Eye className="w-4 h-4" />
                            </TooltipButton>
                            <TooltipButton
                                label="Compare with Another Copy"
                                content="Compare with Another Copy"
                                onClick={() => onCompare(img)}
                                disabled={!canCompare}
                                className="p-2 bg-white/90 hover:bg-white disabled:opacity-40 disabled:hover:scale-100 text-gray-900 rounded-full shadow-lg transform hover:scale-105 transition-all"
                            >
                                <GitCompare className="w-4 h-4" />
                            </TooltipButton>
                        </div>
                        <button
                            onClick={() => onKeepOnly(img.id)}
                            disabled={disabled}
                            className="px-4 py-2 bg-sage-600 hover:bg-sage-500 disabled:opacity-50 disabled:hover:scale-100 text-white rounded-full font-bold text-xs shadow-lg transform hover:scale-105 transition-all flex items-center gap-2"
                        >
                            <Check className="w-3 h-3" /> Keep Only This
                        </button>
                    </div>
                )}
            </div>

            {/* Metadata Details */}
            <div className="mt-2 px-1">
                <div className="text-xs font-medium text-gray-700 dark:text-gray-200 truncate" title={img.filename}>
                    {img.filename}
                </div>
                <div className="text-[10px] text-gray-400 dark:text-gray-500 mt-0.5 flex justify-between">
                    <span>{new Date(img.timestamp).toLocaleDateString()}</span>
                </div>
            </div>
        </div>
    );
};

// --- Sub-Component for a Single Group Card (Memoized for Virtualization) ---
const DuplicateGroupCard: React.FC<{
    group: DuplicateGroup;
    latestModifiedId?: string;
    onResolve: (keepId: string, allIds: string[]) => Promise<void>;
    onViewImage?: (id: string, revealGranted?: boolean) => void;
    onCompareImages?: (imageA: AIImage, imageB: AIImage) => void;
    maskedKeywords: string[];
    isResolving: boolean;
    style?: React.CSSProperties;
}> = React.memo(({ group, latestModifiedId, onResolve, onViewImage, onCompareImages, maskedKeywords, isResolving, style }) => {
    const getComparePeer = (img: AIImage) => {
        if (isVideoAsset(img)) return undefined;
        return (
            group.images.find((candidate) => !isVideoAsset(candidate) && candidate.id === latestModifiedId && candidate.id !== img.id) ||
            group.images.find((candidate) => !isVideoAsset(candidate) && candidate.id !== img.id)
        );
    };

    return (
        <div style={style} className="p-2">
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-white/10 rounded-xl overflow-hidden shadow-lg transition-all hover:shadow-xl flex flex-col h-full">
                <div className="px-5 py-3 bg-gray-50 dark:bg-slate-950/30 border-b border-gray-200 dark:border-white/5 flex justify-between items-center">
                    <div className="flex items-center gap-2">
                        <Fingerprint className="w-4 h-4 text-sage-500" />
                        <span className="text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-wider">
                            Exact Duplicate Group
                        </span>
                    </div>
                    <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${group.images.length > 2 ? 'border border-ember-200 bg-ember-100 text-ember-600 dark:border-ember-500/30 dark:bg-ember-500/15 dark:text-ember-300' : 'text-gray-400'}`}
                    >
                        {group.images.length} copies
                    </span>
                </div>

                <div className="p-5 flex flex-col gap-4 flex-1">
                    {/* Horizontal Scroll Container */}
                    <div className="flex gap-4 overflow-x-auto pb-4 custom-scrollbar scroll-px-0">
                        {group.images.map((img) => (
                            <DuplicateItem
                                key={img.id}
                                img={img}
                                onKeepOnly={(imgId) => {
                                    void onResolve(
                                        imgId,
                                        group.images.map((i) => i.id)
                                    ).catch(() => undefined);
                                }}
                                onView={(viewImage, revealGranted) => onViewImage?.(viewImage.id, revealGranted)}
                                onCompare={(compareImage) => {
                                    const peer = getComparePeer(compareImage);
                                    onCompareImages?.(peer!, compareImage);
                                }}
                                maskedKeywords={maskedKeywords}
                                isLatestModified={img.id === latestModifiedId}
                                canCompare={Boolean(onCompareImages) && Boolean(getComparePeer(img))}
                                disabled={isResolving}
                            />
                        ))}
                    </div>
                </div>

                {/* Conflict Info Footer */}
                <div className="mt-auto flex items-center gap-3 p-3 border-t border-gray-100 dark:border-white/5 bg-gray-50/30 dark:bg-slate-950/20">
                    <div className="p-2 rounded-full bg-sage-100 dark:bg-sage-900/20 text-sage-600">
                        <Check className="w-4 h-4" />
                    </div>
                    <div className="flex-1">
                        <p className="text-[10px] text-gray-500 dark:text-gray-400">
                            SHA-256 content hashes match. Other records move to Removed; files stay on disk.
                        </p>
                    </div>
                </div>
            </div>
        </div>
    );
});

const DuplicateScanStatus: React.FC<{
    progress: SyncProgress | null;
    onCancel?: () => void;
    compact?: boolean;
}> = ({ progress, onCancel, compact = false }) => {
    const current = progress?.current ?? 0;
    const total = progress?.total ?? 0;
    const percent = total > 0 ? Math.round((current / total) * 100) : 0;

    return (
        <div
            className={`border border-sage-200/60 dark:border-sage-800/40 bg-sage-50/80 dark:bg-sage-950/20 rounded-2xl ${compact ? 'p-3' : 'p-5'} shadow-sm`}
        >
            <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="p-2 rounded-xl bg-sage-500/10 text-sage-600 dark:text-sage-400">
                        <Fingerprint className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                        <p className="text-xs font-black uppercase tracking-widest text-sage-700 dark:text-sage-300">
                            Duplicate Scan Running
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                            {progress?.message || 'Preparing exact duplicate detection...'}
                        </p>
                    </div>
                </div>
                {onCancel && (
                    <button
                        onClick={onCancel}
                        className="shrink-0 px-3 py-1.5 text-[10px] font-bold text-red-500 hover:text-red-700 dark:hover:text-red-400 bg-red-50 dark:bg-red-900/10 hover:bg-red-100 dark:hover:bg-red-900/30 rounded-lg transition-colors uppercase tracking-wider flex items-center gap-1"
                    >
                        <X className="w-3 h-3" /> Cancel
                    </button>
                )}
            </div>
            <div className="mt-4">
                <div className="w-full h-2 bg-white/70 dark:bg-black/30 rounded-full overflow-hidden">
                    <div className="h-full bg-sage-500 transition-all duration-300" style={{ width: total > 0 ? `${percent}%` : '12%' }} />
                </div>
                <div className="mt-1 flex justify-between text-[10px] font-mono text-gray-400">
                    <span>{total > 0 ? `${current.toLocaleString()} / ${total.toLocaleString()}` : 'Scanning candidates'}</span>
                    <span>{total > 0 ? `${percent}%` : ''}</span>
                </div>
            </div>
        </div>
    );
};

interface DuplicateFinderProps {
    images: AIImage[];
    onResolve: (resolutions: ExactDuplicateResolution[]) => Promise<void>;
    // Privacy
    maskedKeywords: string[];
    onRefresh?: () => void | Promise<unknown>;
    isScanning?: boolean;
    scanProgress?: SyncProgress | null;
    scanResult?: FileHashBackfillResult | null;
    onCancelScan?: () => void;
    onViewImage?: (id: string, revealGranted?: boolean) => void;
    onCompareImages?: (imageA: AIImage, imageB: AIImage) => void;
    scrollContainerRef: React.RefObject<HTMLDivElement | null>;
    onRangeSelection?: (indexes: number[], isAdditive: boolean) => void;
    onBackgroundClick?: () => void;
}

export const DuplicateFinder: React.FC<DuplicateFinderProps> = React.memo(
    ({
        images,
        onResolve,
        maskedKeywords,
        onRefresh,
        isScanning = false,
        scanProgress = null,
        scanResult = null,
        onCancelScan,
        onViewImage,
        onCompareImages,
        scrollContainerRef,
        onRangeSelection,
        onBackgroundClick,
    }) => {
        const { groups, totalRedundantCount, isResolving, handleResolve, handleBulkResolve } = useDuplicateFinder(images, onResolve);
        const scanIncomplete =
            !isScanning && Boolean(scanResult && (scanResult.wasCancelled || scanResult.errors > 0 || scanResult.remaining > 0));

        if (groups.length === 0) {
            return (
                <div className="h-full flex flex-col items-center justify-center text-gray-500 animate-in fade-in py-20">
                    {isScanning && (
                        <div className="w-full max-w-xl mb-8">
                            <DuplicateScanStatus progress={scanProgress} onCancel={onCancelScan} />
                        </div>
                    )}
                    <div className="p-6 bg-sage-500/10 rounded-full mb-6 border border-sage-500/20">
                        {isScanning ? (
                            <Fingerprint className="w-16 h-16 text-sage-500" />
                        ) : scanIncomplete ? (
                            <AlertTriangle className="h-16 w-16 text-ember-600 dark:text-ember-300" />
                        ) : (
                            <Check className="w-16 h-16 text-sage-500" />
                        )}
                    </div>
                    <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-200 mb-2">
                        {isScanning ? 'Scanning for Duplicates' : scanIncomplete ? 'Scan Incomplete' : 'Library is Clean'}
                    </h2>
                    <p className="max-w-md text-center text-gray-500 dark:text-gray-400 mb-6">
                        {isScanning
                            ? 'Exact duplicate detection is hashing candidate files across the entire library.'
                            : scanIncomplete
                              ? `Some candidates remain unchecked${scanResult?.errors ? ` (${scanResult.errors} scan ${scanResult.errors === 1 ? 'error' : 'errors'})` : ''}. Run the global scan again to complete exact duplicate detection.`
                              : 'No exact SHA-256 duplicate groups were found in the entire library.'}
                    </p>
                    {onRefresh && (
                        <div className="flex flex-col items-center gap-4">
                            <button
                                onClick={() => onRefresh()}
                                disabled={isScanning || isResolving}
                                className="px-6 py-2 bg-sage-500 hover:bg-sage-600 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl font-bold transition-all shadow-lg shadow-sage-500/20 flex items-center gap-2"
                            >
                                <Zap className="w-4 h-4" /> Run Global Scan
                            </button>
                        </div>
                    )}
                </div>
            );
        }

        return (
            <div className="w-full pb-32 flex flex-col h-full">
                {isScanning && (
                    <div className="mb-4 shrink-0">
                        <DuplicateScanStatus progress={scanProgress} onCancel={onCancelScan} compact />
                    </div>
                )}

                {/* Combined Header & Bulk Actions */}
                <div className="mb-4 p-4 bg-sage-100/30 dark:bg-sage-900/10 border border-sage-200/50 dark:border-sage-800/30 rounded-2xl flex flex-col lg:flex-row items-center justify-between gap-6 shadow-sm shrink-0">
                    <div className="flex items-center gap-4 flex-1">
                        <div className="p-3 bg-white dark:bg-black/20 rounded-xl shadow-sm border border-sage-200/50 dark:border-white/5 relative">
                            <AlertTriangle className="w-6 h-6 text-sage-600 dark:text-sage-400" />
                            <div className="absolute -top-1 -right-1 w-3 h-3 bg-sage-500 rounded-full border-2 border-white dark:border-slate-900 shadow-sm" />
                        </div>
                        <div>
                            <div className="flex items-center gap-2">
                                <h3 className="text-sm font-bold text-gray-800 dark:text-gray-200">Duplicate Detection</h3>
                                <span className="px-1.5 py-0.5 bg-sage-500/20 text-sage-600 dark:text-sage-400 rounded text-[9px] font-bold uppercase tracking-tighter">
                                    Global Scan
                                </span>
                            </div>
                            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                                Found {groups.length} exact groups ({totalRedundantCount} redundant records) across your library. Files stay
                                on disk.
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                        {onRefresh && (
                            <button
                                onClick={() => onRefresh()}
                                disabled={isScanning || isResolving}
                                className="px-3 py-2 text-xs font-bold text-gray-500 hover:text-sage-500 hover:bg-white dark:hover:bg-zinc-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition-all border border-transparent hover:border-sage-200/50 flex items-center gap-2"
                                title="Rescan entire library"
                            >
                                <RefreshCw className={`w-4 h-4 ${isScanning ? 'animate-spin' : ''}`} />
                                Rescan
                            </button>
                        )}

                        {totalRedundantCount > 0 && (
                            <div className="flex items-center gap-2 p-1 bg-white/50 dark:bg-black/20 border border-sage-200/50 dark:border-white/5 rounded-2xl shadow-sm">
                                <div className="px-3 py-1 flex items-center gap-2 border-r border-sage-200/50 dark:border-white/5 mr-1">
                                    <Zap className="w-3.5 h-3.5 text-sage-500" />
                                    <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest whitespace-nowrap">
                                        Exact Bulk
                                    </span>
                                </div>
                                <button
                                    onClick={() => {
                                        void handleBulkResolve('latestModified').catch(() => undefined);
                                    }}
                                    disabled={isResolving}
                                    className="px-4 py-2 bg-sage-500 hover:bg-sage-600 disabled:opacity-50 text-white rounded-xl text-xs font-bold transition-all flex items-center gap-2 group shadow-md shadow-sage-500/20"
                                >
                                    <Clock className="w-3.5 h-3.5 group-hover:rotate-12 transition-transform" />
                                    Keep Latest Modified
                                    <span className="px-1.5 py-0.5 bg-white/20 rounded-md text-[9px]">{totalRedundantCount}</span>
                                </button>
                                <button
                                    onClick={() => {
                                        void handleBulkResolve('earliestModified').catch(() => undefined);
                                    }}
                                    disabled={isResolving}
                                    className="px-4 py-2 hover:bg-gray-100 dark:hover:bg-white/5 disabled:opacity-50 text-gray-600 dark:text-gray-400 rounded-xl text-xs font-bold transition-all flex items-center gap-2 group"
                                >
                                    <Clock className="w-3.5 h-3.5 opacity-40 group-hover:-rotate-12 transition-transform" />
                                    Keep Earliest Modified
                                </button>
                            </div>
                        )}
                    </div>
                </div>

                <div className="flex-1 min-h-[600px] mt-4">
                    <VirtualGrid
                        items={groups}
                        layout="masonry"
                        minItemWidth={500}
                        gap={24}
                        padding={0}
                        scrollContainerRef={scrollContainerRef}
                        onRangeSelection={onRangeSelection}
                        onBackgroundClick={onBackgroundClick}
                        getItemRatio={() => 1.5}
                        renderItem={(group, style) => (
                            <DuplicateGroupCard
                                key={group.id}
                                group={group}
                                latestModifiedId={group.latestModifiedId}
                                onResolve={handleResolve}
                                onViewImage={onViewImage}
                                onCompareImages={onCompareImages}
                                maskedKeywords={maskedKeywords}
                                isResolving={isResolving}
                                style={style}
                            />
                        )}
                    />
                </div>
            </div>
        );
    }
);
