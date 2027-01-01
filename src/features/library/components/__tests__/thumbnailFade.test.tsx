import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '../../../../test/testUtils';
import { GeneratorTool, type AIImage } from '../../../../types';
import { ImageCard } from '../ImageCard';

// #486: a new picture fades in over its grey card, so a fast collection switch does not flash.
// These tests use the real SmartImage. What counts as shown is remembered per URL for the whole
// session, so each test uses its own file name.

const FADE = 'thumbnail-fade-in';

const image = (name: string, overrides: Partial<AIImage> = {}): AIImage => ({
    id: name,
    url: `https://example.test/source/${name}.png`,
    thumbnailUrl: `https://example.test/thumb/${name}.webp`,
    filename: `${name}.png`,
    timestamp: 1,
    width: 1024,
    height: 768,
    isFavorite: false,
    isPinned: false,
    metadata: {
        tool: GeneratorTool.COMFYUI,
        model: 'flux_dev',
        seed: 1,
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: '',
        negativePrompt: '',
    },
    ...overrides,
});

const card = (asset: AIImage, props: Partial<React.ComponentProps<typeof ImageCard>> = {}) => (
    <ImageCard image={asset} isSelected={false} onClick={vi.fn()} onToggleSelection={vi.fn()} onToggleFavorite={vi.fn()} {...props} />
);

const picture = (name: string) => screen.getByAltText(`${name}.png`);

describe('thumbnail fade', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('keeps a new picture hidden until it has loaded, then fades it in', () => {
        render(card(image('first-show')));
        expect(picture('first-show').className).toContain('opacity-0');
        expect(picture('first-show').className).not.toContain(FADE);

        fireEvent.load(picture('first-show'));

        expect(picture('first-show').className).toContain(FADE);
        expect(picture('first-show').className).not.toContain('opacity-0');
    });

    it('does not fade a picture again when its tile scrolls away and comes back', () => {
        const { unmount } = render(card(image('scroll-back')));
        fireEvent.load(picture('scroll-back'));
        unmount();

        render(card(image('scroll-back')));
        fireEvent.load(picture('scroll-back'));

        expect(picture('scroll-back').className).toContain('opacity-100');
        expect(picture('scroll-back').className).not.toContain(FADE);
    });

    it('shows a picture the browser already holds in the first render, without a fade', () => {
        vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
        vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(384);

        render(card(image('in-memory')));
        expect(picture('in-memory').className).toContain('opacity-100');

        // The browser still sends the load event of a picture that was complete at mount.
        fireEvent.load(picture('in-memory'));
        expect(picture('in-memory').className).not.toContain(FADE);
    });

    it('does not restart the fade on a favorite, pin, selection, hover or repeated load', () => {
        const { container, rerender } = render(card(image('re-render')));
        fireEvent.load(picture('re-render'));
        const element = picture('re-render');
        // A CSS animation restarts when its element is replaced or its class goes away and comes back.
        const classChanges: (string | null)[] = [];
        const observer = new MutationObserver(() => undefined);
        observer.observe(element, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });

        rerender(card(image('re-render', { isFavorite: true })));
        rerender(card(image('re-render', { isFavorite: true, isPinned: true })));
        rerender(card(image('re-render', { isFavorite: true, isPinned: true }), { isSelected: true }));
        fireEvent.mouseEnter(container.firstElementChild as HTMLElement);
        fireEvent.mouseLeave(container.firstElementChild as HTMLElement);
        fireEvent.load(element);

        classChanges.push(...observer.takeRecords().map((record) => record.oldValue));
        observer.disconnect();
        expect(picture('re-render')).toBe(element);
        expect(classChanges).toEqual([]);
        expect(element.className).toContain(FADE);
    });

    it('fades the picture of a replaced file, which has a new URL', () => {
        const thumbnailUrl = 'https://example.test/thumb/replaced.webp';
        const { unmount } = render(card(image('replaced', { thumbnailUrl: `${thumbnailUrl}?v=1` })));
        fireEvent.load(picture('replaced'));
        unmount();

        render(card(image('replaced', { thumbnailUrl: `${thumbnailUrl}?v=2` })));
        fireEvent.load(picture('replaced'));

        expect(picture('replaced').className).toContain(FADE);
    });

    it('blurs and covers a masked picture before it loads and while it fades', () => {
        render(card(image('masked'), { isMasked: true }));
        const expectMasked = () => {
            expect(picture('masked').parentElement?.className).toContain('blur-xl');
            expect(screen.getByText('Hidden Content')).toBeTruthy();
        };

        expectMasked();
        fireEvent.load(picture('masked'));
        expect(picture('masked').className).toContain(FADE);
        expectMasked();
    });

    describe('stylesheet', () => {
        const css = readFileSync(resolve(__dirname, '../../../../index.css'), 'utf8').replace(/\r\n/g, '\n');

        it('switches the fade off when the system asks for reduced motion', () => {
            const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
            const rule = [...reduced.matchAll(/([^{}]+)\{([^}]*)\}/g)].find(([, selector]) => selector.includes(`.${FADE}`));

            expect(rule?.[2]).toContain('animation: none');
        });

        it('animates opacity only, so the fade never moves a tile or touches the privacy blur', () => {
            const keyframes = css.match(new RegExp(`@keyframes ${FADE} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
            const properties = [...keyframes.matchAll(/([\w-]+):/g)].map(([, property]) => property);

            expect(properties).toEqual(['opacity']);
        });
    });
});
