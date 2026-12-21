import { useState } from 'react';

/**
 * Returns the last value seen while `hold` was false, for as long as `hold` is true. During a user owner
 * switch (#527) the gallery keeps the previous owner's counts and facets while the queries already
 * follow the target owner. `value` must keep its identity between renders while it does not change.
 */
export const useHeldWhile = <T>(hold: boolean, value: T): T => {
    const [held, setHeld] = useState(value);
    if (!hold && !Object.is(held, value)) setHeld(value);
    return hold ? held : value;
};
