import * as React from 'react';

interface UseViewerFocusOptions {
    isOpen: boolean;
    /** What the viewer shows. A change can remove the focused button, so the viewer takes the focus again. */
    view: string;
    isShortcutBlocked: boolean;
}

/** Layers that are drawn above a viewer. */
const FRONT_LAYERS = '[role="dialog"], [data-activity-dock], [data-toasts]';

/** What had the focus before the viewer opened. Shared, so it survives one viewer replacing the other. */
let opener: HTMLElement | null = null;
const openViewers = new Set<HTMLElement>();

const isBehind = (viewer: HTMLElement | null, target: Element): boolean => {
    if (!viewer || viewer.contains(target) || target.closest(FRONT_LAYERS)) return false;
    // The viewer opened from Maintenance fills only the workspace: buttons beside it stay visible and usable.
    const area = viewer.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    return x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;
};

/** Keeps the focus in an open viewer and returns it to the gallery on close. */
export const useViewerFocus = ({ isOpen, view, isShortcutBlocked }: UseViewerFocusOptions) => {
    const viewerRef = React.useRef<HTMLDivElement>(null);
    const isShortcutBlockedRef = React.useRef(isShortcutBlocked);
    React.useLayoutEffect(() => {
        isShortcutBlockedRef.current = isShortcutBlocked;
    }, [isShortcutBlocked]);

    React.useEffect(() => {
        const viewer = viewerRef.current;
        if (!isOpen || !viewer) return;
        openViewers.add(viewer);
        const active = document.activeElement;
        const isInViewer = [...openViewers].some((open) => open.contains(active));
        // The workflow graph, a modal, the dock or a toast keeps the focus it has. Not every modal has the dialog role.
        const isInFront = isShortcutBlockedRef.current || active?.closest(FRONT_LAYERS);
        if (isInViewer || !isInFront) {
            if (!isInViewer) opener = active instanceof HTMLElement ? active : null;
            if (!viewer.contains(active)) viewer.focus({ preventScroll: true });
        }

        const workspace = opener?.closest('main');
        return () => {
            openViewers.delete(viewer);
            // Only the view changed, under a modal: the card behind both must not get the focus.
            if (viewer.isConnected && isShortcutBlockedRef.current) return;
            // Only a focus that went away with the viewer is given back, not one the user or another viewer has.
            if (document.activeElement !== document.body) return;
            const target = opener?.isConnected ? opener : workspace;
            target?.focus({ preventScroll: true });
        };
    }, [isOpen, view]);

    React.useEffect(() => {
        if (!isOpen || isShortcutBlocked) return;
        // Tab can still reach a card behind the viewer. Enter there would open its image in place of this one.
        const keepEnter = (event: KeyboardEvent) => {
            if (event.key !== 'Enter' || !(event.target instanceof Element) || !isBehind(viewerRef.current, event.target)) return;
            event.preventDefault();
            event.stopPropagation();
        };
        window.addEventListener('keydown', keepEnter, true);
        return () => window.removeEventListener('keydown', keepEnter, true);
    }, [isOpen, isShortcutBlocked]);

    /** Whether the key belongs to a focused button the user can see: in the viewer, above it or beside it. */
    const isOnVisibleButton = React.useCallback((target: EventTarget | null): boolean => {
        const button = target instanceof Element ? target.closest('button') : null;
        return button !== null && !isBehind(viewerRef.current, button);
    }, []);

    return { viewerRef, isOnVisibleButton };
};
