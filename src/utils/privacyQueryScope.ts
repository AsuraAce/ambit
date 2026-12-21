import { previousQueryMatchesInvokeScope } from './invokeOwnerQueryScope';

/**
 * Whether a previous query was read under the current privacy scope, so its result may stay on screen
 * while the current one loads. A result from another scope can describe images the current rules hide.
 *
 * Both keys hold privacy enabled, the masking mode and the masked keywords at `privacyAt`, `privacyAt + 1`
 * and `privacyAt + 2`, and the InvokeAI owner scope last.
 */
export const hasMatchingPrivacyScope = (
    previousKey: readonly unknown[] | undefined,
    currentKey: readonly unknown[],
    privacyAt: number
): boolean => {
    if (!previousKey || previousKey.length !== currentKey.length) return false;

    const previousKeywords = previousKey[privacyAt + 2];
    const currentKeywords = currentKey[privacyAt + 2];
    if (!Array.isArray(previousKeywords) || !Array.isArray(currentKeywords)) return false;

    const ownerScopeKey = currentKey.at(-1);
    return (
        previousKey[privacyAt] === currentKey[privacyAt] &&
        previousKey[privacyAt + 1] === currentKey[privacyAt + 1] &&
        previousKeywords.length === currentKeywords.length &&
        previousKeywords.every((keyword, index) => keyword === currentKeywords[index]) &&
        typeof ownerScopeKey === 'string' &&
        previousQueryMatchesInvokeScope(previousKey, ownerScopeKey)
    );
};
