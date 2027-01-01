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

/**
 * The sidebar is inert while it holds the previous image's details, so it cannot keep the focus: the viewer takes it.
 * Only a text field gets it back. A button would show its tooltip again on every step.
 */
export const useSidebarFocusHold = (
    isHolding: boolean,
    sidebarRef: React.RefObject<HTMLElement | null>,
    viewerRef: React.RefObject<HTMLElement | null>
): void => {
    const textFieldRef = React.useRef<HTMLElement | null>(null);

    React.useLayoutEffect(() => {
        const viewer = viewerRef.current;
        const focused = document.activeElement;
        if (isHolding) {
            if (!viewer || !(focused instanceof HTMLElement) || !sidebarRef.current?.contains(focused)) return;
            viewer.focus({ preventScroll: true });
            if (!focused.matches('input, textarea, select')) return;
            textFieldRef.current = focused;
            swallowTyping(viewer);
            return;
        }
        if (focused === viewer) textFieldRef.current?.focus({ preventScroll: true });
        textFieldRef.current = null;
    }, [isHolding, sidebarRef, viewerRef]);
};
