import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGraphModel } from '../graphModel';
import { UNNAMED_SETTING_TIP } from '../GraphNode';
import { NodePanel, readableJson } from '../NodePanel';
import { NoteMarkdown } from '../NoteMarkdown';
import { canvasLink, canvasNode, level, port } from './canvasFixtures';

const RAW = '{"id":7,"type":"KSampler","widgets_values":[42,"euler"]}';
const model = buildGraphModel(
    level(
        [
            canvasNode('1', { title: 'Load', outputs: [port(0, 'MODEL')] }),
            canvasNode('7', {
                title: 'Sampler <b>bold</b>',
                nodeType: 'KSampler',
                mode: 'bypassed',
                inputs: [port(0, 'MODEL')],
                outputs: [port(0, 'LATENT')],
                widgets: [
                    { name: 'seed', value: '42', isLongText: false },
                    { name: null, value: 'euler', isLongText: false },
                ],
                rawJson: RAW,
            }),
            canvasNode('9', { title: 'Decode', inputs: [port(0, 'LATENT')] }),
        ],
        [canvasLink('1', 0, '7', 0, 'MODEL'), canvasLink('7', 0, '9', 0)]
    )
);

const renderPanel = (id = '7', extra: Partial<React.ComponentProps<typeof NodePanel>> = {}) => {
    const props = { onClose: vi.fn(), onGo: vi.fn(), onToggleFold: vi.fn() };
    render(<NodePanel model={model} node={model.byId.get(id)!} folded={false} {...props} {...extra} />);
    return props;
};

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('NodePanel', () => {
    it('shows the node’s settings, its wires both ways and its raw JSON, all as plain text', () => {
        renderPanel();
        expect(screen.getByRole('heading', { name: 'Sampler <b>bold</b>' })).toBeTruthy();
        expect(document.querySelector('.wg-panel b')).toBeNull();
        expect(screen.getByText('#7 · KSampler')).toBeTruthy();
        expect(screen.getByText('Bypassed')).toBeTruthy();
        expect(screen.getByText('seed')).toBeTruthy();
        expect(screen.getByRole('button', { name: /^model from Load/ })).toBeTruthy();
        expect(screen.getByRole('button', { name: /^latent to Decode/ })).toBeTruthy();
        expect(screen.getByText(readableJson(RAW), { normalizer: (text) => text })).toBeTruthy();
    });

    // The owner's provisional wording: a value the file does not name shows alone, with no made-up name.
    it('shows a value the file does not name on its own, with a tooltip saying why', () => {
        renderPanel();
        const row = screen.getByText('euler').closest('.wg-kv');
        expect(row?.classList.contains('bare')).toBe(true);
        expect(row?.getAttribute('title')).toBe(UNNAMED_SETTING_TIP);
        expect(row?.querySelector('.k')).toBeNull();
        expect(screen.queryByText(/Value \d/)).toBeNull();
    });

    it('goes to the other node from a wire row', () => {
        const { onGo } = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: /^latent to Decode/ }));
        expect(onGo).toHaveBeenCalledWith('9');
    });

    it('copies the raw JSON as shown, and says so', async () => {
        vi.useFakeTimers();
        const writeText = vi.fn(() => Promise.resolve());
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        renderPanel();
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        });
        expect(writeText).toHaveBeenCalledWith(readableJson(RAW));
        expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
        act(() => vi.advanceTimersByTime(2000));
        expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    });

    it('says so when the clipboard refuses', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('no')) } });
        renderPanel();
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        });
        expect(screen.getByRole('button', { name: 'Could not copy' })).toBeTruthy();
    });

    it('says the JSON is too large when the report left it out, with nothing to copy', () => {
        renderPanel('9');
        expect(screen.getByText('Too large to show here.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
    });

    it('keeps JSON that does not parse as saved', () => {
        expect(readableJson('{oops')).toBe('{oops');
        expect(readableJson('{"a":1}')).toBe('{\n "a": 1\n}');
    });

    it('folds the node and offers Open only for a subgraph it can open', () => {
        const { onToggleFold } = renderPanel();
        // An icon beside Close. Its name stays "Fold" and aria-expanded carries the state, so a screen reader hears the
        // state once; the tooltip says what a click does.
        const fold = screen.getByRole('button', { name: 'Fold' });
        expect(fold.getAttribute('aria-expanded')).toBe('true');
        expect(fold.getAttribute('title')).toBe('Fold the node');
        expect(fold.closest('.row')?.querySelector('[aria-label="Close the node details"]')).toBeTruthy();
        fireEvent.click(fold);
        expect(onToggleFold).toHaveBeenCalledWith('7');
        expect(screen.queryByRole('button', { name: /^Open subgraph/ })).toBeNull();
    });

    it('keeps the Fold name on a folded node, and says in the tooltip that a click unfolds it', () => {
        const { onToggleFold } = renderPanel('7', { folded: true });
        const fold = screen.getByRole('button', { name: 'Fold' });
        expect(fold.getAttribute('aria-expanded')).toBe('false');
        expect(fold.getAttribute('title')).toBe('Unfold the node');
        fireEvent.click(fold);
        expect(onToggleFold).toHaveBeenCalledWith('7');
    });

    // The owner's look on smoke-423: the panel has a sage edge, and its header stays one row at any width, with the
    // node's class giving way to the buttons. jsdom lays nothing out, so this guards the rules themselves.
    it('keeps the panel’s sage edge and a header row that never wraps', () => {
        const graphCss = readFileSync('src/features/viewer/workflowGraph/workflowGraph.css', 'utf8');
        const rule = (selector: string) => new RegExp(`(?:^|\\n)${selector.replace(/[.:]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(graphCss)?.[1];
        expect(rule('.wg-panel::before')).toMatch(/background:[^;]*var\(--graph-sage\)/);
        // The row must exist and be a flex row, or "does not wrap" would pass on a missing rule.
        const row = rule('.wg-ph .row');
        expect(row).toMatch(/display:\s*flex;/);
        expect(row).not.toMatch(/flex-wrap:\s*wrap/);
        const cls = rule('.wg-ph .cls');
        for (const declaration of [
            /flex:\s*1;/,
            /min-width:\s*0;/,
            /overflow:\s*hidden;/,
            /text-overflow:\s*ellipsis;/,
            /white-space:\s*nowrap;/,
        ])
            expect(cls).toMatch(declaration);
    });

    // scrollbar-width makes the browser ignore the app's ::-webkit-scrollbar thumbs, so a rule that sets it alone falls
    // back to the browser's own light scrollbar on the graph's dark surfaces.
    it('gives every thin scrollbar in the graph the app’s dark thumb', () => {
        const graphCss = readFileSync('src/features/viewer/workflowGraph/workflowGraph.css', 'utf8');
        const thin = [...graphCss.matchAll(/([^{}]+)\{([^}]*scrollbar-width:\s*thin;[^}]*)\}/g)];
        expect(thin.some(([, selector]) => selector.trim().endsWith('.wg-pb'))).toBe(true);
        for (const [, selector, body] of thin)
            expect(body, selector.trim()).toMatch(/scrollbar-color:\s*var\(--scrollbar-thumb-dark\) transparent;/);
    });

    // The owner's look on smoke-423: Open sat on a row of its own under the title, as Fold had. The header is one
    // row: the node's class, its mark, Open, Fold and Close; nothing goes under the title.
    it('puts Open and the mark on the header row, with nothing under the title', () => {
        const withSubgraph = buildGraphModel(
            level([canvasNode('5', { title: 'Stage', kind: 'subgraph', subgraphId: 'def', mode: 'muted' })]),
            new Map([['def', { name: 'Stage', nodes: 3 }]])
        );
        const onOpen = vi.fn();
        render(
            <NodePanel
                model={withSubgraph}
                node={withSubgraph.byId.get('5')!}
                folded={false}
                onClose={vi.fn()}
                onGo={vi.fn()}
                onToggleFold={vi.fn()}
                onOpen={onOpen}
            />
        );
        const open = screen.getByRole('button', { name: 'Open subgraph Stage, 3 nodes inside' });
        expect(open.getAttribute('title')).toBe('Open subgraph, 3 nodes inside');
        const header = document.querySelector('.wg-ph')!;
        const row = header.querySelector('.row')!;
        expect(header.querySelectorAll('.row')).toHaveLength(1);
        expect(open.parentElement).toBe(row);
        expect(screen.getByText('Muted').parentElement).toBe(row);
        expect(header.lastElementChild?.tagName).toBe('H3');
        fireEvent.click(open);
        expect(onOpen).toHaveBeenCalledWith('5');
    });
});

describe('NoteMarkdown', () => {
    // A note comes from the file: markdown reads as text, but it never makes a link, an image (a fetch) or raw HTML.
    it('renders markdown as plain reading elements, with no links, images or raw HTML', () => {
        const { container } = render(
            <NoteMarkdown
                text={
                    '# Guide\n\nUse **this** [model](https://example.com/x).\n\n![pic](https://example.com/p.png)\n\n<script>alert(1)</script><b>raw</b>\n\n- one\n- two'
                }
            />
        );
        expect(container.querySelector('strong')?.textContent).toBe('this');
        expect(container.querySelectorAll('li')).toHaveLength(2);
        expect(container.querySelector('.wg-md-h')?.textContent).toBe('Guide');
        expect(container.querySelector('a, img, script, b, h1')).toBeNull();
        expect(container.textContent).toContain('model');
        expect(container.textContent).not.toContain('# Guide');
        expect(container.innerHTML).not.toContain('example.com');
    });

    // Notes list LoRA trigger words and settings as GitHub-style tables (#636).
    it('renders a table and struck text', () => {
        const { container } = render(<NoteMarkdown text={'| Word | Weight |\n| --- | ---: |\n| **glow** | 0.8 |\n\n~~old~~ new'} />);
        expect([...container.querySelectorAll('thead th')].map((cell) => cell.textContent)).toEqual(['Word', 'Weight']);
        expect([...container.querySelectorAll('tbody td')].map((cell) => cell.textContent)).toEqual(['glow', '0.8']);
        expect(container.querySelector('td strong')?.textContent).toBe('glow');
        expect(container.querySelector('del')?.textContent).toBe('old');
    });

    // A table's short rows are filled up to its header's width, so a small note can ask for a huge number of cells and
    // freeze the view. The bound counts columns times rows, over every table in the note.
    describe('a note whose tables would make too many cells', () => {
        const cells = (container: HTMLElement) => container.querySelectorAll('th, td').length;
        const table = (columns: number, rows: number, word: string) =>
            [`|${word}`.repeat(columns), '|-'.repeat(columns), ...Array.from({ length: rows - 1 }, () => word)].join('\n');

        it('shows a ragged table as text, with nothing lost', () => {
            // 2,000 characters that would make about 110,000 cells.
            const text = `**Before**\n\n${table(333, 330, 'a')}\n\nAfter`;
            const { container } = render(<NoteMarkdown text={text} />);
            expect(container.querySelector('table')).toBeNull();
            expect(cells(container)).toBe(0);
            expect(container.querySelector('strong')?.textContent).toBe('Before');
            expect(container.textContent?.replace(/\s/g, '')).toBe(text.replace(/\s|\*/g, ''));
        });

        it('counts all the tables of a note together, nested ones too', () => {
            const one = table(20, 10, 'x');
            const alone = render(<NoteMarkdown text={one} />);
            expect(cells(alone.container)).toBe(200);
            alone.unmount();
            const quoted = one.replace(/^/gm, '> ');
            const { container } = render(<NoteMarkdown text={[one, quoted, one].join('\n\n')} />);
            expect(cells(container)).toBe(0);
            expect(container.textContent?.match(/x/g)).toHaveLength(3 * (20 + 9));
        });

        // The parser counts its offsets without a leading byte order mark, so the source text was cut one short.
        it('keeps the last character of a table in a note that starts with a byte order mark', () => {
            const { container } = render(<NoteMarkdown text={`\uFEFF${table(30, 20, 'x')}\n\npost`} />);
            expect(cells(container)).toBe(0);
            expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual([table(30, 20, 'x'), 'post']);
        });

        it('still renders a long real table', () => {
            const { container } = render(<NoteMarkdown text={table(4, 60, 'word')} />);
            expect(cells(container)).toBe(240);
        });
    });

    // Chinese and Japanese put no space after an address, so an address read up to the next space takes the markdown
    // after it along and shows its marks.
    it('reads the markdown right after a bare address', () => {
        const { container } = render(<NoteMarkdown text="https://example.com/x，**重要**说明" />);
        expect(container.querySelector('strong')?.textContent).toBe('重要');
        expect(container.querySelector('p')?.textContent).toBe('https://example.com/x，重要说明');
        expect(container.querySelector('a')).toBeNull();
    });

    // A tilde between two numbers is a range; two ranges in a paragraph must not strike out what is between them.
    it('leaves single tildes as written', () => {
        const { container } = render(<NoteMarkdown text="Strength 0.6~0.8, steps 20~30. ~~old~~ new" />);
        expect(container.querySelector('p')?.textContent).toBe('Strength 0.6~0.8, steps 20~30. old new');
        expect([...container.querySelectorAll('del')].map((struck) => struck.textContent)).toEqual(['old']);
    });

    // A wide table must not run out of its note, in the node or the side panel, where the note is a grid item that
    // would grow with it. jsdom lays nothing out, so this guards the rules.
    it('keeps a wide table inside its note, scrolling there', () => {
        const graphCss = readFileSync('src/features/viewer/workflowGraph/workflowGraph.css', 'utf8');
        const rule = (selector: string) => new RegExp(`\\n${selector.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`).exec(graphCss)?.[1];
        expect(rule('.wg-md')).toMatch(/min-width:\s*0;/);
        for (const declaration of [/display:\s*block;/, /max-width:\s*100%;/, /overflow-x:\s*auto;/])
            expect(rule('.wg-md table')).toMatch(declaration);
    });

    // GitHub's markdown also makes links of bare addresses, checkboxes of task lists, and footnotes with links back.
    // None of those may be made, and their text stays as the note's author wrote it.
    it('leaves bare addresses, task lists and footnotes as written', () => {
        const { container } = render(
            <NoteMarkdown
                text={
                    'See https://example.com/a and www.example.com or me@example.com.[^1]\n\n[^1]: An aside here.\n\n- [x] done\n- [ ] open\n\n' +
                    '| Link | Picture |\n| --- | --- |\n| https://example.com/b [model](https://example.com/c) | ![pic](https://example.com/p.png) <img src="https://example.com/q.png"> |'
                }
            />
        );
        expect(container.querySelector('td')).not.toBeNull();
        expect(container.querySelector('a, img, input, sup, section')).toBeNull();
        expect(container.querySelector('[href], [src]')).toBeNull();
        expect(container.querySelector('p')?.textContent).toBe('See https://example.com/a and www.example.com or me@example.com.[^1]');
        expect(container.textContent).toContain('[^1]: An aside here.');
        expect([...container.querySelectorAll('li')].map((item) => item.textContent?.trim())).toEqual(['[x] done', '[ ] open']);
        expect(container.querySelector('td')?.textContent).toBe('https://example.com/b model');
        expect(container.innerHTML).not.toMatch(/example\.com\/[cpq]/);
    });
});
