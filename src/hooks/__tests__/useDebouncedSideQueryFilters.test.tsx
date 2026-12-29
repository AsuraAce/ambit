import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultFilters } from '../../utils/filterState';
import type { FilterState } from '../../types';
import { useDebouncedSideQueryFilters } from '../useDebouncedSideQueryFilters';

describe('useDebouncedSideQueryFilters', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const renderFilters = () =>
        renderHook(({ filters }: { filters: FilterState }) => useDebouncedSideQueryFilters(filters), {
            initialProps: { filters: createDefaultFilters() },
        });

    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

    // Literal times: the filter panel must follow a search quickly, so a longer wait has to fail here.
    it('follows a new search after 0.3 seconds', () => {
        const { result, rerender } = renderFilters();

        rerender({ filters: createDefaultFilters({ searchQuery: 'fox' }) });
        wait(299);
        expect(result.current.searchQuery).toBe('');

        wait(1);
        expect(result.current.searchQuery).toBe('fox');
    });

    it('starts the wait again when the search changes, and skips the search in between', () => {
        const { result, rerender } = renderFilters();

        rerender({ filters: createDefaultFilters({ searchQuery: 'fo' }) });
        wait(200);
        rerender({ filters: createDefaultFilters({ searchQuery: 'fox' }) });
        wait(200);
        expect(result.current.searchQuery).toBe('');

        wait(100);
        expect(result.current.searchQuery).toBe('fox');
    });

    it('follows any other filter at once, together with a search that was still waiting', () => {
        const { result, rerender } = renderFilters();

        rerender({ filters: createDefaultFilters({ searchQuery: 'fox' }) });
        rerender({ filters: createDefaultFilters({ searchQuery: 'fox', favoritesOnly: true }) });

        expect(result.current.favoritesOnly).toBe(true);
        expect(result.current.searchQuery).toBe('fox');
    });
});
