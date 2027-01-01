import * as React from 'react';
import { useState, useEffect, useRef } from 'react';
import { ImageOff, AlertCircle } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { repairAssetUrl } from '../../../utils/pathUtils';

interface SmartImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
    src: string;
    alt: string;
    className?: string; // Backwards compatibility: acts as wrapper class
    wrapperClassName?: string; // Explicit wrapper class control
    imgClassName?: string; // Explicit img class control
    fallbackSrc?: string;
    /** Base64 data URI for instant micro-preview (32px) */
    microSrc?: string;
    onImageError?: () => void;
    objectFit?: 'cover' | 'contain' | 'fill' | 'none' | 'scale-down';
    /** Grid tiles: fade a picture in the first time it is shown, never when its tile is mounted again */
    fadeInOnce?: boolean;
}

// Sources shown with `fadeInOnce`, oldest first. VirtualGrid unmounts tiles that scroll away, and the
// webview usually fetches their picture again on return, so `complete` alone cannot tell they were shown.
const MAX_SHOWN_SOURCES = 5000;
const shownSources = new Set<string>();

const rememberShown = (src: string) => {
    shownSources.delete(src);
    shownSources.add(src);
    if (shownSources.size > MAX_SHOWN_SOURCES) {
        for (const oldest of shownSources) {
            shownSources.delete(oldest);
            break;
        }
    }
};

export const SmartImage: React.FC<SmartImageProps> = ({
    src,
    alt,
    className,
    wrapperClassName,
    imgClassName,
    onLoad,
    onError,
    draggable = false,
    onImageError,
    fallbackSrc,
    microSrc,
    objectFit = 'cover',
    fadeInOnce = false,
    ...props
}) => {
    // Use a ref to track the last source to avoid useEffect delays for loading state
    const lastSrcRef = useRef(src);
    // 'ready' is a loaded picture that needs no fade: it was shown before or was complete at mount
    const [status, setStatus] = useState<'loading' | 'loaded' | 'ready' | 'error'>('loading');
    const [retryCount, setRetryCount] = useState(0);
    const [currentSrc, setCurrentSrc] = useState(src);
    const [showShimmer, setShowShimmer] = useState(false);
    const imgRef = useRef<HTMLImageElement>(null);

    // Sync state if src changes
    if (src !== lastSrcRef.current) {
        const isInitial = lastSrcRef.current === undefined;
        lastSrcRef.current = src;
        setCurrentSrc(src);
        // Only reset to loading if it's the very first load or if we were in an error state
        // We DON'T reset status to 'loading' if it was already 'loaded' to prevent flicker
        // instead we let the browser swap the src and handleLoad update it when ready.
        if (status === 'error' || isInitial) {
            setStatus('loading');
        }
        setRetryCount(0);
        setShowShimmer(false);
    }

    // Only show shimmer if loading takes more than 50ms AND no microSrc is available
    useEffect(() => {
        if (status === 'loading' && !microSrc) {
            const timer = setTimeout(() => setShowShimmer(true), 50);
            return () => clearTimeout(timer);
        }
    }, [status, currentSrc, microSrc]);

    const handleLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
        const next = shownSources.has(currentSrc) ? 'ready' : 'loaded';
        if (fadeInOnce) rememberShown(currentSrc);
        // A later load (a changed src) must not touch a fade that is running or done
        setStatus((current) => (current === 'loading' ? next : current));
        if (onLoad) onLoad(e);
    };

    // Check if image is already loaded (cache), before the first paint so that it shows without a fade
    React.useLayoutEffect(() => {
        if (imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
            setStatus((current) => (current === 'loading' ? 'ready' : current));
        }
    }, [currentSrc]);

    const handleError = (e: React.SyntheticEvent<HTMLImageElement>) => {
        if (retryCount < 3) {
            setTimeout(
                () => {
                    setRetryCount((c) => c + 1);
                },
                Math.pow(2, retryCount) * 500
            );
        } else if (fallbackSrc && currentSrc !== fallbackSrc) {
            setCurrentSrc(fallbackSrc);
            setRetryCount(0);
            setStatus('loading');
            setShowShimmer(false);
        } else {
            setStatus('error');
            if (onImageError) onImageError();
        }
        if (onError) onError(e);
    };

    const processedSrc = React.useMemo(() => {
        if (!currentSrc) return '';

        let result = currentSrc;

        try {
            // If it's already an asset URL, use it directly to avoid double-encoding
            if (currentSrc.startsWith('http://asset.localhost/') || currentSrc.startsWith('asset:')) {
                result = repairAssetUrl(currentSrc);
            }
            // Handle local paths that aren't yet converted
            else if (!currentSrc.startsWith('http') && !currentSrc.startsWith('blob:') && !currentSrc.startsWith('data:')) {
                // Normalize slashes but DO NOT encode them before convertFileSrc
                const normalizedPath = currentSrc.replace(/\\/g, '/');
                const url = convertFileSrc(normalizedPath);
                result = repairAssetUrl(url);
            }
        } catch (e) {
            console.warn('[SmartImage] Error normalizing URL:', e, { currentSrc });
        }

        // Add cache-buster when retrying to force browser to reload
        if (retryCount > 0 && result && !result.includes('?')) {
            result = `${result}?retry=${retryCount}`;
        } else if (retryCount > 0 && result) {
            result = `${result}&retry=${retryCount}`;
        }

        return result;
    }, [currentSrc, retryCount]);

    const finalWrapperClass = wrapperClassName || className || '';
    const isShown = status === 'loaded' || status === 'ready';
    const loadingClasses = fadeInOnce
        ? `${isShown ? 'opacity-100' : 'opacity-0'} ${status === 'loaded' ? 'thumbnail-fade-in' : ''}`
        : `transition-all duration-500 ease-out ${isShown ? 'opacity-100 scale-100' : 'opacity-0 scale-95'}`;
    const finalImgClass = `${imgClassName || 'w-full h-full'} ${loadingClasses}`;

    // Extract filename for display in error state
    const displayFilename = React.useMemo(() => {
        try {
            const source = currentSrc.replace(/\?v=[\d.-]+$/, ''); // the token getThumbnailSrc adds
            const path = source.startsWith('http') ? decodeURIComponent(source.split('/').pop() || '') : source.split(/[\\/]/).pop();
            return path || 'Unknown Image';
        } catch {
            return 'Unknown Image';
        }
    }, [currentSrc]);

    if (!src && !fallbackSrc) {
        return (
            <div
                className={`flex items-center justify-center bg-gray-100 dark:bg-white/5 text-gray-300 dark:text-gray-600 ${finalWrapperClass}`}
            >
                <ImageOff className="w-1/3 h-1/3" />
            </div>
        );
    }

    return (
        <div className={`relative overflow-hidden ${finalWrapperClass}`}>
            {/* Micro-thumbnail: Instant blurred preview while main image loads */}
            {microSrc && status === 'loading' && (
                <img
                    src={microSrc}
                    alt=""
                    aria-hidden="true"
                    className="absolute inset-0 w-full h-full blur-sm scale-110"
                    style={{ objectFit }}
                />
            )}

            {/* Shimmer fallback: Only show if no microSrc and loading takes time */}
            {status === 'loading' && showShimmer && !microSrc && (
                <div className="absolute inset-0 bg-gray-200 dark:bg-white/5 overflow-hidden">
                    <div className="absolute inset-0 bg-gradient-to-tr from-transparent via-white/10 to-transparent -translate-x-full animate-shimmer" />
                </div>
            )}

            {status === 'error' ? (
                <div className="absolute inset-0 bg-gray-100 dark:bg-zinc-900 flex flex-col items-center justify-center text-gray-400 dark:text-gray-600 p-4 border border-gray-200 dark:border-white/5">
                    <AlertCircle className="w-8 h-8 mb-2 opacity-50 text-red-500/50" />
                    <span className="text-xs text-center font-medium">Failed to load</span>
                    <span className="text-[10px] text-center opacity-70 mt-1 truncate max-w-full font-mono">{displayFilename}</span>
                </div>
            ) : (
                <img
                    // Removed key={`${currentSrc}-${retryCount}`} to prevent remounting the img element
                    // This allows the browser to keep the old image visible while the new one loads,
                    // preventing a flicker. The src attribute change itself triggers the load.
                    ref={imgRef}
                    src={processedSrc}
                    alt={alt}
                    draggable={draggable}
                    onLoad={handleLoad}
                    onError={handleError}
                    style={{ objectFit }}
                    className={finalImgClass}
                    decoding="async"
                    {...props}
                />
            )}
        </div>
    );
};
