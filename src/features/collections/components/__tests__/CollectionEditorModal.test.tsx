import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, FilterState, GeneratorTool } from '../../../../types';
import { CollectionEditorModal } from '../CollectionEditorModal';
import { useInvokeOwnerScopeStore } from '../../../../stores/invokeOwnerScopeStore';

vi.mock('framer-motion', async () => {
    const ReactModule = await import('react');
    type MotionProps = React.HTMLAttributes<HTMLDivElement> & {
        initial?: unknown;
        animate?: unknown;
        exit?: unknown;
        transition?: unknown;
    };
    return {
        AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
        motion: {
            div: ({ initial: _initial, animate: _animate, exit: _exit, transition: _transition, ...props }: MotionProps) =>
                ReactModule.createElement('div', props),
        },
    };
});

vi.mock('../../../../utils/dateFilters', () => ({
    getDateFilterLabel: (filters: FilterState) => (filters.dateRange === 'all' ? null : `Date:${filters.dateRange}`),
}));

const createFilters = (overrides: Partial<FilterState> = {}): FilterState => ({
    searchQuery: '',
    sourceKind: 'all',
    models: [],
    tools: [],
    loras: [],
    embeddings: [],
    hypernetworks: [],
    samplers: [],
    generationTypes: [],
    controlNets: [],
    ipAdapters: [],
    dateRange: 'all',
    favoritesOnly: false,
    collectionId: null,
    ...overrides,
});

const createCollection = (filters?: FilterState): Collection => ({
    id: 'collection-1',
    name: 'Portfolio',
    imageIds: [],
    createdAt: 1,
    filters,
});

const clickRemoveForText = (text: string | RegExp) => {
    const label = screen.getByText(text);
    const chip = label.parentElement;
    const button = chip?.querySelector('button');
    if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing remove button for ${String(text)}`);
    fireEvent.click(button);
};

describe('CollectionEditorModal', () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const onCountLeaving = vi.fn<(id: string, nextRules: FilterState | undefined) => Promise<number>>();
    const currentFilters = createFilters({ models: ['current-model'], favoritesOnly: true });

    beforeEach(() => {
        vi.clearAllMocks();
        onCountLeaving.mockReset().mockResolvedValue(0);
        useInvokeOwnerScopeStore.getState().resetOwnerScopeState();
    });

    it('offers All Users and discovered owners for Ambit collection visibility', async () => {
        const onUpdateScope = vi.fn().mockResolvedValue(true);
        useInvokeOwnerScopeStore.getState().setOwnerScopeState({
            status: 'ready',
            scope: { mode: 'all', dbPath: 'invoke.db', imagesRoot: 'C:/Invoke' },
            discovery: {
                schemaMode: 'multi_user',
                dbPath: 'invoke.db',
                imagesRoot: 'C:/Invoke',
                unassignedImageCount: 0,
                owners: [{ ownerId: 'jupiter', displayName: 'Jupiter', imageCount: 4 }],
            },
        });
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{ ...createCollection(), source: 'ambit', invokeSourceId: 'invoke.db' }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
                onUpdateScope={onUpdateScope}
            />
        );

        fireEvent.change(screen.getByRole('combobox', { name: 'Collection visibility' }), {
            target: { value: 'owner:jupiter' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Update Visibility' }));

        await waitFor(() =>
            expect(onUpdateScope).toHaveBeenCalledWith('collection-1', {
                mode: 'owner',
                dbPath: 'invoke.db',
                ownerId: 'jupiter',
            })
        );
        expect(onClose).toHaveBeenCalled();
    });

    it('renders nothing without a collection or while closed', () => {
        const { container, rerender } = render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={null}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        expect(container.innerHTML).toBe('');

        rerender(
            <CollectionEditorModal
                isOpen={false}
                onClose={onClose}
                collection={createCollection()}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        expect(container.innerHTML).toBe('');
    });

    it('shows InvokeAI source state and resets local organization only when the source is available', async () => {
        const onResetInvokeCollection = vi.fn().mockResolvedValue(true);
        const { rerender } = render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{
                    ...createCollection(),
                    source: 'invoke',
                    name: 'Local label',
                    invokeSourceName: 'Upstream label',
                    invokeNameOverridden: true,
                    invokeSourcePresent: false,
                }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
                onResetInvokeCollection={onResetInvokeCollection}
            />
        );

        expect(screen.getByText('Source unavailable')).toBeTruthy();
        expect(screen.getByText(/Local name override/)).toBeTruthy();
        expect((screen.getByRole('button', { name: /reset to invokeai/i }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.queryByText('Collection Rules')).toBeNull();

        rerender(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{
                    ...createCollection(),
                    source: 'invoke',
                    name: 'Local label',
                    invokeSourceName: 'Upstream label',
                    invokeNameOverridden: true,
                    invokeSourcePresent: true,
                }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
                onResetInvokeCollection={onResetInvokeCollection}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: /reset to invokeai/i }));
        expect(onResetInvokeCollection).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog', { name: 'Reset to InvokeAI?' })).toBeTruthy();
        expect(screen.getByText(/last synced InvokeAI version/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(onResetInvokeCollection).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: /reset to invokeai/i }));
        fireEvent.click(screen.getByRole('button', { name: 'Reset Collection' }));
        await waitFor(() => expect(onResetInvokeCollection).toHaveBeenCalledWith('collection-1'));
        expect(onClose).toHaveBeenCalled();
    });

    it('shows explicit local rename intent even when the source name matches', () => {
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
                filters={currentFilters}
                collection={{
                    ...createCollection(),
                    source: 'invoke',
                    invokeSourceName: 'Portfolio',
                    invokeNameOverridden: true,
                    invokeOwnerId: 'owner-a',
                }}
            />
        );
        expect(screen.getByText(/Local name override/)).toBeTruthy();
        expect(screen.getByText('Linked to InvokeAI · owner-a')).toBeTruthy();
    });

    it('saves static drafts and makes them smart without a question when no image leaves', async () => {
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection()}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        expect(screen.getByText('Static')).toBeTruthy();
        expect(screen.queryByText(/No active rules/)).toBeNull();
        expect(screen.queryByRole('button', { name: /remove all rules/i })).toBeNull();
        expect(screen.queryByRole('button', { name: /update with current view/i })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        expect(onSave).toHaveBeenCalledWith('collection-1', undefined);
        expect(onClose).toHaveBeenCalledOnce();
        expect(onCountLeaving).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: /make smart collection/i }));
        await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('collection-1', currentFilters));
        expect(onCountLeaving).toHaveBeenCalledWith('collection-1', currentFilters);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('asks before hand-added images leave a collection that becomes smart', async () => {
        onCountLeaving.mockResolvedValue(1234);
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection()}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /make smart collection/i }));
        const question = await screen.findByRole('dialog', { name: 'Make this a smart collection?' });
        expect(question.textContent).toContain(`takes ${(1234).toLocaleString()} images out of the collection`);
        expect(onSave).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: /make smart collection/i }));
        fireEvent.click(await screen.findByRole('button', { name: 'Make Smart' }));
        expect(onSave).toHaveBeenCalledWith('collection-1', currentFilters);
        expect(onClose).toHaveBeenCalledOnce();
    });

    it.each([
        ['normal', undefined, /make smart collection/i],
        ['smart', createFilters({ models: ['model'] }), /update with current view/i],
    ])('cannot give a %s collection rules that match the whole library', async (_type, saved, name) => {
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(saved)}
                filters={createFilters({ collectionId: 'collection-1', showGrids: true })}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        const button = screen.getByRole<HTMLButtonElement>('button', { name });
        expect(button.disabled).toBe(true);
        expect(button.textContent).toContain('Set a search or filter first');
        fireEvent.click(button);
        expect(onCountLeaving).not.toHaveBeenCalled();
        expect(onSave).not.toHaveBeenCalled();
    });

    it('changes the rules of a smart collection without a question', () => {
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(createFilters({ models: ['model'] }))}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /update with current view/i }));
        expect(onSave).toHaveBeenCalledWith('collection-1', currentFilters);
        expect(onCountLeaving).not.toHaveBeenCalled();
    });

    it('still asks when the images cannot be counted', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        onCountLeaving.mockRejectedValue(new Error('database is locked'));
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection()}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /make smart collection/i }));
        const question = await screen.findByRole('dialog', { name: 'Make this a smart collection?' });
        expect(question.textContent).toContain('may take images out of the collection');
        expect(onSave).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalled();
        logged.mockRestore();
    });

    it('drops a count that ends after another collection was opened', async () => {
        let finishCount!: (count: number) => void;
        onCountLeaving.mockReturnValue(new Promise<number>((resolve) => (finishCount = resolve)));
        const editor = (id: string) => (
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{ ...createCollection(), id }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        const { rerender } = render(editor('first'));
        fireEvent.click(screen.getByRole('button', { name: /make smart collection/i }));
        expect(screen.getByRole<HTMLButtonElement>('button', { name: /make smart collection/i }).disabled).toBe(true);

        rerender(editor('second'));
        expect(screen.getByRole<HTMLButtonElement>('button', { name: /make smart collection/i }).disabled).toBe(false);
        await act(async () => finishCount(0));
        expect(onSave).not.toHaveBeenCalled();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('renders every saved rule type and removes each from the saved draft', async () => {
        const draft = createFilters({
            searchQuery: 'castle',
            sourceKind: 'photograph',
            dateRange: 'custom',
            dateFrom: '2025-01-01',
            dateTo: '2025-02-01',
            favoritesOnly: true,
            minSteps: 2,
            maxSteps: 40,
            minCfg: 3,
            maxCfg: 9,
            models: ['model'],
            tools: [GeneratorTool.FORGE],
            loras: ['lora'],
            embeddings: ['embedding'],
            hypernetworks: ['hyper'],
            samplers: ['sampler'],
            generationTypes: ['img2img'],
        });
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(draft)}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        await waitFor(() => expect(screen.getByText('Dynamic')).toBeTruthy());

        expect(screen.getByText(/castle/)).toBeTruthy();
        expect(screen.getByText('Photos')).toBeTruthy();
        expect(screen.getByText('Date:custom')).toBeTruthy();
        expect(screen.getByText('Favorites')).toBeTruthy();
        expect(screen.getByText('Steps: 2-40')).toBeTruthy();
        expect(screen.getByText('CFG: 3-9')).toBeTruthy();
        for (const value of ['model', GeneratorTool.FORGE, 'lora', 'embedding', 'hyper', 'sampler', 'img2img']) {
            expect(screen.getByText(value)).toBeTruthy();
        }

        clickRemoveForText(/castle/);
        fireEvent.click(screen.getByRole('button', { name: 'Remove Image Kind Rule' }));
        clickRemoveForText('Date:custom');
        clickRemoveForText('Favorites');
        clickRemoveForText('Steps: 2-40');
        clickRemoveForText('CFG: 3-9');
        for (const value of ['model', GeneratorTool.FORGE, 'lora', 'embedding', 'hyper', 'sampler', 'img2img']) {
            clickRemoveForText(value);
        }

        expect(screen.getByText(/No active rules/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

        // Saved as a normal collection, as the text says: empty rules would match the whole library.
        await waitFor(() => expect(onSave).toHaveBeenCalledWith('collection-1', undefined));
    });

    it('keeps the other rules when one is removed from the draft', async () => {
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(createFilters({ searchQuery: 'castle', models: ['model'] }))}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        clickRemoveForText(/castle/);
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

        expect(onSave).toHaveBeenCalledWith('collection-1', expect.objectContaining({ searchQuery: '', models: ['model'] }));
        expect(onCountLeaving).not.toHaveBeenCalled();
    });

    it('renders both open-ended numeric range directions', async () => {
        const first = createFilters({
            minSteps: 4,
            maxCfg: 8,
            models: undefined as unknown as string[],
        });
        const { rerender } = render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(first)}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        await waitFor(() => expect(screen.getByText(/Steps: 4-/)).toBeTruthy());
        expect(screen.getByText(/CFG: 0-8/)).toBeTruthy();

        const second = createFilters({ maxSteps: 30, minCfg: 2 });
        rerender(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{ ...createCollection(second), id: 'collection-2' }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        await waitFor(() => expect(screen.getByText(/Steps: 0-30/)).toBeTruthy());
        expect(screen.getByText(/CFG: 2-/)).toBeTruthy();
    });

    it('asks before images leave a smart collection that becomes normal', async () => {
        onCountLeaving.mockResolvedValue(1);
        render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(createFilters({ models: ['model'] }))}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        await waitFor(() => expect(screen.getByText('Dynamic')).toBeTruthy());

        fireEvent.click(screen.getByRole('button', { name: /remove all rules/i }));
        const question = await screen.findByRole('dialog', { name: 'Remove all rules?' });
        expect(question.textContent).toContain('takes 1 image out of the collection');
        expect(onSave).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Remove Rules' }));

        expect(onSave).toHaveBeenCalledWith('collection-1', undefined);
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('closes from the backdrop and header while inner clicks stay contained', () => {
        const { container } = render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection()}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        const backdrop = container.firstElementChild;
        const panel = backdrop?.firstElementChild;
        if (!(backdrop instanceof HTMLElement) || !(panel instanceof HTMLElement)) {
            throw new Error('Missing modal layers');
        }

        fireEvent.click(panel);
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(backdrop);
        expect(onClose).toHaveBeenCalledOnce();

        const closeIcon = container.querySelector('.lucide-x');
        const closeButton = closeIcon?.closest('button');
        if (!(closeButton instanceof HTMLButtonElement)) throw new Error('Missing header close button');
        fireEvent.click(closeButton);
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('resets its draft when switching from a dynamic to a static collection', async () => {
        const { rerender } = render(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={createCollection(createFilters({ models: ['model'] }))}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );
        await waitFor(() => expect(screen.getByText('Dynamic')).toBeTruthy());
        const staleRemoveButton = screen.getByText('model').parentElement?.querySelector('button');
        if (!(staleRemoveButton instanceof HTMLButtonElement)) throw new Error('Missing model remove button');

        rerender(
            <CollectionEditorModal
                isOpen
                onClose={onClose}
                collection={{ ...createCollection(), id: 'static-2' }}
                filters={currentFilters}
                onSave={onSave}
                onCountLeaving={onCountLeaving}
            />
        );

        await waitFor(() => expect(screen.getByText('Static')).toBeTruthy());
        expect(screen.queryByText(/No active rules/)).toBeNull();
        fireEvent.click(staleRemoveButton);
        expect(screen.getByText('Static')).toBeTruthy();
    });
});
