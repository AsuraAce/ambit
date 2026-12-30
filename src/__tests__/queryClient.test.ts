import { onlineManager, QueryObserver, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '../queryClient';

// Everything the app queries is on the user's own computer, so it must work without a network.
describe('app query client while the computer is offline', () => {
    let client: QueryClient;

    beforeEach(() => {
        onlineManager.setOnline(false);
        client = createAppQueryClient();
        client.mount();
    });

    afterEach(() => {
        client.unmount();
        client.clear();
        onlineManager.setOnline(true);
    });

    const observe = (queryFn: () => Promise<string>) => {
        const observer = new QueryObserver(client, { queryKey: ['library'], queryFn, retryDelay: 0 });
        const unsubscribe = observer.subscribe(() => undefined);
        return { observer, unsubscribe };
    };

    it('reads a view that was not loaded before', async () => {
        const { observer, unsubscribe } = observe(async () => 'images');

        await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('images'));
        unsubscribe();
    });

    it('tries a failed read again', async () => {
        const read = vi.fn().mockRejectedValueOnce(new Error('database is locked')).mockResolvedValue('images');
        const { observer, unsubscribe } = observe(read);

        await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('images'));
        expect(read).toHaveBeenCalledTimes(2);
        unsubscribe();
    });

    it('does not read the library again only because the network came back', async () => {
        const read = vi.fn().mockResolvedValue('images');
        const { observer, unsubscribe } = observe(read);
        await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('images'));
        await client.invalidateQueries({ queryKey: ['library'], refetchType: 'none' });

        onlineManager.setOnline(true);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(read).toHaveBeenCalledTimes(1);
        unsubscribe();
    });

    it('runs a change', async () => {
        const save = vi.fn().mockResolvedValue('saved');
        void client.getMutationCache().build(client, { mutationFn: save }).execute(undefined);

        await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    });
});
