import * as React from 'react';

/**
 * Keeps the keys of a user who is still typing away from every shortcut, the viewer's and the app's. It ends when the
 * focus moves on, or when the user clicks or presses Escape.
 */
const swallowTyping = (viewer: HTMLElement): void => {
    const stop = () => {
        viewer.removeEventListener('keydown', handleKeyDown);
        viewer.removeEventListener('blur', handleBlur);
        viewer.removeEventListener('pointerdown', stop);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.target !== viewer || event.key === 'Tab') return;
        event.stopPropagation();
        if (event.key === 'Escape') stop();
    };
    // Switching to another window also blurs the viewer, but leaves it the active element.
    const handleBlur = () => {
        if (document.activeElement !== viewer) stop();
    };
    viewer.addEventListener('keydown', handleKeyDown);
    viewer.addEventListener('blur', handleBlur);
    viewer.addEventListener('pointerdown', stop);
};

/** Space and Enter were meant for the button that lost the focus: without it, Space would close the viewer. */
const swallowPresses = (viewer: HTMLElement): (() => void) => {
    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.target !== viewer || (event.key !== ' ' && event.key !== 'Enter')) return;
        event.preventDefault();
        event.stopPropagation();
    };
    viewer.addEventListener('keydown', handleKeyDown);
    return () => viewer.removeEventListener('keydown', handleKeyDown);
};

/** The mark tells a `TooltipButton` not to open its tooltip for this focus. */
const returnFocus = (element: HTMLElement): void => {
    element.dataset.quietFocus = '';
    element.focus({ preventScroll: true });
    delete element.dataset.quietFocus;
};

/**
 * The sidebar is inert while it holds the previous image's details, so it cannot keep the focus: the viewer takes it.
 * The field or button gets it back afterwards, if it is still there and the user has not moved the focus.
 *
 * A user who just clicked outside the sidebar is not typing, even if the focus stayed in the text field. The keys then
 * belong to the viewer at once.
 */
export const useSidebarFocusHold = (
    isHolding: boolean,
    sidebarRef: React.RefObject<HTMLElement | null>,
    viewerRef: React.RefObject<HTMLElement | null>
): void => {
    const heldFocusRef = React.useRef<HTMLElement | null>(null);
    const hasPointerLeftRef = React.useRef(false);

    React.useEffect(() => {
        const handlePointerDown = (event: PointerEvent) => {
            hasPointerLeftRef.current = event.target instanceof Node && !sidebarRef.current?.contains(event.target);
        };
        const handleReturn = () => {
            hasPointerLeftRef.current = false;
        };
        window.addEventListener('pointerdown', handlePointerDown, true);
        window.addEventListener('keydown', handleReturn, true);
        window.addEventListener('focusin', handleReturn, true);
        return () => {
            window.removeEventListener('pointerdown', handlePointerDown, true);
            window.removeEventListener('keydown', handleReturn, true);
            window.removeEventListener('focusin', handleReturn, true);
        };
    }, [sidebarRef]);

    React.useLayoutEffect(() => {
        const viewer = viewerRef.current;
        const focused = document.activeElement;
        if (isHolding) {
            if (!viewer || !(focused instanceof HTMLElement) || !sidebarRef.current?.contains(focused)) return;
            const hasPointerLeft = hasPointerLeftRef.current;
            viewer.focus({ preventScroll: true });
            const isTextField = focused.matches('input, textarea, select');
            if (isTextField && hasPointerLeft) return;
            heldFocusRef.current = focused;
            if (!isTextField) return swallowPresses(viewer);
            swallowTyping(viewer);
            return;
        }
        if (focused === viewer && heldFocusRef.current) returnFocus(heldFocusRef.current);
        heldFocusRef.current = null;
    }, [isHolding, sidebarRef, viewerRef]);
};
