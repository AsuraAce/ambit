import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { extractReleaseNotes } from './extract-release-notes.mjs';

export const assertReleaseHighlights = (changelog, version) => {
    const [, highlights = ''] = extractReleaseNotes(changelog, version).split(/^### Highlights\s*$/m);
    const section = highlights.split(/^### /m)[0];

    if (!/^\* \S/m.test(section)) {
        throw new Error(
            `Release ${version} has no highlights. Add a "### Highlights" section with at least one "* " line to its part of CHANGELOG.md. See "Release Flow" in docs/WORKFLOW_SETUP.md.`
        );
    }
};

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
    try {
        const readRootFile = (name) => fs.readFileSync(path.join(process.cwd(), name), 'utf8');
        const { version } = JSON.parse(readRootFile('package.json'));

        assertReleaseHighlights(readRootFile('CHANGELOG.md'), version);
        console.log(`Release ${version} has highlights.`);
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    }
}
