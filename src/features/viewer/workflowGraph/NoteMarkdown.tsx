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
 * marks: `[x]` would vanish and `[^1]` would read as "1".
 */
function leaveAsWritten(this: { data: () => object }) {
    const data = this.data() as { micromarkExtensions?: object[] };
    (data.micromarkExtensions ??= []).push({ disable: { null: GFM_LEFT_OUT } });
}

const remarkPlugins: Options['remarkPlugins'] = [remarkGfm, leaveAsWritten];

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
            {text}
        </ReactMarkdown>
    </div>
);

export const NoteMarkdown = React.memo(NoteMarkdownView);

/** ComfyUI's markdown note; its plain Note shows its text as written. */
export const isMarkdownNote = (nodeType: string): boolean => nodeType === 'MarkdownNote';
