import { QueryClient } from '@tanstack/react-query';

/**
 * Ambit's queries read the local database, not the network. React Query's default
 * `networkMode` would hold them back while the computer is offline (#727).
 */
export const createAppQueryClient = () =>
    new QueryClient({
        defaultOptions: {
            queries: {
                networkMode: 'always',
                staleTime: 1000 * 60 * 5,
                gcTime: 1000 * 60 * 60,
                refetchOnWindowFocus: false,
                retry: 1,
            },
            mutations: {
                networkMode: 'always',
            },
        },
    });
