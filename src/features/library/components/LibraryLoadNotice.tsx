import { useId, type KeyboardEvent } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

interface LibraryLoadNoticeProps {
    /** A bar above the images, or a line after the last one. */
    placement: 'above' | 'end';
    /** Null while nothing failed. Keep the component mounted: screen readers announce text that arrives in a region they know. */
    message: string | null;
    isRetrying: boolean;
    onRetry: () => void;
}

// The gallery's window shortcuts take Enter and Space to open the selected image, and would cancel the press.
const keepFromShortcuts = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
};

/** Says that a load failed while the images already loaded stay on screen (#487). */
export const LibraryLoadNotice = ({ placement, message, isRetrying, onRetry }: LibraryLoadNoticeProps) => {
    const messageId = useId();
    const look = placement === 'above' ? 'border-b border-red-200 bg-red-50 px-6 py-2 dark:border-red-500/20 dark:bg-red-500/10' : 'h-24';

    return (
        <div
            className={`grid shrink-0 transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${message ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
        >
            <div className="min-h-0 overflow-hidden">
                <div className={message ? `flex items-center justify-center gap-3 text-xs text-gray-700 dark:text-zinc-200 ${look}` : ''}>
                    {message && <AlertTriangle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-300" aria-hidden="true" />}
                    <p id={messageId} role="status">
                        {message}
                    </p>
                    {message && (
                        <button
                            type="button"
                            // Not `disabled`, which would drop the keyboard focus while the retry runs.
                            aria-disabled={isRetrying}
                            aria-describedby={messageId}
                            onClick={isRetrying ? undefined : onRetry}
                            onKeyDown={keepFromShortcuts}
                            className="inline-flex min-w-28 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-1.5 font-semibold text-white transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sage-500 aria-disabled:cursor-wait aria-disabled:opacity-60 dark:bg-white/10 dark:hover:bg-white/20"
                        >
                            <RotateCw className={`h-3.5 w-3.5 ${isRetrying ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
                            {isRetrying ? 'Retrying…' : 'Retry'}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};
