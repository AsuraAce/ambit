import { act, render, screen } from '@testing-library/react';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useViewerFocus } from './useViewerFocus';

const Viewer: React.FC<{ name: string; view?: string; isShortcutBlocked?: boolean }> = ({
    name,
    view = 'media',
    isShortcutBlocked = false,
}) => {
    const { viewerRef } = useViewerFocus({ isOpen: true, view, isShortcutBlocked });
    return (
        <div ref={viewerRef} role="dialog" aria-label={name} tabIndex={-1}>
            <button key={view}>{`${name} ${view}`}</button>
        </div>
    );
};

const rect = (left: number, width: number) => new DOMRect(left, 0, width, 100);
const pressEnter = (target: Element) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
        target.dispatchEvent(event);
    });
    return event;
};

describe('useViewerFocus', () => {
    let gallery: HTMLElement;
    let card: HTMLButtonElement;

    beforeEach(() => {
        gallery = document.createElement('main');
        gallery.tabIndex = -1;
        card = document.createElement('button');
        gallery.appendChild(card);
        document.body.appendChild(gallery);
        card.focus();
    });
    afterEach(() => {
        gallery.remove();
        vi.restoreAllMocks();
    });

    it('takes the focus from the card that opened it and gives it back on close', () => {
        const { unmount } = render(<Viewer name="Image" />);
        expect(document.activeElement).toBe(screen.getByRole('dialog'));
        unmount();
        expect(document.activeElement).toBe(card);
    });

    // Stepping from an image to a video: the image viewer fades out while the video viewer is already open.
    it('still gives the focus back to the card after one viewer replaced another', () => {
        const { rerender, unmount } = render(<Viewer key="image" name="Image" />);
        rerender(
            <>
                <Viewer key="image" name="Image" />
                <Viewer key="video" name="Video" />
            </>
        );
        rerender(
            <>
                <Viewer key="video" name="Video" />
            </>
        );
        expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Video' }));
        unmount();
        expect(document.activeElement).toBe(card);
    });

    it('gives the focus to the gallery when the card is gone', () => {
        const { unmount } = render(<Viewer name="Image" />);
        card.remove();
        unmount();
        expect(document.activeElement).toBe(gallery);
    });

    it('leaves the focus where the user put it before the viewer finished closing', () => {
        const search = document.createElement('input');
        gallery.appendChild(search);
        const { unmount } = render(<Viewer name="Image" />);
        search.focus();
        unmount();
        expect(document.activeElement).toBe(search);
    });

    it('takes the focus again when its focused button goes away, and still knows the card', () => {
        const { rerender, unmount } = render(<Viewer name="Image" view="gate" />);
        screen.getByRole('button', { name: 'Image gate' }).focus();
        rerender(<Viewer name="Image" view="media" />);
        expect(document.activeElement).toBe(screen.getByRole('dialog'));
        unmount();
        expect(document.activeElement).toBe(card);
    });

    it('still knows the card when the view changes while the viewer has the focus', () => {
        const { rerender, unmount } = render(<Viewer name="Image" view="gate" />);
        rerender(<Viewer name="Image" view="media" />);
        unmount();
        expect(document.activeElement).toBe(card);
    });

    it('leaves the focus on a dialog above it when the view changes', () => {
        const { rerender } = render(<Viewer name="Image" view="gate" />);
        const layer = document.createElement('div');
        layer.setAttribute('role', 'dialog');
        layer.tabIndex = -1;
        gallery.appendChild(layer);
        layer.focus();
        rerender(<Viewer name="Image" view="media" />);
        expect(document.activeElement).toBe(layer);
    });

    // Help and Settings have no dialog role. Shift+H there can reveal the image in the viewer behind them.
    it('leaves the focus on a modal without a dialog role when the view changes, and still knows the card', () => {
        const { rerender, unmount } = render(<Viewer name="Image" view="gate" />);
        const close = document.createElement('button');
        document.body.appendChild(close);
        rerender(<Viewer name="Image" view="gate" isShortcutBlocked />);
        close.focus();
        rerender(<Viewer name="Image" view="media" isShortcutBlocked />);
        expect(document.activeElement).toBe(close);

        close.remove();
        rerender(<Viewer name="Image" view="media" />);
        unmount();
        expect(document.activeElement).toBe(card);
    });

    // A click on plain text in Help drops the focus. Enter must not press the card behind both.
    it('does not give the card the focus when the view changes under a modal that lost it', () => {
        const { rerender, unmount } = render(<Viewer name="Image" view="gate" />);
        rerender(<Viewer name="Image" view="gate" isShortcutBlocked />);
        screen.getByRole('dialog').blur();
        rerender(<Viewer name="Image" view="media" isShortcutBlocked />);
        expect(document.activeElement).toBe(document.body);

        unmount();
        expect(document.activeElement).toBe(card);
    });

    describe('Enter', () => {
        const place = (target: Element, box: DOMRect) => vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(box);

        it('never reaches a card behind the viewer', () => {
            render(<Viewer name="Image" />);
            place(screen.getByRole('dialog'), rect(200, 800));
            place(card, rect(300, 100));
            const onKeyDown = vi.fn();
            card.addEventListener('keydown', onKeyDown);
            card.focus();
            expect(pressEnter(card).defaultPrevented).toBe(true);
            expect(onKeyDown).not.toHaveBeenCalled();
        });

        // The viewer opened from Maintenance leaves the sidebar beside it visible and usable.
        it('still presses a button beside the viewer', () => {
            render(<Viewer name="Image" />);
            place(screen.getByRole('dialog'), rect(200, 800));
            place(card, rect(20, 100));
            expect(pressEnter(card).defaultPrevented).toBe(false);
        });

        it('still presses a button in the viewer', () => {
            render(<Viewer name="Image" />);
            expect(pressEnter(screen.getByRole('button', { name: 'Image media' })).defaultPrevented).toBe(false);
        });

        it.each([
            ['a dialog', 'role', 'dialog'],
            ['the activity dock', 'data-activity-dock', ''],
            ['a toast', 'data-toasts', ''],
        ])('still presses a button on %s above the viewer', (_place, name, value) => {
            render(<Viewer name="Image" />);
            const layer = document.createElement('div');
            layer.setAttribute(name, value);
            layer.appendChild(card);
            gallery.appendChild(layer);
            expect(pressEnter(card).defaultPrevented).toBe(false);
        });

        // The command palette has no dialog role; the app reports it as a blocked shortcut.
        it('is left alone while a modal blocks the viewer shortcuts', () => {
            render(<Viewer name="Image" isShortcutBlocked />);
            expect(pressEnter(card).defaultPrevented).toBe(false);
        });
    });
});
