import * as React from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * A MarkdownNote's text, read as markdown with GitHub's tables and strikethrough. The text comes from the file, so
 * only plain reading elements are made: no raw HTML (skipHtml, and no rehype-raw), no images (a note must never fetch
 * anything) and no links (their text stays, as plain text). react-markdown builds React elements, never an HTML string.
 */
export const NOTE_MARKDOWN_ELEMENTS = [
    'p',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'ul',
    'ol',
    'li',
    'em',
    'strong',
    'code',
    'pre',
    'blockquote',
    'hr',
    'br',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'del',
];

/** The parser's names for the parts of GitHub's markdown a note leaves out, in the micromark-extension-gfm packages. */
const GFM_LEFT_OUT = [
    'wwwAutolink',
    'protocolAutolink',
    'emailAutolink',
    'tasklistCheck',
    'gfmFootnoteDefinition',
    'gfmFootnoteCall',
    'gfmPotentialFootnoteCall',
];

/**
 * Turns those parts off in the parser. The allow-list alone keeps their elements out, but it would also lose their
 * marks: `[x]` would vanish and `[^1]` would read as "1". Bare addresses need both. The parser would read an address
 * up to the next space, and with it any markdown that follows without one, as in Chinese and Japanese. remark-gfm also
 * makes links of addresses in a step after the parser; the allow-list removes those and keeps their text.
 */
function leaveAsWritten(this: { data: () => object }) {
    const data = this.data() as { micromarkExtensions?: object[] };
    (data.micromarkExtensions ??= []).push({ disable: { null: GFM_LEFT_OUT } });
}

/** The most table cells a note renders, over all its tables. */
const MAX_TABLE_CELLS = 500;

/** The parts of a markdown tree node the bound reads. */
interface MarkdownNode {
    type: string;
    children?: MarkdownNode[];
    value?: string;
    align?: unknown[];
    position?: { start: { offset?: number }; end: { offset?: number } };
}

/**
 * Turns a note's tables back into their source text when together they would make too many cells. The conversion to
 * elements fills every short row up to the header's width, so 2,000 characters can ask for 110,000 cells and freeze
 * the view. This runs before that, so it counts columns times rows, not the cells written.
 */
const boundTables = () => (tree: MarkdownNode, file: { value: unknown }) => {
    const tables: MarkdownNode[] = [];
    const collect = (node: MarkdownNode) => {
        if (node.type === 'table') tables.push(node);
        else node.children?.forEach(collect);
    };
    collect(tree);
    const cells = tables.reduce((sum, { align, children }) => sum + (align?.length ?? 0) * (children?.length ?? 0), 0);
    if (cells <= MAX_TABLE_CELLS) return;
    const source = String(file.value);
    for (const table of tables) {
        table.type = 'paragraph';
        table.children = [{ type: 'text', value: source.slice(table.position?.start.offset, table.position?.end.offset) }];
    }
};

// A single tilde is text: notes write ranges as 0.6~0.8.
const remarkPlugins: Options['remarkPlugins'] = [[remarkGfm, { singleTilde: false }], leaveAsWritten, boundTables];

const components: Components = {
    // Headings stay small inside a node; the level shows in the weight only.
    h1: ({ children }) => <p className="wg-md-h">{children}</p>,
    h2: ({ children }) => <p className="wg-md-h">{children}</p>,
    h3: ({ children }) => <p className="wg-md-h">{children}</p>,
    h4: ({ children }) => <p className="wg-md-h">{children}</p>,
    h5: ({ children }) => <p className="wg-md-h">{children}</p>,
    h6: ({ children }) => <p className="wg-md-h">{children}</p>,
};

const NoteMarkdownView: React.FC<{ text: string }> = ({ text }) => (
    <div className="wg-md">
        <ReactMarkdown
            remarkPlugins={remarkPlugins}
            allowedElements={NOTE_MARKDOWN_ELEMENTS}
            unwrapDisallowed
            skipHtml
            components={components}
        >
            {/* The parser counts its offsets without a leading byte order mark, and boundTables slices the text by them. */}
            {text.replace(/^\uFEFF/, '')}
        </ReactMarkdown>
    </div>
);

export const NoteMarkdown = React.memo(NoteMarkdownView);

/** ComfyUI's markdown note; its plain Note shows its text as written. */
export const isMarkdownNote = (nodeType: string): boolean => nodeType === 'MarkdownNote';
