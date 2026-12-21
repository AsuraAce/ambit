import * as React from 'react';
import { ArrowLeft, ArrowRight, Check, Copy, Moon, Star, Sun } from 'lucide-react';
import type { AIImage } from '../../types';
import { GeneratorTool } from '../../types';
import { ViewerSidebarShell } from '../../features/viewer/components/ViewerSidebarShell';
import { WorkflowInspector } from '../../features/viewer/components/WorkflowInspector';
import WorkflowGraphView from '../../features/viewer/workflowGraph/WorkflowGraphView';
import { LAB_FILES, type LabFile } from './sample';
import { NodeList, useTab, type HeaderProps } from './parts';
import { OneLineHeader, PictureHeader, SwitchHeader } from './options';
import './lab.css';

type OptionId = 'today' | 'A' | 'B' | 'C';
const OPTIONS: { id: OptionId; name: string; words: string; Header?: React.FC<HeaderProps> }[] = [
    // Owner, 2026-12-21: B is built, as a trial. A and C are kept here because the owner may go back to one of them.
    { id: 'today', name: 'In the app', words: 'The real Workflow tab. It has B, Small picture, picked on 21 December 2026.' },
    {
        id: 'A',
        name: 'Two views',
        words: 'List and Graph are equals on one switch. Pin one, and the tab always opens with it.',
        Header: SwitchHeader,
    },
    {
        id: 'B',
        name: 'Small picture',
        words: 'You always see the workflow small. Click it for the full graph. Nothing to remember.',
        Header: PictureHeader,
    },
    {
        id: 'C',
        name: 'One line',
        words: 'Search and a clear Graph button. The arrow beside it holds "Go straight to the graph", copy and download.',
        Header: OneLineHeader,
    },
];

// Lab picture content, not UI colour: a drawn stand-in for the saved image (design-system "Exceptions").
const PICTURE = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="832" height="1216" viewBox="0 0 832 1216"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="#33434d"/><stop offset=".55" stop-color="#a88f78"/><stop offset="1" stop-color="#d8c3a0"/></linearGradient><linearGradient id="h" x2="0" y2="1"><stop stop-color="#5d7350"/><stop offset="1" stop-color="#26301f"/></linearGradient></defs><rect width="832" height="1216" fill="url(#s)"/><circle cx="610" cy="430" r="70" fill="#f0dfb8" opacity=".8"/><path d="M0 760Q240 640 470 730T832 690V1216H0Z" fill="#6d7b6a" opacity=".6"/><path d="M0 930Q260 760 520 850T832 860V1216H0Z" fill="url(#h)"/><path d="M356 850L380 470H456L480 850Z" fill="#efe6d6"/><path d="M368 660H468L472 730H364Z" fill="#a4553f"/><path d="M376 530H460L462 590H372Z" fill="#a4553f"/><rect x="372" y="420" width="92" height="52" rx="4" fill="#2c3338"/><rect x="388" y="428" width="60" height="38" fill="#ffe9a8"/><path d="M364 420L418 366L472 420Z" fill="#7d3f2f"/><path d="M448 428L832 330V500L448 466Z" fill="#ffe9a8" opacity=".22"/></svg>`
)}`;

const imageOf = (file: LabFile): AIImage => ({
    id: file.key,
    url: PICTURE,
    thumbnailUrl: PICTURE,
    filename: file.fileName,
    timestamp: 0,
    width: 832,
    height: 1216,
    isFavorite: false,
    metadata: {
        tool: file.tool === 'ComfyUI' ? GeneratorTool.COMFYUI : GeneratorTool.INVOKEAI,
        workflowJson:
            file.tool === 'ComfyUI'
                ? file.promptJson
                : JSON.stringify({
                      nodes: file.nodes.map((node) => ({ id: node.id, type: node.type, title: node.title, inputs: node.inputs })),
                  }),
    } as AIImage['metadata'],
    // The lab answers for the backend, so a saved workflow only has to be there, not to be complete.
    originalChunks:
        file.tool === 'ComfyUI'
            ? { prompt: file.promptJson, ...(file.report?.source === 'workflow' ? { workflow: '{"nodes":[]}' } : {}) }
            : undefined,
});

// The real tab asks Ambit's backend for the graph; here the lab answers for it.
const answering = { file: LAB_FILES[0] };
const setAnswering = (file: LabFile) => {
    answering.file = file;
};
const answer = () => {
    const reply = (command: string): Promise<unknown> => {
        const file = answering.file;
        if (command === 'inspect_workflow_canvas' && file.report) return Promise.resolve(file.report);
        if (command === 'inspect_comfyui_workflow_graph')
            return Promise.resolve({
                source: 'api_prompt',
                nodeCount: file.nodes.length,
                nodes: file.nodes.map((node) => ({ ...node, nodeType: node.type, subgraphPath: [] })),
                edges: file.edges,
                selectedOutputNodeIds: file.outputIds,
                rootSamplerNodeIds: file.samplerIds,
                selectedBranchNodeIds: [...file.branchIds],
                outputAmbiguous: false,
            });
        return Promise.reject(new Error('Not part of the lab'));
    };
    Object.assign(window, { __TAURI_INTERNALS__: { invoke: reply, transformCallback: () => 0 } });
};
answer();

const TABS = [
    { id: 'details', label: 'Details' },
    { id: 'workflow', label: 'Workflow' },
] as const;

const Sidebar: React.FC<{ option: OptionId; file: LabFile }> = ({ option, file }) => {
    const [active, setActive] = React.useState<'details' | 'workflow'>('workflow');
    const [startsInGraph, setStartsInGraph] = React.useState(false);
    const [graphOpen, setGraphOpen] = React.useState(false);
    const tab = useTab(file);
    const Header = OPTIONS.find((entry) => entry.id === option)?.Header;
    const image = React.useMemo(() => imageOf(file), [file]);
    return (
        <>
            <ViewerSidebarShell
                tabs={TABS}
                activeTab={active}
                ariaLabel="Image details"
                onTabChange={(next) => {
                    setActive(next);
                    // Only on entering the tab: stepping to the next image with the tab open never covers the picture.
                    if (next === 'workflow' && active !== 'workflow' && Header && option !== 'B' && startsInGraph && file.report)
                        setGraphOpen(true);
                }}
            >
                {active === 'details' ? (
                    <div className="space-y-3 p-6 text-xs text-gray-500 dark:text-zinc-400">
                        <p className="font-bold text-gray-800 dark:text-zinc-100">{file.fileName}</p>
                        <p>832 × 1216 · {file.tool}</p>
                        <p>Stand-in for the Details tab. Go back to Workflow to see what it opens with.</p>
                    </div>
                ) : Header ? (
                    <>
                        <Header
                            file={file}
                            tab={tab}
                            startsInGraph={startsInGraph}
                            onStartsInGraph={setStartsInGraph}
                            onOpenGraph={() => setGraphOpen(true)}
                            graphOpen={graphOpen}
                        />
                        <NodeList file={file} tab={tab} />
                    </>
                ) : (
                    <WorkflowInspector key={file.key} image={image} />
                )}
            </ViewerSidebarShell>
            {graphOpen && file.report && (
                <div className="fixed inset-0 z-[300]">
                    <WorkflowGraphView
                        report={file.report}
                        fileName={file.fileName}
                        image={{ src: PICTURE, width: 832, height: 1216 }}
                        onClose={() => setGraphOpen(false)}
                    />
                </div>
            )}
        </>
    );
};

const chip = (on: boolean) =>
    `h-8 shrink-0 whitespace-nowrap rounded-md px-3 text-xs font-semibold transition-colors ${on ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:bg-white/10 hover:text-zinc-100'}`;

export const Lab: React.FC = () => {
    const [option, setOption] = React.useState<OptionId | 'all'>('today');
    const [index, setIndex] = React.useState(0);
    const [dark, setDark] = React.useState(true);
    const [picks, setPicks] = React.useState<OptionId[]>([]);
    const [note, setNote] = React.useState('');
    const [copied, setCopied] = React.useState(false);
    const file = LAB_FILES[index];
    const goTo = (next: number) => {
        setAnswering(LAB_FILES[next]);
        setIndex(next);
    };
    React.useEffect(() => {
        document.documentElement.classList.toggle('dark', dark);
    }, [dark]);

    const picksLine = `#640 header picks: ${picks.join(', ') || 'none'}${note.trim() ? ` · Comment: "${note.trim()}"` : ''}`;
    const shown = OPTIONS.find((entry) => entry.id === option);
    const star = (id: OptionId) => (
        <button
            type="button"
            aria-label={`Pick ${id}`}
            aria-pressed={picks.includes(id)}
            onClick={() => setPicks((old) => (old.includes(id) ? old.filter((pick) => pick !== id) : [...old, id]))}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
        >
            <Star aria-hidden="true" className={`h-4 w-4 ${picks.includes(id) ? 'fill-current text-sage-300' : ''}`} />
        </button>
    );

    return (
        <div className="flex h-screen flex-col overflow-hidden bg-black font-sans">
            <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-white/10 bg-zinc-950 px-4 py-2 text-zinc-200">
                <div className="flex gap-1">
                    {OPTIONS.map((entry) => (
                        <button key={entry.id} type="button" className={chip(option === entry.id)} onClick={() => setOption(entry.id)}>
                            {entry.id === 'today' ? entry.name : `${entry.id} · ${entry.name}`}
                        </button>
                    ))}
                    <button type="button" className={chip(option === 'all')} onClick={() => setOption('all')}>
                        Side by side
                    </button>
                </div>
                <div className="flex gap-1 border-l border-white/10 pl-4">
                    {LAB_FILES.map((entry, i) => (
                        <button key={entry.key} type="button" className={chip(i === index)} onClick={() => goTo(i)}>
                            {entry.label}
                        </button>
                    ))}
                </div>
                <button type="button" aria-label="Light or dark" className={chip(false)} onClick={() => setDark(!dark)}>
                    {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                </button>
                <div className="ml-auto flex min-w-0 items-center gap-2">
                    <input
                        value={note}
                        onChange={(event) => setNote(event.target.value)}
                        placeholder="Note (optional)"
                        aria-label="Note"
                        className="h-8 w-44 rounded-md border border-white/10 bg-transparent px-2.5 text-xs outline-none focus:border-sage-500"
                    />
                    <button
                        type="button"
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-sage-600 px-3 text-xs font-bold text-white hover:bg-sage-500"
                        onClick={() => {
                            void navigator.clipboard.writeText(picksLine).then(() => setCopied(true));
                            window.setTimeout(() => setCopied(false), 1600);
                        }}
                    >
                        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied ? 'Copied' : 'Copy my picks'}
                    </button>
                </div>
            </div>
            {option === 'all' ? (
                <div className="custom-scrollbar flex min-h-0 flex-1 gap-6 overflow-x-auto p-5">
                    {OPTIONS.map((entry) => (
                        <div key={entry.id} className="flex w-[420px] shrink-0 flex-col">
                            <div className="mb-3 flex h-14 items-start justify-between gap-2 text-zinc-200">
                                <div>
                                    <div className="text-sm font-bold">
                                        {entry.id === 'today' ? entry.name : `${entry.id} · ${entry.name}`}
                                    </div>
                                    <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-400">{entry.words}</div>
                                </div>
                                {entry.id !== 'today' && star(entry.id)}
                            </div>
                            <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-white/10">
                                <Sidebar option={entry.id} file={file} />
                            </div>
                        </div>
                    ))}
                </div>
            ) : (
                <div className="flex min-h-0 flex-1">
                    <div className="relative flex min-w-0 flex-1 items-center justify-center p-8">
                        <img src={PICTURE} alt="" className="max-h-full max-w-full rounded-sm object-contain" />
                        {[
                            { step: -1, Icon: ArrowLeft, side: 'left-4', label: 'Previous image' },
                            { step: 1, Icon: ArrowRight, side: 'right-4', label: 'Next image' },
                        ].map(({ step, Icon, side, label }) => (
                            <button
                                key={step}
                                type="button"
                                aria-label={label}
                                onClick={() => goTo((index + step + LAB_FILES.length) % LAB_FILES.length)}
                                className={`absolute top-1/2 ${side} inline-flex h-10 w-10 items-center justify-center rounded-full bg-zinc-900/70 text-zinc-300 hover:bg-zinc-800`}
                            >
                                <Icon className="h-5 w-5" />
                            </button>
                        ))}
                        <div className="absolute bottom-4 left-4 flex max-w-md items-center gap-2 rounded-lg bg-zinc-900/85 py-1.5 pl-3 pr-1.5 text-xs text-zinc-300">
                            <span>{shown?.words}</span>
                            {shown && shown.id !== 'today' && star(shown.id)}
                        </div>
                    </div>
                    <Sidebar key={option} option={option} file={file} />
                </div>
            )}
        </div>
    );
};
