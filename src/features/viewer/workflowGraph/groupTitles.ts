import type { Rect } from './geometry';

/** A title pill's width beyond its text: padding, gaps, the fold button and borders (see .wg-gtitle). */
export const TITLE_CHROME = 8 + 4 + 6 + 6 + 20 + 2;
/** A title pill's distance from its group's edges. */
export const TITLE_INSET = 6;

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const contains = (outer: Rect, inner: Rect) =>
    outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;

/** Groups that neither hold nor sit inside `group`: the ones its pill must keep off. */
const strangers = (group: Rect, groups: readonly Rect[]) =>
    groups.filter((other) => other !== group && !contains(other, group) && !contains(group, other));

/**
 * Where a group's title goes: a pill just above the group's top edge, at its left inset (the owner's pick,
 * 2026-11-28), so it never covers one of the group's nodes. It sits in the same place at every zoom and in both
 * views. Where another group's box takes that space (a group stacked right under another), the pill is nudged into
 * its own group's top-left corner instead, over the nodes, rather than over the other group.
 *
 * @param group the group's box
 * @param w the title's full width, h its height (both in world units)
 * @param inset the pill's distance from the group's left edge; half of it is the gap above the top edge
 * @param groups every group's box drawn with it, for the nudge
 */
export const placeGroupTitle = (group: Rect, w: number, h: number, inset: number, groups: readonly Rect[] = []): Rect => {
    const above = { x: group.x + inset, y: group.y - inset / 2 - h, w: Math.min(w, Math.max(0, group.w - inset * 2)), h };
    return strangers(group, groups).some((other) => overlaps(above, other)) ? { ...above, y: group.y + inset } : above;
};

/**
 * Whether a group's pill stays off every other group's box and, when nudged inside, within its group. Groups nested
 * in it or around it don't count: pills over each other there are left to dropOverlaps. Zoomed far out a pill grows
 * to hundreds of world units, and one that runs over another group reads as that group's title.
 */
export const pillClear = (pill: Rect, group: Rect, groups: readonly Rect[]): boolean =>
    pill.y + pill.h <= group.y + group.h && strangers(group, groups).every((other) => !overlaps(pill, other));

/** The title gets a group label's room first: the node count shows only beside a whole title. */
export const countFits = (titleWidth: number, countWidth: number, room: number): boolean => titleWidth + countWidth <= room;

/** Measures text at a font size in screen pixels. */
export type Measure = (text: string, px: number) => number;

/** Cuts text to fit a width, ending it with an ellipsis; '' when not even one character fits. */
export const fitText = (measure: Measure, text: string, px: number, width: number): string => {
    if (measure(text, px) <= width) return text;
    let low = 0;
    let high = text.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (measure(`${text.slice(0, mid)}…`, px) <= width) low = mid;
        else high = mid - 1;
    }
    return low > 0 ? `${text.slice(0, low)}…` : '';
};

/**
 * Overview titles on screen: never above the cap, shrunk as far as the floor to fit, then shortened. The owner's look
 * at Fit on Lily (2026-11-26): 13 to 18 px was bigger than the overview needs.
 */
export const OVERVIEW_TITLE_MIN_PX = 11;
export const GROUP_TITLE_CAP_PX = 14;
/** A title cut shorter than this many characters tells nothing, so it is left out instead. */
const MIN_KEPT_CHARS = 4;
/** Whether `fitted`, cut from `full`, still keeps enough of it to say something. */
export const keepsEnough = (fitted: string, full: string): boolean =>
    fitted === full || fitted.length - 1 >= Math.min(MIN_KEPT_CHARS, full.length);

/**
 * The overview's title for a group whose box is `width` pixels wide on screen: the size and text that fit, or null
 * when the title is left out.
 */
export const fitOverviewTitle = (measure: Measure, title: string, px: number, width: number): { text: string; px: number } | null => {
    if (width <= 0) return null;
    const size = Math.min(px, GROUP_TITLE_CAP_PX);
    const full = measure(title, size);
    if (full <= width) return { text: title, px: size };
    const fitting = (size * width) / full;
    if (fitting >= OVERVIEW_TITLE_MIN_PX) return { text: title, px: fitting };
    const shrunk = OVERVIEW_TITLE_MIN_PX;
    const text = fitText(measure, title, shrunk, width);
    return keepsEnough(text, title) ? { text, px: shrunk } : null;
};

/**
 * Drops each label that overlaps one already kept. Labels go in order of their group's area, biggest first, so a
 * big group's title wins over a small one's.
 */
export const dropOverlaps = <T extends { rect: Rect; area: number }>(labels: readonly T[]): T[] => {
    const kept: T[] = [];
    for (const label of [...labels].sort((a, b) => b.area - a.area)) {
        if (!kept.some((other) => overlaps(label.rect, other.rect))) kept.push(label);
    }
    return kept;
};
