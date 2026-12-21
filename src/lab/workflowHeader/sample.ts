// Design lab only (#640): synthetic workflows, written for this page. Nothing here comes from a real image library.
import type { WorkflowCanvasGroup, WorkflowCanvasLink, WorkflowCanvasNode, WorkflowCanvasReport } from '../../bindings';
import type { WorkflowDisplayEdge, WorkflowDisplayNode } from '../../features/viewer/components/workflowGraphUtils';
import { tidyLayout } from '../../features/viewer/workflowGraph/tidyLayout';

export interface LabFile {
    key: 'portrait' | 'large' | 'api' | 'invoke';
    label: string;
    fileName: string;
    tool: 'ComfyUI' | 'InvokeAI';
    report: WorkflowCanvasReport | null;
    /** What the tab lists: the nodes that ran. */
    nodes: WorkflowDisplayNode[];
    edges: WorkflowDisplayEdge[];
    outputIds: string[];
    samplerIds: string[];
    branchIds: Set<string>;
    savedCount: number;
    groupCount: number;
    promptJson: string;
    /** Where each node sits, for the small picture of the graph. */
    places: Map<string, { x: number; y: number; w: number; h: number }>;
}

type Source = [dataType: string, node: string, slot: number];
interface Spec {
    key: string;
    group: number;
    col: number;
    row: number;
    type: string;
    title: string;
    widgets?: Record<string, string | number>;
    ins?: Record<string, Source>;
    outs?: string[];
    mode?: 'muted' | 'bypassed';
    note?: boolean;
}

const GROUPS = [
    { title: 'Models', color: '#3f789e', x: 0, cols: 1 },
    { title: 'Prompt', color: '#8a8', x: 380, cols: 1 },
    { title: 'First pass', color: '#b58b2a', x: 820, cols: 2 },
    { title: 'Hires pass', color: '#a1309b', x: 1580, cols: 3 },
    { title: 'Face detail', color: '#b06634', x: 2660, cols: 1 },
    { title: 'Save', color: '#444', x: 3060, cols: 1 },
];
const NODE_W = 300;
const COL_W = 350;
const VARIANT_H = 1120;

const specs = (seed: number): Spec[] => [
    {
        key: 'ckpt',
        group: 0,
        col: 0,
        row: 0,
        type: 'CheckpointLoaderSimple',
        title: 'Load Checkpoint',
        widgets: { ckpt_name: 'example-xl.safetensors' },
        outs: ['MODEL', 'CLIP', 'VAE'],
    },
    {
        key: 'lora1',
        group: 0,
        col: 0,
        row: 1,
        type: 'LoraLoader',
        title: 'Soft light LoRA',
        widgets: { lora_name: 'soft-light.safetensors', strength: 0.7 },
        ins: { model: ['MODEL', 'ckpt', 0], clip: ['CLIP', 'ckpt', 1] },
        outs: ['MODEL', 'CLIP'],
    },
    {
        key: 'lora2',
        group: 0,
        col: 0,
        row: 2,
        type: 'LoraLoader',
        title: 'Paper texture LoRA',
        widgets: { lora_name: 'paper.safetensors', strength: 0.4 },
        ins: { model: ['MODEL', 'lora1', 0], clip: ['CLIP', 'lora1', 1] },
        outs: ['MODEL', 'CLIP'],
    },
    {
        key: 'upmodel',
        group: 0,
        col: 0,
        row: 3,
        type: 'UpscaleModelLoader',
        title: 'Load Upscale Model',
        widgets: { model_name: 'example-4x.pth' },
        outs: ['UPSCALE_MODEL'],
    },
    {
        key: 'pos',
        group: 1,
        col: 0,
        row: 0,
        type: 'CLIPTextEncode',
        title: 'Positive prompt',
        widgets: { text: 'a paper lighthouse on a green hill, morning fog' },
        ins: { clip: ['CLIP', 'lora2', 1] },
        outs: ['CONDITIONING'],
    },
    {
        key: 'neg',
        group: 1,
        col: 0,
        row: 1,
        type: 'CLIPTextEncode',
        title: 'Negative prompt',
        widgets: { text: 'blurry, low contrast' },
        ins: { clip: ['CLIP', 'lora2', 1] },
        outs: ['CONDITIONING'],
    },
    { key: 'note', group: 1, col: 0, row: 2, type: 'Note', title: 'Note', widgets: { text: 'Fog works best below 30 steps.' }, note: true },
    {
        key: 'latent',
        group: 2,
        col: 0,
        row: 0,
        type: 'EmptyLatentImage',
        title: 'Empty Latent Image',
        widgets: { width: 832, height: 1216, batch_size: 1 },
        outs: ['LATENT'],
    },
    {
        key: 'sampler',
        group: 2,
        col: 0,
        row: 1,
        type: 'KSampler',
        title: 'KSampler',
        widgets: { seed, steps: 28, cfg: 6.5, sampler_name: 'dpmpp_2m', denoise: 1 },
        ins: {
            model: ['MODEL', 'lora2', 0],
            positive: ['CONDITIONING', 'pos', 0],
            negative: ['CONDITIONING', 'neg', 0],
            latent_image: ['LATENT', 'latent', 0],
        },
        outs: ['LATENT'],
    },
    {
        key: 'decode',
        group: 2,
        col: 1,
        row: 0,
        type: 'VAEDecode',
        title: 'VAE Decode',
        ins: { samples: ['LATENT', 'sampler', 0], vae: ['VAE', 'ckpt', 2] },
        outs: ['IMAGE'],
    },
    {
        key: 'preview',
        group: 2,
        col: 1,
        row: 1,
        type: 'PreviewImage',
        title: 'Preview first pass',
        ins: { images: ['IMAGE', 'decode', 0] },
        mode: 'muted',
    },
    {
        key: 'up',
        group: 3,
        col: 0,
        row: 0,
        type: 'ImageUpscaleWithModel',
        title: 'Upscale Image',
        ins: { upscale_model: ['UPSCALE_MODEL', 'upmodel', 0], image: ['IMAGE', 'decode', 0] },
        outs: ['IMAGE'],
    },
    {
        key: 'scale',
        group: 3,
        col: 0,
        row: 1,
        type: 'ImageScaleBy',
        title: 'Scale Image By',
        widgets: { upscale_method: 'lanczos', scale_by: 0.5 },
        ins: { image: ['IMAGE', 'up', 0] },
        outs: ['IMAGE'],
    },
    {
        key: 'encode',
        group: 3,
        col: 1,
        row: 0,
        type: 'VAEEncode',
        title: 'VAE Encode',
        ins: { pixels: ['IMAGE', 'scale', 0], vae: ['VAE', 'ckpt', 2] },
        outs: ['LATENT'],
    },
    {
        key: 'hires',
        group: 3,
        col: 1,
        row: 1,
        type: 'KSampler',
        title: 'KSampler hires',
        widgets: { seed: seed + 1, steps: 14, cfg: 5, sampler_name: 'euler', denoise: 0.35 },
        ins: {
            model: ['MODEL', 'lora2', 0],
            positive: ['CONDITIONING', 'pos', 0],
            negative: ['CONDITIONING', 'neg', 0],
            latent_image: ['LATENT', 'encode', 0],
        },
        outs: ['LATENT'],
    },
    {
        key: 'decode2',
        group: 3,
        col: 2,
        row: 0,
        type: 'VAEDecode',
        title: 'VAE Decode',
        ins: { samples: ['LATENT', 'hires', 0], vae: ['VAE', 'ckpt', 2] },
        outs: ['IMAGE'],
    },
    {
        key: 'compare',
        group: 3,
        col: 2,
        row: 1,
        type: 'PreviewImage',
        title: 'Preview hires',
        ins: { images: ['IMAGE', 'decode2', 0] },
        mode: 'muted',
    },
    {
        key: 'detector',
        group: 4,
        col: 0,
        row: 0,
        type: 'UltralyticsDetectorProvider',
        title: 'Face Detector',
        widgets: { model_name: 'example-face.pt' },
        outs: ['BBOX_DETECTOR'],
    },
    {
        key: 'face',
        group: 4,
        col: 0,
        row: 1,
        type: 'FaceDetailer',
        title: 'Face Detailer',
        widgets: { guide_size: 512, steps: 20, denoise: 0.4 },
        ins: { image: ['IMAGE', 'decode2', 0], model: ['MODEL', 'lora2', 0], bbox_detector: ['BBOX_DETECTOR', 'detector', 0] },
        outs: ['IMAGE'],
    },
    {
        key: 'sharpen',
        group: 5,
        col: 0,
        row: 0,
        type: 'ImageSharpen',
        title: 'Sharpen',
        widgets: { sigma: 1, alpha: 0.4 },
        ins: { image: ['IMAGE', 'face', 0] },
        outs: ['IMAGE'],
        mode: 'bypassed',
    },
    {
        key: 'adjust',
        group: 5,
        col: 0,
        row: 1,
        type: 'ImageColorMatch',
        title: 'Colour Match',
        widgets: { method: 'reinhard' },
        ins: { image: ['IMAGE', 'face', 0] },
        outs: ['IMAGE'],
    },
    {
        key: 'save',
        group: 5,
        col: 0,
        row: 2,
        type: 'SaveImage',
        title: 'Save Image',
        widgets: { filename_prefix: 'example' },
        ins: { images: ['IMAGE', 'adjust', 0] },
    },
];

const heightOf = (spec: Spec) => {
    if (spec.note) return 120;
    const ports = Math.max(Object.keys(spec.ins ?? {}).length, spec.outs?.length ?? 0);
    const text = spec.type === 'CLIPTextEncode' ? 90 : 0;
    return 44 + ports * 22 + Object.keys(spec.widgets ?? {}).length * 26 + text;
};

const build = (key: LabFile['key'], label: string, fileName: string, variants: number, ran: number, api = false): LabFile => {
    const nodes: WorkflowCanvasNode[] = [];
    const links: WorkflowCanvasLink[] = [];
    const groups: WorkflowCanvasGroup[] = [];
    const display: WorkflowDisplayNode[] = [];
    const edges: WorkflowDisplayEdge[] = [];
    const prompt: Record<string, unknown> = {};
    for (let v = 0; v < variants; v++) {
        const list = specs(410_000 + v * 37);
        const ids = new Map(list.map((spec, index) => [spec.key, String(v * list.length + index + 1)]));
        const id = (name: string) => ids.get(name) ?? '';
        const top = Math.floor(v / 4) * VARIANT_H;
        const left = (v % 4) * 3560;
        if (!api) {
            for (const group of GROUPS) {
                groups.push({
                    title: variants > 1 ? `${group.title} ${v + 1}` : group.title,
                    pos: { x: left + group.x - 20, y: top - 50 },
                    size: { width: group.cols * COL_W - (COL_W - NODE_W) + 40, height: VARIANT_H - 100 },
                    color: group.color,
                });
            }
        }
        const stack = new Map<string, number>();
        for (const spec of list) {
            const inactive = spec.note || spec.mode || v >= ran;
            if (api && inactive) continue;
            const h = heightOf(spec);
            const column = `${spec.group}:${spec.col}`;
            const y = stack.get(column) ?? 0;
            stack.set(column, y + h + 60);
            const ins = Object.entries(spec.ins ?? {});
            nodes.push({
                id: id(spec.key),
                nodeType: spec.type,
                title: spec.title,
                kind: spec.note ? 'note' : 'node',
                subgraphId: null,
                mode: v >= ran ? 'muted' : (spec.mode ?? 'active'),
                collapsed: false,
                pos: api ? null : { x: left + GROUPS[spec.group].x + spec.col * COL_W, y: top + y + 30 },
                size: { width: NODE_W, height: h },
                inputs: ins.map(([name, [dataType]], slot) => ({ slot, name, label: '', dataType, typeInferred: false, linked: true })),
                outputs: (spec.outs ?? []).map((dataType, slot) => ({
                    slot,
                    name: dataType,
                    label: '',
                    dataType,
                    typeInferred: false,
                    linked: true,
                })),
                widgets: Object.entries(spec.widgets ?? {}).map(([name, value]) => ({
                    name,
                    value: String(value),
                    isLongText: name === 'text',
                })),
                rawJson: null,
            });
            ins.forEach(([, [dataType, from, slot]], index) =>
                links.push({ fromNode: id(from), fromSlot: slot, toNode: id(spec.key), toSlot: index, dataType, typeInferred: false })
            );
            if (inactive) continue;
            display.push({ id: id(spec.key), title: spec.title, type: spec.type, inputs: spec.widgets ?? {} });
            ins.forEach(([name, [, from, slot]], index) =>
                edges.push({
                    sourceNodeId: id(from),
                    sourceOutputSlot: slot,
                    targetNodeId: id(spec.key),
                    targetInputName: name,
                    targetInputSlot: index,
                })
            );
            prompt[id(spec.key)] = {
                class_type: spec.type,
                inputs: { ...spec.widgets, ...Object.fromEntries(ins.map(([name, [, from, slot]]) => [name, [id(from), slot]])) },
                _meta: { title: spec.title },
            };
        }
    }
    const output = '22';
    const branch = new Set<string>([output]);
    for (const reached of branch) for (const edge of edges) if (edge.targetNodeId === reached) branch.add(edge.sourceNodeId);
    const places: LabFile['places'] = new Map();
    const tidy = api
        ? tidyLayout({
              nodes: nodes.map((node) => ({ id: node.id, width: NODE_W, height: node.size?.height ?? 100 })),
              edges: links.map((link) => ({ from: link.fromNode, to: link.toNode })),
          })
        : null;
    for (const node of nodes) {
        const at = tidy?.[node.id] ?? node.pos ?? { x: 0, y: 0 };
        places.set(node.id, { x: at.x, y: at.y, w: NODE_W, h: node.size?.height ?? 100 });
    }
    return {
        key,
        label,
        fileName,
        tool: 'ComfyUI',
        report: {
            tool: 'ComfyUI',
            source: api ? 'api_prompt' : 'workflow',
            hasSavedLayout: !api,
            truncated: false,
            root: { nodes, links, groups },
            subgraphs: [],
            selectedOutputPaths: [[output]],
            selectedBranchPaths: [...branch].map((node) => [node]),
            outputAmbiguous: false,
        },
        nodes: display,
        edges,
        outputIds: [output],
        samplerIds: ['9'],
        branchIds: branch,
        savedCount: nodes.length,
        groupCount: groups.length,
        promptJson: JSON.stringify(prompt),
        places,
    };
};

export const LAB_FILES: LabFile[] = [
    build('portrait', 'Normal workflow', 'lighthouse-0001.png', 1, 1),
    build('large', 'Large workflow', 'lighthouse-batch-0042.png', 14, 7),
    build('api', 'API prompt only', 'lighthouse-api.png', 1, 1, true),
    {
        key: 'invoke',
        label: 'InvokeAI image',
        fileName: 'invoke-example.png',
        tool: 'InvokeAI',
        report: null,
        nodes: [
            { id: 'model', title: 'Main Model', type: 'sdxl_model_loader', inputs: { model: 'example-xl' } },
            { id: 'prompt', title: 'Prompt', type: 'sdxl_compel_prompt', inputs: { prompt: 'a paper lighthouse on a green hill' } },
            { id: 'denoise', title: 'Denoise', type: 'denoise_latents', inputs: { steps: 30, cfg_scale: 6 } },
            { id: 'decode', title: 'Latents to Image', type: 'l2i', inputs: { tiled: 'false' } },
        ],
        edges: [],
        outputIds: [],
        samplerIds: [],
        branchIds: new Set(),
        savedCount: 4,
        groupCount: 0,
        promptJson: '{}',
        places: new Map(),
    },
];
