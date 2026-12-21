import * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAppSettings } from '../../../constants/defaultSettings';
import type { InvokeSyncScope } from '../../../services/invoke/syncScope';
import { useInvokeOwnerScopeStore } from '../../../stores/invokeOwnerScopeStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import type { AppSettings } from '../../../types';
import { useLibraryModelOptions } from './useLibraryModelOptions';

const mocks = vi.hoisted(() => ({
    getFacets: vi.fn(),
    searchContext: { privacyExposureBlocked: false },
}));

vi.mock('../../../services/runtime', () => ({ isBrowserMockMode: () => false, isTauriRuntime: () => false }));
vi.mock('../../../services/db/searchRepo', () => ({ getFacets: mocks.getFacets }));
vi.mock('../../../contexts/SearchContext', () => ({ useSearch: () => mocks.searchContext }));

const setPrivacyScope = (scope: { settings: AppSettings; privacyEnabled: boolean }) => useSettingsStore.setState(scope);

const renderModelOptions = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const handedOut: string[][] = [];
    const rendered = renderHook(
        () => {
            const options = useLibraryModelOptions();
            handedOut.push(options);
            return options;
        },
        { wrapper }
    );
    return { ...rendered, handedOut };
};

describe('useLibraryModelOptions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setPrivacyScope({ settings: createDefaultAppSettings(), privacyEnabled: false });
        mocks.searchContext = { privacyExposureBlocked: false };
        mocks.getFacets.mockResolvedValue({
            checkpoints: [
                { name: '  Zebra Model  ', count: 1 },
                { name: 'alpha model', count: 2 },
                { name: 'ALPHA MODEL', count: 3 },
                { name: 'Unknown', count: 4 },
            ],
        });
    });

    it('loads global checkpoint choices and normalizes them for the shared editor', async () => {
        const { result } = renderModelOptions();

        await waitFor(() => expect(result.current).toEqual(['alpha model', 'Zebra Model']));
        expect(mocks.getFacets).toHaveBeenCalledWith(expect.any(String), [], ['checkpoints'], { assetScope: 'all' });
    });
});

// The model editor's suggestions come from the whole library. A name may only be suggested when an image the
// current privacy rules show uses it: in hide mode a hidden image's checkpoint name is part of what is hidden (#649).
describe('useLibraryModelOptions privacy scope (#649)', () => {
    interface FakeImage {
        model: string;
        prompt: string;
        manuallyHidden: boolean;
    }

    // A tiny library: the fake read applies `privacy_hidden = 0` the way the images table does, with the
    // privacy mask index already rebuilt for the settings of the moment.
    const LIBRARY: FakeImage[] = [
        { model: 'Shared Model', prompt: 'a meadow', manuallyHidden: false },
        { model: 'Secret Model', prompt: 'a portrait', manuallyHidden: true },
        { model: 'Castle Model', prompt: 'a castle at dusk', manuallyHidden: false },
    ];
    const ALL_NAMES = ['Castle Model', 'Secret Model', 'Shared Model'];

    const isPrivacyHidden = (image: FakeImage): boolean => {
        const { settings } = useSettingsStore.getState();
        const keywords = settings.promptMaskingEnabled === false ? [] : settings.maskedKeywords;
        return image.manuallyHidden || keywords.some((keyword) => image.prompt.includes(keyword.toLowerCase()));
    };

    const readLibrary = (whereClause: string) => {
        const appliesPrivacy = whereClause.includes('privacy_hidden = 0');
        return {
            checkpoints: LIBRARY.filter((image) => !appliesPrivacy || !isPrivacyHidden(image)).map((image) => ({
                name: image.model,
                count: 1,
            })),
        };
    };

    const privacyScope = (privacyEnabled: boolean, maskingMode: AppSettings['maskingMode'], maskedKeywords: string[] = []) => ({
        settings: createDefaultAppSettings({ maskingMode, maskedKeywords, promptMaskingEnabled: true }),
        privacyEnabled,
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.searchContext = { privacyExposureBlocked: false };
        mocks.getFacets.mockImplementation(async (whereClause: string) => readLibrary(whereClause));
    });

    it('never offers a checkpoint used only by privacy-hidden images in hide mode', async () => {
        setPrivacyScope(privacyScope(true, 'hide'));
        const { result, handedOut } = renderModelOptions();

        await waitFor(() => expect(result.current).toEqual(['Castle Model', 'Shared Model']));
        expect(handedOut.filter((options) => options.includes('Secret Model'))).toEqual([]);
    });

    it.each([
        {
            change: 'blur changes to hide',
            before: privacyScope(true, 'blur'),
            after: privacyScope(true, 'hide'),
            newlyHidden: ['Secret Model'],
            visibleAfter: ['Castle Model', 'Shared Model'],
        },
        {
            change: 'a masked keyword is added',
            before: privacyScope(true, 'hide'),
            after: privacyScope(true, 'hide', ['castle']),
            newlyHidden: ['Castle Model'],
            visibleAfter: ['Shared Model'],
        },
        {
            change: 'privacy is turned on',
            before: privacyScope(false, 'hide'),
            after: privacyScope(true, 'hide'),
            newlyHidden: ['Secret Model'],
            visibleAfter: ['Castle Model', 'Shared Model'],
        },
    ])('never hands out a previous-scope name when $change', async ({ before, after, newlyHidden, visibleAfter }) => {
        setPrivacyScope(before);
        const { result, rerender, handedOut } = renderModelOptions();
        await waitFor(() => expect(result.current).toEqual(expect.arrayContaining(newlyHidden)));

        // The new scope's read stays pending, so every value handed out while it loads is observed.
        let releaseRead: () => void = () => undefined;
        mocks.getFacets.mockImplementation(
            (whereClause: string) =>
                new Promise((resolve) => {
                    releaseRead = () => resolve(readLibrary(whereClause));
                })
        );
        const firstAfterChange = handedOut.length;
        const leakedSinceChange = () =>
            handedOut.slice(firstAfterChange).flatMap((options) => options.filter((name) => newlyHidden.includes(name)));
        await act(async () => setPrivacyScope(after));
        // The app re-renders on a settings change; render here too so every value handed out is recorded.
        rerender();
        await act(async () => undefined);

        // While the new scope loads.
        expect(leakedSinceChange()).toEqual([]);

        await act(async () => releaseRead());
        await waitFor(() => expect(result.current).toEqual(visibleAfter));
        expect(leakedSinceChange()).toEqual([]);
    });

    it('offers nothing once the privacy scope is withheld, even with names already loaded', async () => {
        setPrivacyScope(privacyScope(true, 'hide'));
        const { result, rerender } = renderModelOptions();
        await waitFor(() => expect(result.current).toEqual(['Castle Model', 'Shared Model']));

        // The loaded names were read under rules that may no longer hold: the mask index is being rebuilt.
        mocks.searchContext = { privacyExposureBlocked: true };
        rerender();

        expect(result.current).toEqual([]);
    });

    it('offers nothing and reads nothing while the privacy scope is withheld', async () => {
        setPrivacyScope(privacyScope(true, 'hide', ['castle']));
        mocks.searchContext = { privacyExposureBlocked: true };
        const { result, rerender, handedOut } = renderModelOptions();

        // Until the mask index is ready for this scope, a read could see stale privacy flags.
        await act(async () => undefined);
        expect(mocks.getFacets).not.toHaveBeenCalled();
        expect(handedOut.every((options) => options.length === 0)).toBe(true);

        mocks.searchContext = { privacyExposureBlocked: false };
        rerender();
        await waitFor(() => expect(result.current).toEqual(['Shared Model']));
    });

    // Blur mode shows every image (blurred) and the filter panel lists every name, so the editor does too.
    it.each([
        { mode: 'blur mode', scope: privacyScope(true, 'blur', ['castle']) },
        { mode: 'privacy off', scope: privacyScope(false, 'hide', ['castle']) },
    ])('offers every checkpoint name in $mode', async ({ scope }) => {
        setPrivacyScope(scope);
        const { result } = renderModelOptions();

        await waitFor(() => expect(result.current).toEqual(ALL_NAMES));
    });
});

// With an InvokeAI library the gallery shows one owner's images. Another owner's checkpoint names are not
// visible to this owner, so they are never suggested; during a switch the screen still shows the previous owner.
describe('useLibraryModelOptions owner scope (#649)', () => {
    const INVOKE_ROOT = 'C:/synthetic/invokeai';
    const ownerScope = (ownerId: string): InvokeSyncScope => ({
        mode: 'owner',
        ownerId,
        dbPath: `${INVOKE_ROOT}/databases/invokeai.db`,
        imagesRoot: `${INVOKE_ROOT}/outputs/images`,
    });
    const admitOwner = (ownerId: string) =>
        useInvokeOwnerScopeStore.getState().setOwnerScopeState({ status: 'ready', rootPath: INVOKE_ROOT, scope: ownerScope(ownerId) });

    // The backend scope follows the admitted owner, so a read sees only that owner's images.
    let backendOwner = 'alice';
    const NAMES_BY_OWNER: Record<string, string[]> = { alice: ['Alice Model', 'Shared Model'], bob: ['Bob Model', 'Shared Model'] };
    const readOwnerLibrary = () => ({ checkpoints: NAMES_BY_OWNER[backendOwner].map((name) => ({ name, count: 1 })) });

    // Every read after this call stays pending until the returned function is called.
    const holdReads = () => {
        const pending: (() => void)[] = [];
        mocks.getFacets.mockImplementation(
            () =>
                new Promise((resolve) => {
                    const owner = backendOwner;
                    pending.push(() => resolve({ checkpoints: NAMES_BY_OWNER[owner].map((name) => ({ name, count: 1 })) }));
                })
        );
        return () => pending.forEach((release) => release());
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.searchContext = { privacyExposureBlocked: false };
        setPrivacyScope({ settings: createDefaultAppSettings({ invokeAiPath: INVOKE_ROOT }), privacyEnabled: false });
        useInvokeOwnerScopeStore.getState().resetOwnerScopeState();
        backendOwner = 'alice';
        admitOwner('alice');
        mocks.getFacets.mockImplementation(async () => readOwnerLibrary());
    });

    it("never hands out the previous owner's names after the owner changes", async () => {
        const { result, rerender, handedOut } = renderModelOptions();
        await waitFor(() => expect(result.current).toEqual(['Alice Model', 'Shared Model']));

        const releaseReads = holdReads();
        const firstAfterChange = handedOut.length;
        backendOwner = 'bob';
        await act(async () => admitOwner('bob'));
        rerender();
        await act(async () => undefined);
        expect(handedOut.slice(firstAfterChange).flat()).not.toContain('Alice Model');

        await act(async () => releaseReads());
        await waitFor(() => expect(result.current).toEqual(['Bob Model', 'Shared Model']));
        expect(handedOut.slice(firstAfterChange).flat()).not.toContain('Alice Model');
    });

    it("keeps the shown owner's names through a switch and never offers the target owner's early", async () => {
        const { result, rerender, handedOut } = renderModelOptions();
        await waitFor(() => expect(result.current).toEqual(['Alice Model', 'Shared Model']));

        // A user switch: the gallery keeps showing alice while bob is prepared and admitted behind it.
        const operationId = Symbol('owner-switch');
        const firstInSwitch = handedOut.length;
        backendOwner = 'bob';
        await act(async () => {
            useInvokeOwnerScopeStore
                .getState()
                .retainOwnerScope({ operationId, rootPath: INVOKE_ROOT, scope: ownerScope('alice'), label: 'alice', targetLabel: 'bob' });
            admitOwner('bob');
        });
        rerender();
        await waitFor(() => expect(mocks.getFacets).toHaveBeenCalledTimes(2));
        await act(async () => undefined);

        const handedOutInSwitch = handedOut.slice(firstInSwitch);
        expect(handedOutInSwitch.flat()).not.toContain('Bob Model');
        expect(handedOutInSwitch.every((options) => options.includes('Alice Model'))).toBe(true);

        // The swap: the gallery now shows bob.
        await act(async () => useInvokeOwnerScopeStore.getState().releaseRetainedOwnerScope(operationId));
        await waitFor(() => expect(result.current).toEqual(['Bob Model', 'Shared Model']));
    });
});
