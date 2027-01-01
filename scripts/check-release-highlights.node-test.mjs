import assert from 'node:assert/strict';
import test from 'node:test';

import { assertReleaseHighlights } from './check-release-highlights.mjs';

const highlights = `### Highlights

* **Faster search:** word searches load faster.

The full list of changes follows.

`;

// The older release always has highlights, so a check that reads the whole file would pass.
const changelogWith = (newestNotes) => `# Changelog

## [0.8.0](https://github.com/AsuraAce/ambit/compare/v0.7.0...v0.8.0) (2026-07-11)

${newestNotes}### Features

* show useful update notes

## [0.7.0](https://github.com/AsuraAce/ambit/compare/v0.6.4...v0.7.0) (2026-07-10)

${highlights}### Features

* older change
`;

test('accepts a release that has highlights', () => {
    assert.doesNotThrow(() => assertReleaseHighlights(changelogWith(highlights), '0.8.0'));
});

test('accepts highlights in a file with Windows line endings', () => {
    assert.doesNotThrow(() => assertReleaseHighlights(changelogWith(highlights).replaceAll('\n', '\r\n'), '0.8.0'));
});

test('rejects the generated list alone, even when an older release has highlights', () => {
    assert.throws(() => assertReleaseHighlights(changelogWith(''), '0.8.0'), /0\.8\.0 has no highlights/);
});

test('rejects an empty highlights section followed by the generated list', () => {
    assert.throws(() => assertReleaseHighlights(changelogWith('### Highlights\n\n'), '0.8.0'), /0\.8\.0 has no highlights/);
});
