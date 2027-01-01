import * as React from 'react';
import { useEffect, useLayoutEffect, useState, useRef, useMemo, useCallback } from 'react';
import { motion, useIsPresent } from 'framer-motion';
import { Heart, Pin } from 'lucide-react';
import { AIImage, GeneratorTool, type SourceKind } from '../../../types';
import { useZoomPan } from '../../../hooks/useZoomPan';
import { ImageCanvas } from './ImageCanvas';
import { MetadataSidebar } from './MetadataSidebar';
import { usePalette } from '../../../hooks/usePalette';
import { useImageAI } from '../../../hooks/useImageAI';
import { useDelayedBusyPresentation } from '../../../hooks/useDelayedBusyPresentation';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useCollectionStore } from '../../../stores/collectionStore';
import { getImageWithFullMetadata } from '../../../services/db/imageRepo';
import { useToast } from '../../../hooks/useToast';
import type { PromptHighlightSpec } from '../utils/searchHighlights';
import { isOsOpenUnavailable, openFileInDefaultApp } from '../../../services/osOpen';
import { copyImageToClipboard } from '../../../services/imageClipboard';
import { getEffectiveAiModel, getEffectiveAiThinkingMode, getEffectiveSystemPrompts } from '../../../utils/settingsUtils';
import { getEffectiveMaskedKeywords, isImageMasked } from '../../../utils/maskingUtils';
import { MaskedViewerGate } from './MaskedViewerGate';
import { useViewerFocus } from '../hooks/useViewerFocus';
import { useViewerKeyboard } from '../hooks/useViewerKeyboard';
import { useMetadataDisclosureState } from '../hooks/useMetadataDisclosureState';
import { getImageViewerTabs } from '../hooks/viewerTabAvailability';
import { useViewerPreferredTab } from '../hooks/useViewerPreferredTab';

interface ImageViewerProps {
    image: AIImage;
    isMasked?: boolean;
    initiallyRevealed?: boolean;
    availableTags?: string[];
    modelOptions?: readonly string[];
    onSetCollectionMembership?: (imageId: string, collectionId: string, shouldBelong: boolean) => Promise<boolean>;
    onClose: () => void;
    onNext: () => void;
    onPrev: () => void;
    canNavigateNext?: boolean;
    canNavigatePrevious?: boolean;
    onSearch: (term: string) => void;
    onUpdateNotes?: (imageId: string, notes: string) => void;
    onUpdatePrompt?: (imageId: string, prompt: string) => void;
    onUpdateNegativePrompt?: (imageId: string, negativePrompt: string) => void;
    onUpdateModel?: (imageId: string, newModel: string) => void;
    onUpdateTool?: (imageId: string, tool: GeneratorTool) => void;
    onSetImageKind?: (imageId: string, sourceKindOverride: SourceKind | null) => void | Promise<void>;
    onToggleFavorite?: (id: string) => void;
    onTogglePin?: (id: string, isPinned: boolean) => void;
    onRecoverMetadata?: () => void;
    /** Settles once the revert is saved; the viewer then reads the full record again. */
    onRevertMetadata?: (imageId: string) => void | Promise<void>;
    onOpenSettings: () => void;
    onDelete?: (id: string) => void;
    isOpen: boolean;
    isShortcutBlocked?: boolean;
    isSidebarOpen?: boolean;
    onToggleSidebar?: () => void;
    searchHighlights?: PromptHighlightSpec;
    onOpenReferencedImage?: (imageId: string) => Promise<boolean>;
}

import { AIResultModal } from './AIResultModal';
import { ViewerToolbar } from './ViewerToolbar';
import { VersionSelector } from './VersionSelector';
import { isOwnerSwitchPending, useInvokeOwnerScopeStore } from '../../../stores/invokeOwnerScopeStore';

/** How long the sidebar keeps the previous image's details while the next ones load, before it shows loading. */
const DETAILS_LOADING_REVEAL_DELAY_MS = 150;

interface ViewerStatusHudProps {
    isFavorite: boolean;
    isPinned: boolean;
    isVisible: boolean;
}

const ViewerStatusHud: React.FC<ViewerStatusHudProps> = ({ isFavorite, isPinned, isVisible }) => {
    const statuses = [
        {
            key: 'favorite',
            active: isFavorite,
            Icon: Heart,
            activeClass: 'border-red-400/40 bg-red-500/15 text-red-400 shadow-red-950/30',
            inactiveClass: 'border-white/10 bg-black/30 text-white/35',
            iconClass: isFavorite ? 'fill-current' : '',
        },
        {
            key: 'pin',
            active: isPinned,
            Icon: Pin,
            activeClass: 'border-sage-400/40 bg-sage-500/15 text-sage-300 shadow-sage-950/30',
            inactiveClass: 'border-white/10 bg-black/30 text-white/35',
            iconClass: isPinned ? 'fill-current' : '',
        },
    ];

    if (!isVisible && !isFavorite && !isPinned) return null;

    const label = [isFavorite ? 'liked' : 'not liked', isPinned ? 'pinned' : 'not pinned'].join(', ');

    return (
        <div
            className="absolute bottom-8 right-8 z-20 flex items-center gap-2 pointer-events-none transition-opacity duration-300"
            role="status"
            aria-live="polite"
            aria-label={label}
        >
            {statuses.map(({ key, active, Icon, activeClass, inactiveClass, iconClass }) => (
                <div
                    key={key}
                    className={`flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md shadow-lg transition-all duration-300 ${active ? activeClass : inactiveClass} ${isVisible || active ? 'opacity-100 scale-100' : 'opacity-0 scale-100'}`}
                >
                    <Icon className={`h-4 w-4 ${iconClass}`} />
                </div>
            ))}
        </div>
    );
};

export const ImageViewer: React.FC<ImageViewerProps> = ({
    image,
    isMasked = false,
    initiallyRevealed = false,
    availableTags = [],
    modelOptions = [],
    onSetCollectionMembership,
    onClose,
    onNext,
    onPrev,
    canNavigateNext = true,
    canNavigatePrevious = true,
    onSearch,
    onUpdateNotes,
    onUpdatePrompt,
    onUpdateNegativePrompt,
    onUpdateModel,
    onUpdateTool,
    onSetImageKind,
    onToggleFavorite,
    onTogglePin,
    onRecoverMetadata,
    onRevertMetadata,
    onOpenSettings,
    onDelete,
    isOpen,
    isShortcutBlocked = false,
    isSidebarOpen = true,
    onToggleSidebar,
    searchHighlights,
    onOpenReferencedImage,
}) => {
    const metadataDisclosure = useMetadataDisclosureState();
    const settings = useSettingsStore((s) => s.settings);
    // During an owner switch the scoped views follow the target owner, so no full record is read (#527).
    const ownerSwitchPending = useInvokeOwnerScopeStore(isOwnerSwitchPending);
    // The mask index is rebuilt for the target owner during a switch. The kept gallery follows the retained
    // view's privacy rule instead, which App applies before it opens the viewer, as AppLayout does for the grid.
    const privacyIndexPending = useSettingsStore((state) => state.privacyEnabled && state.privacyMaskIndexStatus !== 'ready');
    const privacyExposureBlocked = privacyIndexPending && !ownerSwitchPending;
    const [revealedImageId, setRevealedImageId] = useState<string | null>(initiallyRevealed ? image.id : null);
    const [handledReveal, setHandledReveal] = useState({ imageId: image.id, initiallyRevealed });
    if (handledReveal.imageId !== image.id || handledReveal.initiallyRevealed !== initiallyRevealed) {
        setHandledReveal({ imageId: image.id, initiallyRevealed });
        setRevealedImageId(initiallyRevealed ? image.id : null);
    }
    const itemExposureBlocked = isMasked && !initiallyRevealed && revealedImageId !== image.id;
    const mediaExposureBlocked = privacyExposureBlocked || itemExposureBlocked;
    const collections = useCollectionStore((s) => s.collections);
    const [fullImage, setFullImage] = useState<AIImage | null>(null);
    // A revert that settles after the user moved on must not read the next image again: that resets its zoom.
    const [lastRevert, setLastRevert] = useState({ imageId: '', count: 0 });
    /** The details the sidebar showed last, kept for the next step. Null when they must not outlive their image. */
    const [settledDetails, setSettledDetails] = useState<AIImage | null>(null);
    const shownReverts = lastRevert.imageId === image.id ? lastRevert.count : 0;
    // On mount the metadata state starts where the reset below would put it.
    const [isLoadingFull, setIsLoadingFull] = useState(() => !mediaExposureBlocked && !ownerSwitchPending);
    const [settledMetadataId, setSettledMetadataId] = useState<string | null>(() =>
        !mediaExposureBlocked && ownerSwitchPending ? image.id : null
    );

    // --- Stack / Version Logic ---
    const [activeVersionId, setActiveVersionId] = useState<string | null>(null);

    // Reset local version when navigating to a new parent image
    const [handledImageId, setHandledImageId] = useState(image.id);
    if (handledImageId !== image.id) {
        setHandledImageId(image.id);
        setActiveVersionId(null);
    }

    // Reset the full metadata when the image, version, exposure or owner switch changes; the effect below fetches it.
    const [handledMetadataRequest, setHandledMetadataRequest] = useState({
        imageId: image.id,
        activeVersionId,
        mediaExposureBlocked,
        ownerSwitchPending,
    });
    if (
        handledMetadataRequest.imageId !== image.id ||
        handledMetadataRequest.activeVersionId !== activeVersionId ||
        handledMetadataRequest.mediaExposureBlocked !== mediaExposureBlocked ||
        handledMetadataRequest.ownerSwitchPending !== ownerSwitchPending
    ) {
        setHandledMetadataRequest({ imageId: image.id, activeVersionId, mediaExposureBlocked, ownerSwitchPending });
        // Only a plain step keeps the previous details on screen, not a privacy or owner change.
        if (
            handledMetadataRequest.mediaExposureBlocked !== mediaExposureBlocked ||
            handledMetadataRequest.ownerSwitchPending !== ownerSwitchPending
        ) {
            setSettledDetails(null);
        }
        if (mediaExposureBlocked) {
            setFullImage(null);
            setSettledMetadataId(null);
            setIsLoadingFull(false);
        } else if (ownerSwitchPending) {
            // A full record already loaded for this image stays; the panel shows the gallery row otherwise.
            setSettledMetadataId(activeVersionId || image.id);
            setIsLoadingFull(false);
        } else {
            // Clear to avoid confusing metadata flicker.
            setFullImage(null);
            setSettledMetadataId(null);
            setIsLoadingFull(true);
        }
    }

    useEffect(() => {
        if (mediaExposureBlocked || ownerSwitchPending) return;
        const targetId = activeVersionId || image.id;
        let cancelled = false;

        getImageWithFullMetadata(targetId)
            .then((res) => {
                if (cancelled) return;
                if (res) setFullImage(res);
                setSettledMetadataId(targetId);
                setIsLoadingFull(false);
            })
            .catch(() => {
                if (cancelled) return;
                setSettledMetadataId(targetId);
                setIsLoadingFull(false);
            });
        return () => {
            cancelled = true;
        };
    }, [image.id, activeVersionId, mediaExposureBlocked, ownerSwitchPending, shownReverts]);

    // The gallery row cannot say that an edit is gone, so the full record from before the revert would keep
    // showing it (#676). That record stays on screen until the new one arrives.
    const handleRevertMetadata =
        onRevertMetadata &&
        (async (imageId: string) => {
            await onRevertMetadata(imageId);
            setLastRevert(({ count }) => ({ imageId, count: count + 1 }));
        });

    const versions = useMemo(() => {
        if (!image.stack || image.stack.length === 0) return [];
        // Sort: Smallest resolution (base) first, largest/newest last
        return [...image.stack].sort((a, b) => a.width * a.height - b.width * b.height);
    }, [image]);

    const displayImage = useMemo(() => {
        // Use full image if available, else fallback to partial
        // CRITICAL FIX: Only use fullImage if its ID matches the current target ID.
        // This avoids merging metadata from two different images during a navigation transition.
        const targetId = activeVersionId || image.id;
        const isCorrectImage = fullImage && fullImage.id === targetId;

        const base = isCorrectImage
            ? {
                  ...fullImage,
                  ...image, // Prioritize reactive props (isFavorite, notes, etc)
                  metadata: {
                      ...fullImage.metadata,
                      positivePrompt: image.metadata.positivePrompt,
                      negativePrompt: image.metadata.negativePrompt,
                      tool: image.metadata.tool,
                      ...(image.metadata.overrideModel !== undefined ? { overrideModel: image.metadata.overrideModel } : {}),
                  },
                  // The gallery row's original is only what an edit there started from, which may be edited already.
                  originalMetadata: fullImage.originalMetadata ?? image.originalMetadata,
                  originalChunks: image.originalChunks ?? fullImage.originalChunks,
                  originalState: image.originalState ?? fullImage.originalState,
                  photoMetadata: image.photoMetadata ?? fullImage.photoMetadata,
                  captureWallTimeMs: image.captureWallTimeMs ?? fullImage.captureWallTimeMs,
                  // These scalar fields are present in current lightweight rows.
                  // Preserve legacy callers that omit them, while keeping an own
                  // undefined override authoritative after Automatic is restored.
                  sourceKindOverride: 'sourceKindOverride' in image ? image.sourceKindOverride : fullImage.sourceKindOverride,
                  detectedSourceKind: image.detectedSourceKind ?? fullImage.detectedSourceKind,
                  sourceKind: image.sourceKind ?? fullImage.sourceKind,
                  displayTimestamp: image.displayTimestamp ?? fullImage.displayTimestamp,
              }
            : image;

        if (!activeVersionId) return base;
        return versions.find((v) => v.id === activeVersionId) || base;
    }, [image, fullImage, versions, activeVersionId]);

    // Derive loading state synchronously to avoid flash
    const isReallyLoading = isLoadingFull || settledMetadataId !== (activeVersionId || image.id);

    // --- Sidebar details between two images ---
    // Until the next details arrive, the sidebar keeps the previous ones, so a step does not flicker (#525). It is
    // inert meanwhile. A viewer that closes keeps nothing: an image opened during its fade-out gets the same viewer.
    const isClosing = !useIsPresent() || !isOpen;
    const nextSettledDetails = isClosing ? null : isReallyLoading ? settledDetails : isMasked ? null : displayImage;
    if (nextSettledDetails !== settledDetails) setSettledDetails(nextSettledDetails);

    const privacyEnabled = useSettingsStore((s) => s.privacyEnabled);
    const isLoadingRevealed = useDelayedBusyPresentation(isReallyLoading, {
        revealDelayMs: DETAILS_LOADING_REVEAL_DELAY_MS,
        minimumVisibleMs: 0,
    });
    const heldDetails =
        isReallyLoading &&
        !isLoadingRevealed &&
        nextSettledDetails &&
        !isImageMasked(nextSettledDetails, privacyEnabled, getEffectiveMaskedKeywords(settings))
            ? nextSettledDetails
            : null;
    const isHoldingDetails = heldDetails !== null;
    /** The image the sidebar is about. Everything in the sidebar reads and edits this one, never `displayImage`. */
    const sidebarImage = heldDetails ?? displayImage;

    // --- Hooks ---
    const { scale, position, isDragging, resetZoom, zoomIn, zoomOut, handlers } = useZoomPan();
    const { palette, isLoading: isPaletteLoading } = usePalette(mediaExposureBlocked ? null : sidebarImage.url);
    const { addToast } = useToast();
    const ai = useImageAI({
        aiModel: getEffectiveAiModel(settings),
        aiThinkingMode: getEffectiveAiThinkingMode(settings),
        enableAI: settings.enableAI,
        prompts: getEffectiveSystemPrompts(settings),
        onError: (msg) => addToast(msg, 'error'),
    });

    // --- UI State ---
    const availableViewerTabs = useMemo(() => getImageViewerTabs(sidebarImage).map((tab) => tab.id), [sidebarImage]);
    const { activeTab, onExplicitTabChange } = useViewerPreferredTab(availableViewerTabs);
    const [isTheaterMode, setIsTheaterMode] = useState(false);
    const [showControls, setShowControls] = useState(true);
    const [showStatusHud, setShowStatusHud] = useState(true);
    const controlsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const statusHudTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // --- Buffers (Notes/Prompt editing local to sidebarImage) ---
    const [notes, setNotes] = useState(sidebarImage.notes || '');
    const [promptValue, setPromptValue] = useState(sidebarImage.metadata.positivePrompt || '');
    const [negativePromptValue, setNegativePromptValue] = useState(sidebarImage.metadata.negativePrompt || '');

    // Sync the buffers during render when the sidebar image changes (version switch or nav)
    const [handledBuffers, setHandledBuffers] = useState({
        id: sidebarImage.id,
        notes: sidebarImage.notes,
        positivePrompt: sidebarImage.metadata.positivePrompt,
        negativePrompt: sidebarImage.metadata.negativePrompt,
    });
    const isOtherImage = handledBuffers.id !== sidebarImage.id;
    if (
        isOtherImage ||
        handledBuffers.notes !== sidebarImage.notes ||
        handledBuffers.positivePrompt !== sidebarImage.metadata.positivePrompt ||
        handledBuffers.negativePrompt !== sidebarImage.metadata.negativePrompt
    ) {
        setHandledBuffers({
            id: sidebarImage.id,
            notes: sidebarImage.notes,
            positivePrompt: sidebarImage.metadata.positivePrompt,
            negativePrompt: sidebarImage.metadata.negativePrompt,
        });
        // Text typed since the last saved value stays: a failed save is put back late (#498).
        const follow = (draft: string, was = '', now = '') => (isOtherImage || draft === was ? now : draft);
        setNotes(follow(notes, handledBuffers.notes, sidebarImage.notes));
        setPromptValue(follow(promptValue, handledBuffers.positivePrompt, sidebarImage.metadata.positivePrompt));
        setNegativePromptValue(follow(negativePromptValue, handledBuffers.negativePrompt, sidebarImage.metadata.negativePrompt));
    }

    // Reset zoom and the AI result when the display image changes
    useEffect(() => {
        resetZoom();
        ai.closeModal();
        // eslint-disable-next-line react-hooks/exhaustive-deps -- resets the viewer only when the displayed image changes; the ai object is new every render
    }, [
        displayImage.id,
        displayImage.notes,
        displayImage.metadata.positivePrompt,
        displayImage.metadata.negativePrompt,
        displayImage.originalMetadata,
        resetZoom,
    ]);

    const armStatusHudTimeout = useCallback((duration = 1600) => {
        if (statusHudTimeoutRef.current) clearTimeout(statusHudTimeoutRef.current);
        statusHudTimeoutRef.current = setTimeout(() => setShowStatusHud(false), duration);
    }, []);

    const revealStatusHud = useCallback(
        (duration = 1600) => {
            setShowStatusHud(true);
            armStatusHudTimeout(duration);
        },
        [armStatusHudTimeout]
    );

    // A new display image shows the HUD during render; the effect below starts the hide timer.
    const [handledHudImageId, setHandledHudImageId] = useState(displayImage.id);
    if (handledHudImageId !== displayImage.id) {
        setHandledHudImageId(displayImage.id);
        setShowStatusHud(true);
    }

    useEffect(() => {
        armStatusHudTimeout();
        return () => {
            clearTimeout(statusHudTimeoutRef.current as ReturnType<typeof setTimeout>);
        };
    }, [displayImage.id, armStatusHudTimeout]);

    const handleToggleFavorite = useCallback(() => {
        if (!onToggleFavorite) return;
        onToggleFavorite(displayImage.id);
        revealStatusHud(2000);
    }, [displayImage.id, onToggleFavorite, revealStatusHud]);

    const handleTogglePin = useCallback(() => {
        onTogglePin?.(displayImage.id, !displayImage.isPinned);
        revealStatusHud(2000);
    }, [displayImage.id, displayImage.isPinned, onTogglePin, revealStatusHud]);

    // Theater Mode Controls Auto-Hide: show the controls during render, keep the timer in the effect
    const [handledControls, setHandledControls] = useState({ isSidebarOpen, isTheaterMode, scale });
    if (
        handledControls.isSidebarOpen !== isSidebarOpen ||
        handledControls.isTheaterMode !== isTheaterMode ||
        handledControls.scale !== scale
    ) {
        setHandledControls({ isSidebarOpen, isTheaterMode, scale });
        if (isSidebarOpen && !isTheaterMode) setShowControls(true);
    }

    useEffect(() => {
        if (isSidebarOpen && !isTheaterMode) {
            if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
        } else {
            controlsTimeoutRef.current = setTimeout(() => setShowControls(false), 3000);
        }
        return () => {
            if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
        };
    }, [isSidebarOpen, isTheaterMode, scale]);

    const { viewerRef, isOnVisibleButton } = useViewerFocus({
        isOpen: isOpen && !privacyExposureBlocked,
        view: itemExposureBlocked ? 'gate' : 'media',
        isShortcutBlocked,
    });

    // The inert sidebar cannot keep the focus. The viewer holds it until the control can have it back.
    const sidebarRef = useRef<HTMLDivElement>(null);
    const focusedControlRef = useRef<HTMLElement | null>(null);
    useLayoutEffect(() => {
        const focused = document.activeElement;
        if (isHoldingDetails) {
            if (!(focused instanceof HTMLElement) || !sidebarRef.current?.contains(focused)) return;
            focusedControlRef.current = focused;
            viewerRef.current?.focus({ preventScroll: true });
            return;
        }
        if (focused === viewerRef.current) focusedControlRef.current?.focus({ preventScroll: true });
        focusedControlRef.current = null;
    }, [isHoldingDetails, viewerRef]);

    const handleViewerKeyDown = useCallback(
        (e: KeyboardEvent) => {
            if (ai.modalOpen) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    ai.closeModal();
                }
                return;
            }

            const key = e.key.toLowerCase();

            if (e.key === ' ') {
                // A focused button above or beside the viewer owns Space. Space closes the viewer from its own buttons,
                // and from a grid card behind it, which Tab can still reach.
                const isInViewer = e.target instanceof Node && viewerRef.current?.contains(e.target);
                if (!isInViewer && isOnVisibleButton(e.target)) return;
                e.preventDefault();
                onClose();
                return;
            }

            if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                onDelete?.(displayImage.id);
                return;
            }

            // Navigation
            if (e.key === 'ArrowRight' && canNavigateNext) onNext();
            if (e.key === 'ArrowLeft' && canNavigatePrevious) onPrev();

            // Actions
            if (key === 'f' && onToggleFavorite) handleToggleFavorite();
            if (key === 'p' && onTogglePin) handleTogglePin();
            if (key === 'i') onToggleSidebar?.();

            if (e.key === 'Escape') {
                if (isTheaterMode) setIsTheaterMode(false);
                else onClose();
            }
            if (key === 'z') setIsTheaterMode((p) => !p);
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps -- lists ai.modalOpen and ai.closeModal, the members used; the ai object is new every render
        [
            ai.modalOpen,
            ai.closeModal,
            isTheaterMode,
            displayImage.id,
            onNext,
            onPrev,
            canNavigateNext,
            canNavigatePrevious,
            handleToggleFavorite,
            handleTogglePin,
            isOnVisibleButton,
            viewerRef,
            onToggleFavorite,
            onTogglePin,
            onToggleSidebar,
            onDelete,
            onClose,
        ]
    );

    useViewerKeyboard({
        enabled: isOpen,
        blocked: isShortcutBlocked && !ai.modalOpen,
        onKeyDown: handleViewerKeyDown,
    });

    useEffect(() => {
        if (isOpen && privacyExposureBlocked) onClose();
    }, [isOpen, onClose, privacyExposureBlocked]);

    if (!isOpen || privacyExposureBlocked) return null;

    if (itemExposureBlocked) {
        return (
            <motion.div
                ref={viewerRef}
                role="dialog"
                aria-modal="true"
                aria-label="Hidden image"
                tabIndex={-1}
                initial={false}
                animate={{ opacity: 1 }}
                className="fixed inset-0 z-[100] flex bg-gray-950/95 backdrop-blur-md outline-none"
            >
                <MaskedViewerGate mediaLabel="image" onReveal={() => setRevealedImageId(image.id)} onClose={onClose} />
            </motion.div>
        );
    }

    const isSidebarVisible = isSidebarOpen && !isTheaterMode;

    const handleCopyImage = async () => {
        const result = await copyImageToClipboard(displayImage.id);
        if (result.status === 'ok') {
            addToast('Image copied to clipboard', 'success');
        } else if (result.status === 'error') {
            addToast(`Couldn't copy the image: ${result.error}`, 'error');
        }
    };

    const handleOpenExternal = async () => {
        const result = await openFileInDefaultApp(displayImage.id);
        if (result.status === 'error') {
            addToast(result.error, isOsOpenUnavailable(result.error) ? 'info' : 'error');
        }
    };

    const handleShare = () => {
        if (navigator.share) {
            navigator.share({ title: displayImage.filename, url: displayImage.url }).catch((error: unknown) => {
                if (error instanceof DOMException && error.name === 'AbortError') return;
                console.error('[Share] Failed to share image', error);
            });
        }
    };

    return (
        <motion.div
            ref={viewerRef}
            role="dialog"
            aria-modal="true"
            aria-label={`Image viewer: ${displayImage.filename}`}
            tabIndex={-1}
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.2 } }}
            className={`fixed inset-0 z-[100] flex bg-gray-950/95 outline-none ${isTheaterMode ? 'bg-black' : 'backdrop-blur-md'}`}
        >
            {/* Left Area: Canvas */}
            <div
                className="flex-1 relative flex flex-col h-full overflow-hidden"
                onMouseMove={() => {
                    setShowControls(true);
                    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
                    controlsTimeoutRef.current = setTimeout(() => setShowControls(false), 3000);
                }}
            >
                <ViewerToolbar
                    image={displayImage}
                    versionsCount={versions.length}
                    activeVersionIndex={versions.findIndex((v) => v.id === displayImage.id)}
                    showControls={showControls}
                    isTheaterMode={isTheaterMode}
                    isSidebarOpen={isSidebarOpen}
                    onCopy={handleCopyImage}
                    onOpenExternal={handleOpenExternal}
                    onToggleTheater={() => setIsTheaterMode(!isTheaterMode)}
                    onShare={handleShare}
                    onToggleFavorite={onToggleFavorite ? handleToggleFavorite : undefined}
                    onTogglePin={onTogglePin ? handleTogglePin : undefined}
                    onDelete={onDelete ? () => onDelete(displayImage.id) : undefined}
                    onToggleSidebar={onToggleSidebar}
                    onClose={onClose}
                />

                <ImageCanvas
                    image={displayImage}
                    scale={scale}
                    position={position}
                    isDragging={isDragging}
                    showControls={showControls}
                    onPrev={onPrev}
                    onNext={onNext}
                    canNavigatePrevious={canNavigatePrevious}
                    canNavigateNext={canNavigateNext}
                    onClose={onClose}
                    onZoomIn={zoomIn}
                    onZoomOut={zoomOut}
                    onResetZoom={resetZoom}
                    isTheaterMode={isTheaterMode}
                    onToggleTheater={() => setIsTheaterMode(!isTheaterMode)}
                    handlers={handlers}
                />

                <ViewerStatusHud
                    isFavorite={Boolean(displayImage.isFavorite)}
                    isPinned={Boolean(displayImage.isPinned)}
                    isVisible={showStatusHud}
                />

                <VersionSelector
                    versions={versions}
                    activeVersionId={displayImage.id}
                    onVersionSelect={setActiveVersionId}
                    showControls={showControls}
                />
            </div>

            {/* Right Area: Sidebar */}
            <div
                ref={sidebarRef}
                aria-hidden={!isSidebarVisible}
                inert={isSidebarVisible && !isHoldingDetails ? undefined : true}
                className={`h-full z-30 transition-all duration-500 ease-spring overflow-hidden ${isSidebarVisible ? 'w-[420px] opacity-100 translate-x-0' : 'w-0 opacity-0 translate-x-20'}`}
            >
                <MetadataSidebar
                    image={sidebarImage} // Pass active version
                    activeTab={activeTab}
                    setActiveTab={onExplicitTabChange}
                    collections={collections}
                    availableTags={availableTags}
                    modelOptions={modelOptions}
                    disclosure={metadataDisclosure}
                    notes={notes}
                    setNotes={setNotes}
                    promptValue={promptValue}
                    setPromptValue={setPromptValue}
                    negativePromptValue={negativePromptValue}
                    setNegativePromptValue={setNegativePromptValue}
                    onUpdateNotes={onUpdateNotes}
                    onUpdatePrompt={onUpdatePrompt}
                    onUpdateNegativePrompt={onUpdateNegativePrompt}
                    onUpdateModel={onUpdateModel}
                    onUpdateTool={onUpdateTool}
                    onSetImageKind={onSetImageKind}
                    onSetCollectionMembership={onSetCollectionMembership}
                    onSearch={onSearch}
                    onClose={onClose}
                    // Recovery names no image: the app runs it on the open one, which held details do not belong to.
                    onRecoverMetadata={onRecoverMetadata && (() => !isHoldingDetails && onRecoverMetadata())}
                    onRevertMetadata={handleRevertMetadata}
                    onAIAnalysis={() => ai.analyzePrompt(sidebarImage.metadata.positivePrompt, onOpenSettings)}
                    onGenerateVariations={() => ai.generateVariations(sidebarImage.metadata.positivePrompt, onOpenSettings)}
                    isAnalyzing={ai.isAnalyzing}
                    onOpenAIResult={ai.result ? ai.openModal : undefined}
                    palette={palette}
                    isPaletteLoading={isPaletteLoading}
                    isLoading={isReallyLoading && !isHoldingDetails}
                    detailsNotice={
                        ownerSwitchPending && fullImage?.id !== (activeVersionId || image.id)
                            ? 'Full details return after the switch.'
                            : undefined
                    }
                    searchHighlights={searchHighlights}
                    onOpenReferencedImage={onOpenReferencedImage}
                />
            </div>

            <AIResultModal
                isOpen={ai.modalOpen}
                onClose={ai.closeModal}
                type={ai.modalType}
                content={ai.result}
                onCopy={(t) => navigator.clipboard.writeText(t)}
            />
        </motion.div>
    );
};
