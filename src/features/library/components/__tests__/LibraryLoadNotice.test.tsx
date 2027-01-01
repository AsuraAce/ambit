import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LibraryLoadNotice } from '../LibraryLoadNotice';

describe('LibraryLoadNotice', () => {
    const notice = (message: string | null, isRetrying = false, onRetry = vi.fn()) => (
        <LibraryLoadNotice placement="above" message={message} isRetrying={isRetrying} onRetry={onRetry} />
    );

    it('puts only the message in a polite region that was there before it', () => {
        // A region that arrives with its text is often not read out, and a label inside it would be read out on every retry.
        const view = render(notice(null));
        const region = screen.getByRole('status');
        expect(region.textContent).toBe('');
        expect(screen.queryByRole('button')).toBeNull();

        view.rerender(notice('More images could not load.'));
        expect(screen.getByRole('status')).toBe(region);
        expect(region.textContent).toBe('More images could not load.');

        view.rerender(notice('More images could not load.', true));
        expect(region.textContent).toBe('More images could not load.');
    });

    it('cannot be pressed twice, and keeps the keyboard focus while the retry runs', () => {
        const onRetry = vi.fn();
        const view = render(notice('More images could not load.', false, onRetry));
        const button = screen.getByRole('button', { name: 'Retry' });
        button.focus();
        fireEvent.click(button);
        view.rerender(notice('More images could not load.', true, onRetry));
        fireEvent.click(button);

        expect(onRetry).toHaveBeenCalledOnce();
        expect(button.textContent).toBe('Retrying…');
        expect(button.getAttribute('aria-disabled')).toBe('true');
        expect(document.activeElement).toBe(button);
    });

    it('keeps Enter and Space for the button, and leaves other keys to the gallery', () => {
        // The gallery's window shortcuts open the selected image on both and cancel the press.
        const pressed: string[] = [];
        const listener = (event: KeyboardEvent) => void pressed.push(event.key);
        window.addEventListener('keydown', listener);
        render(notice('More images could not load.'));
        const button = screen.getByRole('button', { name: 'Retry' });
        for (const key of ['Enter', ' ', 'Escape']) fireEvent.keyDown(button, { key });
        window.removeEventListener('keydown', listener);

        expect(pressed).toEqual(['Escape']);
    });
});
