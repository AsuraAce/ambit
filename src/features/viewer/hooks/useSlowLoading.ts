import { useDelayedBusyPresentation } from '../../../hooks/useDelayedBusyPresentation';

/** A load that ends sooner than this shows no loading state, so stepping through images does not flicker (#525). */
const LOADING_REVEAL_DELAY_MS = 150;

/** Whether a load in the viewer's sidebar has taken long enough to show its loading state. */
export const useSlowLoading = (isLoading: boolean): boolean => {
    const isRevealed = useDelayedBusyPresentation(isLoading, { revealDelayMs: LOADING_REVEAL_DELAY_MS, minimumVisibleMs: 0 });
    return isLoading && isRevealed;
};
