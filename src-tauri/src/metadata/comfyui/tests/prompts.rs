use super::super::diagnostics::{ComfyMetadataField, ComfyParseDiagnostics, ComfyParseLayer};
use crate::metadata::comfyui::*;
use crate::metadata::ImageMetadata;
use serde_json::{json, Value};
use std::collections::HashMap;

fn extract_transform_prompt(nodes: Vec<(&str, Value)>) -> (ImageMetadata, ComfyParseDiagnostics) {
    extract_comfyui_metadata_with_diagnostics(&transform_prompt_chunks(nodes))
}

fn transform_prompt_chunks(nodes: Vec<(&str, Value)>) -> HashMap<String, String> {
    let mut graph = json!({
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": { "class_type": "CLIPTextEncode", "inputs": { "text": ["3", 0] } },
        "90": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "91": { "class_type": "VAEDecode", "inputs": { "samples": ["90", 0] } },
        "92": { "class_type": "SaveImage", "inputs": { "images": ["91", 0] } }
    })
    .as_object()
    .expect("test graph should be an object")
    .clone();
    for (node_id, node) in nodes {
        graph.insert(node_id.to_string(), node);
    }

    HashMap::from([("prompt".to_string(), Value::Object(graph).to_string())])
}

fn extract_workflow_transform_prompt(
    transform_nodes: Vec<Value>,
    transform_links: Vec<Value>,
) -> (ImageMetadata, ComfyParseDiagnostics) {
    let mut nodes = vec![
        json!({
            "id": 1,
            "type": "UNETLoader",
            "inputs": [],
            "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [1] }],
            "widgets_values": ["model.safetensors"]
        }),
        json!({
            "id": 2,
            "type": "CLIPTextEncode",
            "inputs": [{ "name": "text", "type": "STRING", "link": 2 }],
            "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [3] }],
            "widgets_values": ["stale encoded prompt"]
        }),
        json!({
            "id": 90,
            "type": "KSampler",
            "inputs": [
                { "name": "model", "type": "MODEL", "link": 1 },
                { "name": "positive", "type": "CONDITIONING", "link": 3 }
            ],
            "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [4] }],
            "widgets_values": [1, "fixed", 4, 1.0, "euler", "simple", 1.0]
        }),
        json!({
            "id": 91,
            "type": "VAEDecode",
            "inputs": [{ "name": "samples", "type": "LATENT", "link": 4 }],
            "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [5] }]
        }),
        json!({
            "id": 92,
            "type": "SaveImage",
            "inputs": [{ "name": "images", "type": "IMAGE", "link": 5 }]
        }),
    ];
    nodes.extend(transform_nodes);

    let mut links = vec![
        json!([1, 1, 0, 90, 0, "MODEL"]),
        json!([2, 3, 0, 2, 0, "STRING"]),
        json!([3, 2, 0, 90, 1, "CONDITIONING"]),
        json!([4, 90, 0, 91, 0, "LATENT"]),
        json!([5, 91, 0, 92, 0, "IMAGE"]),
    ];
    links.extend(transform_links);

    let workflow = json!({ "nodes": nodes, "links": links });
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);
    extract_comfyui_metadata_with_diagnostics(&chunks)
}

fn extract_custom_conditioning_prompt(
    conditioning_nodes: Vec<(&str, Value)>,
) -> (ImageMetadata, ComfyParseDiagnostics) {
    let mut graph = json!({
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "80": { "class_type": "BasicScheduler", "inputs": { "scheduler": "simple", "steps": 4 } },
        "81": { "class_type": "KSamplerSelect", "inputs": { "sampler_name": "euler" } },
        "90": {
            "class_type": "SamplerCustom",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "negative": ["2", 1],
                "sampler": ["81", 0],
                "sigmas": ["80", 0],
                "noise_seed": 1,
                "cfg": 1.0
            }
        },
        "91": { "class_type": "VAEDecode", "inputs": { "samples": ["90", 0] } },
        "92": { "class_type": "SaveImage", "inputs": { "images": ["91", 0] } }
    })
    .as_object()
    .expect("test graph should be an object")
    .clone();
    for (node_id, node) in conditioning_nodes {
        graph.insert(node_id.to_string(), node);
    }

    let chunks = HashMap::from([("prompt".to_string(), Value::Object(graph).to_string())]);
    extract_comfyui_metadata_with_diagnostics(&chunks)
}

#[test]
fn flux_text_encoder_combines_distinct_literal_lanes_in_stable_order() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![(
        "2",
        json!({
            "class_type": "CLIPTextEncodeFlux",
            "inputs": { "clip_l": "short description", "t5xxl": "detailed description" }
        }),
    )]);

    assert_eq!(
        meta.positive_prompt,
        "short description\n\ndetailed description"
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn flux_text_encoder_deduplicates_and_omits_empty_or_placeholder_lanes() {
    for (clip_l, t5xxl, expected) in [
        ("same prompt", "same prompt", "same prompt"),
        ("", "detailed prompt", "detailed prompt"),
        ("unknown", "detailed prompt", "detailed prompt"),
        ("short prompt", "", "short prompt"),
    ] {
        let (meta, _) = extract_custom_conditioning_prompt(vec![(
            "2",
            json!({
                "class_type": "CLIPTextEncodeFlux",
                "inputs": { "clip_l": clip_l, "t5xxl": t5xxl }
            }),
        )]);

        assert_eq!(meta.positive_prompt, expected);
    }
}

#[test]
fn sdxl_text_encoder_deduplicates_identical_literal_lanes() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![(
        "2",
        json!({
            "class_type": "CLIPTextEncodeSDXL",
            "inputs": { "text_g": "shared prompt", "text_l": "shared prompt" }
        }),
    )]);

    assert_eq!(meta.positive_prompt, "shared prompt");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn flux_text_encoder_links_override_stale_widgets_and_fail_closed_independently() {
    let (meta, _) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "CLIPTextEncodeFlux",
                "inputs": { "clip_l": ["3", 0], "t5xxl": ["4", 0] },
                "widgets_values": ["stale short", "stale detailed", 3.5]
            }),
        ),
        (
            "3",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "linked short" } }),
        ),
        (
            "4",
            json!({ "class_type": "OllamaGenerate", "inputs": { "prompt": "generator input" } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "linked short");
}

#[test]
fn flux_text_encoder_uses_unlinked_workflow_widgets_and_suppresses_empty_provenance() {
    let (meta, _) = extract_custom_conditioning_prompt(vec![(
        "2",
        json!({
            "class_type": "CLIPTextEncodeFlux",
            "widgets_values": ["widget short", "widget detailed", 3.5]
        }),
    )]);
    assert_eq!(meta.positive_prompt, "widget short\n\nwidget detailed");

    let (empty_meta, empty_diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "CLIPTextEncodeFlux",
                "inputs": { "clip_l": ["3", 0], "t5xxl": ["4", 0] },
                "widgets_values": ["stale short", "stale detailed", 3.5]
            }),
        ),
        (
            "3",
            json!({ "class_type": "OllamaGenerate", "inputs": { "prompt": "first input" } }),
        ),
        (
            "4",
            json!({ "class_type": "OllamaGenerate", "inputs": { "prompt": "second input" } }),
        ),
        (
            "99",
            json!({ "class_type": "CLIPTextEncode", "inputs": { "text": "disconnected fallback" } }),
        ),
    ]);

    assert_eq!(empty_meta.positive_prompt, "");
    assert!(!empty_diagnostics
        .field_sources
        .contains_key(&ComfyMetadataField::PositivePrompt));
}

#[test]
fn unresolved_workflow_flux_lane_does_not_reopen_stale_widget_for_ordinary_sampler() {
    let workflow = json!({
        "nodes": [
            {
                "id": 1, "type": "UNETLoader", "inputs": [],
                "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [1] }],
                "widgets_values": ["model.safetensors"]
            },
            {
                "id": 2, "type": "CLIPTextEncodeFlux",
                "inputs": [{ "name": "clip_l", "type": "STRING", "link": 999 }],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [2] }],
                "widgets_values": ["stale short", "", 3.5]
            },
            {
                "id": 3, "type": "KSampler",
                "inputs": [
                    { "name": "model", "type": "MODEL", "link": 1 },
                    { "name": "positive", "type": "CONDITIONING", "link": 2 }
                ],
                "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [3] }],
                "widgets_values": [1, "fixed", 4, 1.0, "euler", "simple", 1.0]
            },
            {
                "id": 4, "type": "VAEDecode",
                "inputs": [{ "name": "samples", "type": "LATENT", "link": 3 }],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [4] }]
            },
            {
                "id": 5, "type": "SaveImage",
                "inputs": [{ "name": "images", "type": "IMAGE", "link": 4 }]
            },
            { "id": 99, "type": "CLIPTextEncode", "widgets_values": ["disconnected fallback"] }
        ],
        "links": [
            [1, 1, 0, 3, 0, "MODEL"],
            [2, 2, 0, 3, 1, "CONDITIONING"],
            [3, 3, 0, 4, 0, "LATENT"],
            [4, 4, 0, 5, 0, "IMAGE"]
        ]
    });
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert!(!diagnostics
        .field_sources
        .contains_key(&ComfyMetadataField::PositivePrompt));
}

fn extract_workflow_boogu_prompt(
    boogu_node: Value,
    extra_nodes: Vec<Value>,
    extra_links: Vec<Value>,
) -> (ImageMetadata, ComfyParseDiagnostics) {
    let mut nodes = vec![
        json!({
            "id": 1,
            "type": "UNETLoader",
            "inputs": [],
            "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [1] }],
            "widgets_values": ["model.safetensors"]
        }),
        boogu_node,
        json!({
            "id": 80,
            "type": "BasicScheduler",
            "inputs": [],
            "outputs": [{ "name": "SIGMAS", "type": "SIGMAS", "links": [5] }],
            "widgets_values": ["simple", 4, 1.0]
        }),
        json!({
            "id": 81,
            "type": "KSamplerSelect",
            "inputs": [],
            "outputs": [{ "name": "SAMPLER", "type": "SAMPLER", "links": [4] }],
            "widgets_values": ["euler"]
        }),
        json!({
            "id": 90,
            "type": "SamplerCustom",
            "inputs": [
                { "name": "model", "type": "MODEL", "link": 1 },
                { "name": "positive", "type": "CONDITIONING", "link": 2 },
                { "name": "negative", "type": "CONDITIONING", "link": 3 },
                { "name": "sampler", "type": "SAMPLER", "link": 4 },
                { "name": "sigmas", "type": "SIGMAS", "link": 5 }
            ],
            "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [6] }],
            "widgets_values": [true, 1, "fixed", 1.0]
        }),
        json!({
            "id": 91,
            "type": "VAEDecode",
            "inputs": [{ "name": "samples", "type": "LATENT", "link": 6 }],
            "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [7] }]
        }),
        json!({
            "id": 92,
            "type": "SaveImage",
            "inputs": [{ "name": "images", "type": "IMAGE", "link": 7 }]
        }),
    ];
    nodes.extend(extra_nodes);

    let mut links = vec![
        json!([1, 1, 0, 90, 0, "MODEL"]),
        json!([2, 2, 0, 90, 1, "CONDITIONING"]),
        json!([3, 2, 1, 90, 2, "CONDITIONING"]),
        json!([4, 81, 0, 90, 3, "SAMPLER"]),
        json!([5, 80, 0, 90, 4, "SIGMAS"]),
        json!([6, 90, 0, 91, 0, "LATENT"]),
        json!([7, 91, 0, 92, 0, "IMAGE"]),
    ];
    links.extend(extra_links);

    let workflow = json!({ "nodes": nodes, "links": links });
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);
    extract_comfyui_metadata_with_diagnostics(&chunks)
}

fn extract_basic_guider_prompt(
    conditioning_nodes: Vec<(&str, Value)>,
) -> (ImageMetadata, ComfyParseDiagnostics) {
    let mut graph = json!({
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "4": {
            "class_type": "BasicGuider",
            "inputs": { "model": ["1", 0], "conditioning": ["2", 0] }
        },
        "5": { "class_type": "RandomNoise", "inputs": { "noise_seed": 1 } },
        "6": { "class_type": "KSamplerSelect", "inputs": { "sampler_name": "euler" } },
        "7": {
            "class_type": "BasicScheduler",
            "inputs": { "model": ["1", 0], "scheduler": "simple", "steps": 4 }
        },
        "8": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
        "9": {
            "class_type": "SamplerCustomAdvanced",
            "inputs": {
                "noise": ["5", 0],
                "guider": ["4", 0],
                "sampler": ["6", 0],
                "sigmas": ["7", 0],
                "latent_image": ["8", 0]
            }
        },
        "10": { "class_type": "VAEDecode", "inputs": { "samples": ["9", 0] } },
        "11": { "class_type": "SaveImage", "inputs": { "images": ["10", 0] } }
    })
    .as_object()
    .expect("test graph should be an object")
    .clone();
    for (node_id, node) in conditioning_nodes {
        graph.insert(node_id.to_string(), node);
    }

    let chunks = HashMap::from([("prompt".to_string(), Value::Object(graph).to_string())]);
    extract_comfyui_metadata_with_diagnostics(&chunks)
}

#[test]
fn test_extract_comfyui_complex_prompt() {
    // Synthetic case: CLIPTextEncode text input linked to JoinStringMulti -> ImpactWildcardProcessor
    let prompt = r#"{
        "870": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["877", 0],
                "model": ["854", 0]
            }
        },
        "877": {
            "class_type": "FluxGuidance",
            "inputs": {
                "conditioning": ["855", 0]
            }
        },
        "855": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": ["942", 0]
            }
        },
        "942": {
            "class_type": "JoinStringMulti",
            "inputs": {
                "string_1": ["943", 0],
                "string_2": ["941", 0],
                "delimiter": ", "
            }
        },
        "943": {
            "class_type": "TriggerWord Toggle (LoraManager)",
            "inputs": {
                "trigger_words": "trigger_abc" 
            }
        },
        "941": {
            "class_type": "ImpactWildcardProcessor",
            "inputs": {
                "populated_text": "A red apple on a wooden table..."
            }
        },
        "854": { "class_type": "ApplyFBCacheOnModel", "inputs": { "model": ["1",0] } },
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "flux.safetensors" } }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    // Current implementation fails here because it doesn't follow the 'text' link in CLIPTextEncode
    // nor does it handle JoinStringMulti or ImpactWildcardProcessor
    assert_eq!(
        meta.positive_prompt,
        "trigger_abc, A red apple on a wooden table..."
    );
    assert_eq!(meta.embeddings.len(), 0);
}

#[test]
fn test_extract_comfyui_switch_string_concatenate_and_preview() {
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["10", 0],
                "model": ["20", 0]
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": ["11", 0] }
        },
        "11": {
            "class_type": "ComfySwitchNode",
            "inputs": {
                "switch": ["12", 0],
                "on_false": ["13", 0],
                "on_true": ["14", 0]
            }
        },
        "12": {
            "class_type": "PrimitiveBoolean",
            "inputs": { "value": false }
        },
        "13": {
            "class_type": "PreviewAny",
            "inputs": { "source": ["15", 0] }
        },
        "15": {
            "class_type": "StringConcatenate",
            "inputs": {
                "string_a": ["16", 0],
                "string_b": "beta",
                "delimiter": ", "
            }
        },
        "16": {
            "class_type": "PrimitiveStringMultiline",
            "inputs": { "value": "alpha" }
        },
        "14": {
            "class_type": "PrimitiveStringMultiline",
            "inputs": { "value": "wrong branch" }
        },
        "20": {
            "class_type": "UNETLoader",
            "inputs": { "unet_name": "krea2_turbo_fp8_scaled.safetensors" }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "alpha, beta");
}

#[test]
fn test_extract_comfyui_switch_string_true_branch() {
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["10", 0],
                "model": ["20", 0]
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": ["11", 0] }
        },
        "11": {
            "class_type": "ComfySwitchNode",
            "inputs": {
                "switch": ["12", 0],
                "on_false": ["13", 0],
                "on_true": ["14", 0]
            }
        },
        "12": {
            "class_type": "PrimitiveBoolean",
            "inputs": { "value": true }
        },
        "13": {
            "class_type": "PrimitiveStringMultiline",
            "inputs": { "value": "wrong branch" }
        },
        "14": {
            "class_type": "PrimitiveStringMultiline",
            "inputs": { "value": "chosen prompt" }
        },
        "20": {
            "class_type": "UNETLoader",
            "inputs": { "unet_name": "krea2_turbo_fp8_scaled.safetensors" }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "chosen prompt");
}

#[test]
fn selected_conditioning_switch_branch_supplies_sampler_prompt() {
    let prompt = r#"{
        "1": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["2", 0],
                "positive": ["3", 0],
                "negative": ["7", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "2": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "3": {
            "class_type": "ComfySwitchNode",
            "inputs": {
                "switch": false,
                "on_false": ["4", 0],
                "on_true": ["6", 0]
            }
        },
        "4": { "class_type": "CLIPTextEncode", "inputs": { "text": "selected literal" } },
        "6": { "class_type": "TextGenerate", "inputs": { "prompt": "unused generator" } },
        "7": { "class_type": "ConditioningZeroOut", "inputs": {} },
        "8": { "class_type": "VAEDecode", "inputs": { "samples": ["1", 0] } },
        "9": { "class_type": "SaveImage", "inputs": { "images": ["8", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "selected literal");
    assert!(meta.negative_prompt.is_empty());
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::NegativePrompt),
        None
    );

    let generated_prompt = prompt.replacen("\"switch\": false", "\"switch\": true", 1);
    let chunks = HashMap::from([("prompt".to_string(), generated_prompt)]);
    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert!(meta.positive_prompt.is_empty());
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn test_extract_comfyui_workflow_clip_text_widget_prompts() {
    let workflow = r#"{
        "nodes": [
            {"id": 1, "type": "UNETLoader", "widgets_values": ["model.safetensors"]},
            {"id": 2, "type": "CLIPTextEncode", "widgets_values": ["literal positive"]},
            {"id": 3, "type": "CLIPTextEncode", "widgets_values": ["literal negative"]},
            {
                "id": 4,
                "type": "KSampler",
                "inputs": [
                    {"name": "model", "type": "MODEL", "link": 1},
                    {"name": "positive", "type": "CONDITIONING", "link": 6},
                    {"name": "negative", "type": "CONDITIONING", "link": 7}
                ],
                "outputs": [{"name": "LATENT", "type": "LATENT", "links": [4]}],
                "widgets_values": [1, "fixed", 4, 1, "euler", "simple", 1]
            },
            {
                "id": 5,
                "type": "VAEDecode",
                "inputs": [{"name": "samples", "type": "LATENT", "link": 4}],
                "outputs": [{"name": "IMAGE", "type": "IMAGE", "links": [5]}]
            },
            {
                "id": 6,
                "type": "SaveImage",
                "inputs": [{"name": "images", "type": "IMAGE", "link": 5}]
            },
            {
                "id": 7,
                "type": "ControlNetApplyAdvanced",
                "inputs": [
                    {"name": "positive", "type": "CONDITIONING", "link": 2},
                    {"name": "negative", "type": "CONDITIONING", "link": 3}
                ],
                "outputs": [
                    {"name": "positive", "type": "CONDITIONING", "links": [6]},
                    {"name": "negative", "type": "CONDITIONING", "links": [7]}
                ]
            }
        ],
        "links": [
            [1, 1, 0, 4, 0, "MODEL"],
            [2, 2, 0, 7, 0, "CONDITIONING"],
            [3, 3, 0, 7, 1, "CONDITIONING"],
            [4, 4, 0, 5, 0, "LATENT"],
            [5, 5, 0, 6, 0, "IMAGE"],
            [6, 7, 0, 4, 1, "CONDITIONING"],
            [7, 7, 1, 4, 2, "CONDITIONING"]
        ]
    }"#;
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "literal positive");
    assert_eq!(meta.negative_prompt, "literal negative");
}

#[test]
fn test_extract_comfyui_embeddings() {
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["10", 0],
                "negative": ["11", 0]
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "a cute cat, (embedding:very_cute:1.2), <embedding:cat_style>" }
        },
        "11": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "embedding:bad_quality, lowres" }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.embeddings.len(), 3);
    assert!(meta.embeddings.contains(&"very_cute".to_string()));
    assert!(meta.embeddings.contains(&"cat_style".to_string()));
    assert!(meta.embeddings.contains(&"bad_quality".to_string()));
}

#[test]
fn test_extract_comfyui_show_anything() {
    // Synthetic case with "easy showAnything" and "JoinStringMulti"
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["176", 0],
                "negative": ["177", 0],
                "model": ["803", 2],
                "steps": 20,
                "cfg": 8.0,
                "sampler_name": "deis",
                "scheduler": "beta",
                "seed": 12345
            }
        },
        "176": {
            "class_type": "smZ CLIPTextEncode",
            "inputs": {
                "text": ["798", 0],
                "clip": ["803", 3]
            }
        },
        "798": {
            "class_type": "JoinStringMulti",
            "inputs": {
                "string_1": ["118", 0],
                "string_2": ["792", 0],
                "delimiter": " Break, "
            }
        },
        "118": {
            "class_type": "StringConstantMultiline",
            "inputs": { "string": "\n" }
        },
        "792": {
            "class_type": "easy showAnything",
            "inputs": {
                "text": "still life, red apple, wooden table",
                "anything": ["795", 0]
            }
        },
        "177": { "class_type": "CLIPTextEncode", "inputs": { "text": "negative prompt text" } },
        "803": { "class_type": "SDParameterGenerator", "inputs": { "model": "test.safetensors" } }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert!(meta.positive_prompt.contains("still life, red apple"));
}

#[test]
fn test_extract_comfyui_failed_case_2() {
    // Synthetic failure case #2 (JoinStringMulti + smZ CLIPTextEncode + easy showAnything)
    // This validates if the mix of these specific nodes causes issues.
    let prompt = r#"{
        "3": {
            "inputs": {
                "seed": ["803", 5], "steps": ["803", 6], "cfg": ["803", 8], "sampler_name": ["803", 9], "scheduler": ["803", 10], "denoise": 1.0, "model": ["361", 0], "positive": ["176", 0], "negative": ["177", 0], "latent_image": ["33", 0]
            },
            "class_type": "KSampler", "_meta": {"title": "KSampler"}
        },
        "176": {
            "inputs": {"text": ["798", 0], "clip": ["803", 3]}, 
            "class_type": "smZ CLIPTextEncode", "_meta": {"title": "CLIP Text Encode++"}
        },
        "798": {
            "inputs": {"inputcount": 2, "string_1": ["118", 0], "string_2": ["792", 0], "delimiter": " Break, "},
            "class_type": "JoinStringMulti", "_meta": {"title": "Join String Multi"}
        },
        "118": {
            "inputs": {"string": "\n"}, "class_type": "StringConstantMultiline"
        },
        "792": {
            "inputs": {"text": "A highly detailed still life of a red apple..."},
            "class_type": "easy showAnything", "_meta": {"title": "Show Any"}
        },
        "177": { "inputs": { "text": "negative..." }, "class_type": "smZ CLIPTextEncode" },
        "803": { "inputs": { "seed": 123456 }, "class_type": "SDParameterGenerator" },
        "361": { "inputs": { "model": ["803", 2] }, "class_type": "Automatic CFG" }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert!(meta.positive_prompt.contains("A highly detailed"));
    assert!(meta.positive_prompt.contains("Break"));
}

#[test]
fn test_extract_comfyui_passthrough() {
    // Test case where text encoders are separated from KSampler by intermediate nodes
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["100", 0],
                "negative": ["101", 0],
                "model": ["803", 2],
                "seed": 123
            }
        },
        "100": {
            "class_type": "InpaintModelConditioning",
            "inputs": {
                "positive": ["10", 0],
                "negative": ["11", 0]
            }
        },
        "101": {
            "class_type": "ControlNetApply",
            "inputs": {
                "conditioning": ["11", 0]
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "positive prompt" }
        },
        "11": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "negative prompt" }
        },
        "803": {
            "class_type": "SDParameterGenerator",
            "inputs": { "ckpt_name": "model.safetensors" }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "positive prompt");
    assert_eq!(meta.negative_prompt, "negative prompt");
    assert_eq!(meta.model, "model");
}

#[test]
fn test_extract_comfyui_conditioning_concat() {
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["103", 0],
                "negative": ["7", 0],
                "model": ["4", 0]
            }
        },
        "7": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "negative prompt" }
        },
        "103": {
            "class_type": "ConditioningConcat",
            "inputs": {
                "conditioning_to": ["105", 0],
                "conditioning_from": ["102", 0]
            }
        },
        "102": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "part A" }
        },
        "105": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "part B" }
        },
        "4": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "base.safetensors" } }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    // Should extract both parts
    // Note: The order depends on how ConditioningConcat works, usually it appends 'from' to 'to', or vice versa.
    // In ComfyUI: "Concatenate conditioning_from to conditioning_to"
    // But our extractor just collects all text reachable.
    assert!(meta.positive_prompt.contains("part A"));
    assert!(meta.positive_prompt.contains("part B"));
}

#[test]
fn test_extract_comfyui_text_concatenate() {
    // Synthetic case: Text to Conditioning -> Text Concatenate
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["183", 0],
                "negative": ["114", 0],
                "model": ["32", 0]
            }
        },
        "183": {
            "class_type": "Text to Conditioning",
            "inputs": {
                "text": ["179", 0],
                "clip": ["32", 1]
            }
        },
        "179": {
            "class_type": "Text Concatenate",
            "inputs": {
                "text_a": ["134", 0],
                "text_b": ["136", 0],
                "linebreak_addition": "true"
            }
        },
        "134": {
            "class_type": "Text String",
            "inputs": { "text": "Part A" }
        },
        "136": {
            "class_type": "Text Multiline",
            "inputs": { "text": "Part B" }
        },
        "114": { "class_type": "CLIPTextEncode", "inputs": { "text": "negative" } },
        "32": { "class_type": "LoraLoader", "inputs": { "model": ["53",0], "clip": ["53",1] } },
        "53": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "base.safetensors" } }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert!(meta.positive_prompt.contains("Part A"));
    assert!(meta.positive_prompt.contains("Part B"));
}

#[test]
fn test_find_reachable_prompts_combine() {
    // ConditioningCombine (branching)
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["100", 0]
            }
        },
        "100": {
            "class_type": "ConditioningCombine",
            "inputs": {
                "conditioning_1": ["10", 0],
                "conditioning_2": ["11", 0]
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": "Prompt A"
            }
        },
        "11": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": "Prompt B"
            }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    // We can test extract_comfyui_metadata or call finding directly if we exposed graph
    let meta = extract_comfyui_metadata(&chunks);

    //println!("Positive: {}", meta.positive_prompt);
    assert!(meta.positive_prompt.contains("Prompt A"));
    assert!(meta.positive_prompt.contains("Prompt B"));
}

#[test]
fn test_find_reachable_prompts_unknown_passthrough() {
    // Unknown node passing 'conditioning' input
    let prompt = r#"{
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["50", 0]
            }
        },
        "50": {
            "class_type": "CustomNodeUnknown",
            "inputs": {
                "conditioning": ["10", 0],
                "dummy": 1
            }
        },
        "10": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": "Hidden Prompt"
            }
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "Hidden Prompt");
}

#[test]
fn test_missing_prompt_extraction() {
    // Synthetic reproduction of a workflow shape where prompt extraction used to fail.
    // It involves PrimitiveString, JoinStringMulti, TriggerWord Toggle (LoraManager), and recursive inputs.
    let prompt = r#"{
        "44": {
            "inputs": {
                "positive": ["48", 0],
                "model": ["47", 0]
            },
            "class_type": "KSampler"
        },
        "48": {
            "inputs": {
                "conditioning": ["45", 0]
            },
            "class_type": "SeedVarianceEnhancer"
        },
        "45": {
            "inputs": {
                "text": ["81", 0],
                "clip": ["79", 1]
            },
            "class_type": "CLIPTextEncode"
        },
        "81": {
            "inputs": {
                "string_1": ["84", 0],
                "string_2": ["82", 0],
                "delimiter": ", "
            },
            "class_type": "JoinStringMulti"
        },
        "82": {
            "inputs": {
                "value": ["80", 0]
            },
            "class_type": "PrimitiveString"
        },
        "84": {
            "inputs": {
                "value": "A red apple on a wooden table..."
            },
            "class_type": "PrimitiveStringMultiline"
        },
        "80": {
            "inputs": {
                "trigger_words": ["79", 2]
            },
            "class_type": "TriggerWord Toggle (LoraManager)"
        },
        "79": {
            "inputs": {
                "text": "<lora:Example-Style:1.0> <lora:Example-Detail:0.65>",
                "loras": {
                     "__value__": [
                         { "name": "Example-Style", "strength": 1.0 },
                         { "name": "Example-Detail", "strength": 0.65 }
                     ]
                }
            },
            "class_type": "Lora Loader (LoraManager)"
        }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    println!("Extracted Positive Prompt: '{}'", meta.positive_prompt);

    // Debug assertion
    assert_eq!(
        meta.positive_prompt,
        "A red apple on a wooden table..., <lora:Example-Style:1> <lora:Example-Detail:0.65>"
    );
}

#[test]
fn test_extract_comfyui_flux_zero_out_negative() {
    // Reproduction of the issue where ConditioningZeroOut is ignored,
    // causing the positive prompt to be extracted as negative.
    let prompt = r#"{
        "31": {
            "class_type": "KSampler",
            "inputs": {
                "positive": ["35", 0],
                "negative": ["135", 0],
                "model": ["37", 0],
                "latent_image": ["124", 0]
            }
        },
        "35": {
            "class_type": "FluxGuidance",
            "inputs": {
                "conditioning": ["177", 0]
            }
        },
        "135": {
            "class_type": "ConditioningZeroOut",
            "inputs": {
                "conditioning": ["6", 0]
            }
        },
        "6": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": "make the apple green, only the apple not the table or the cloth"
            }
        },
        "177": {
            "class_type": "ReferenceLatent",
            "inputs": {
                "conditioning": ["6", 0],
                "latent": ["124", 0]
            }
        },
        "124": { "class_type": "VAEEncode", "inputs": { "pixels": ["42", 0], "vae": ["39", 0] } },
        "37": { "class_type": "UNETLoader", "inputs": { "unet_name": "flux1.safetensors" } },
        "39": { "class_type": "VAELoader", "inputs": { "vae_name": "ae.safetensors" } },
        "42": { "class_type": "FluxKontextImageScale", "inputs": { "image": ["146", 0] } },
        "146": { "class_type": "ImageStitch", "inputs": { "image1": ["190", 0], "image2": ["191", 0] } },
        "190": { "class_type": "LoadImage", "inputs": { "image": "img1.png" } },
        "191": { "class_type": "LoadImage", "inputs": { "image": "img2.png" } }
    }"#;

    let mut chunks = HashMap::new();
    chunks.insert("prompt".to_string(), prompt.to_string());

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(
        meta.positive_prompt,
        "make the apple green, only the apple not the table or the cloth"
    );
    // This is the critical part: it should NOT be the same as positive_prompt
    assert_eq!(meta.negative_prompt, "");
}

#[test]
fn linked_clip_text_is_authoritative_over_stale_direct_value() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "stale widget prompt" },
            "_resolved_inputs": { "text": "3" }
        },
        "3": { "class_type": "PrimitiveStringMultiline", "inputs": { "value": "linked prompt" } },
        "4": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "5": { "class_type": "VAEDecode", "inputs": { "samples": ["4", 0] } },
        "6": { "class_type": "SaveImage", "inputs": { "images": ["5", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "linked prompt");
}

#[test]
fn authoritative_unresolved_sampler_prompt_blocks_disconnected_global_fallback() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "CLIPTextEncode",
            "inputs": { "text": "stale widget prompt" },
            "_resolved_inputs": { "text": "3" }
        },
        "3": { "class_type": "OllamaGenerate", "inputs": { "prompt": "generator instruction" } },
        "4": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "5": { "class_type": "VAEDecode", "inputs": { "samples": ["4", 0] } },
        "6": { "class_type": "SaveImage", "inputs": { "images": ["5", 0] } },
        "7": { "class_type": "CLIPTextEncode", "inputs": { "text": "disconnected stale prompt" } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn basic_guider_linked_conditioning_blocks_disconnected_global_prompt_fallback() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": { "class_type": "OllamaGenerate", "inputs": { "prompt": "generator instruction" } },
        "3": { "class_type": "CLIPTextEncode", "inputs": { "text": ["2", 0] } },
        "4": {
            "class_type": "BasicGuider",
            "inputs": {
                "model": ["1", 0],
                "conditioning": ["3", 0]
            }
        },
        "5": { "class_type": "RandomNoise", "inputs": { "noise_seed": 1 } },
        "6": { "class_type": "KSamplerSelect", "inputs": { "sampler_name": "euler" } },
        "7": {
            "class_type": "BasicScheduler",
            "inputs": {
                "model": ["1", 0],
                "scheduler": "simple",
                "steps": 4,
                "denoise": 1.0
            }
        },
        "8": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
        "9": {
            "class_type": "SamplerCustomAdvanced",
            "inputs": {
                "noise": ["5", 0],
                "guider": ["4", 0],
                "sampler": ["6", 0],
                "sigmas": ["7", 0],
                "latent_image": ["8", 0]
            }
        },
        "10": { "class_type": "VAEDecode", "inputs": { "samples": ["9", 0] } },
        "11": { "class_type": "SaveImage", "inputs": { "images": ["10", 0] } },
        "12": { "class_type": "CLIPTextEncode", "inputs": { "text": "disconnected stale prompt" } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn basic_guider_treats_boogu_conditioning_as_positive() {
    let (meta, diagnostics) = extract_basic_guider_prompt(vec![(
        "2",
        json!({
            "class_type": "TextEncodeBooguEdit",
            "inputs": { "prompt": "BasicGuider Boogu prompt" }
        }),
    )]);

    assert_eq!(meta.positive_prompt, "BasicGuider Boogu prompt");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn basic_guider_treats_bernini_conditioning_as_positive() {
    let (meta, diagnostics) = extract_basic_guider_prompt(vec![
        (
            "2",
            json!({
                "class_type": "BerniniConditioning",
                "inputs": { "positive": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({
                "class_type": "CLIPTextEncode",
                "inputs": { "text": "BasicGuider Bernini prompt" }
            }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "BasicGuider Bernini prompt");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn unresolved_linked_string_intermediaries_do_not_reopen_stale_literals() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "CLIPTextEncode",
            "_resolved_inputs": { "text": "3" }
        },
        "3": {
            "class_type": "PrimitiveStringMultiline",
            "inputs": { "value": "stale direct prompt" },
            "_resolved_inputs": { "value": "7" }
        },
        "4": {
            "class_type": "CLIPTextEncode",
            "_resolved_inputs": { "text": "5" }
        },
        "5": {
            "class_type": "PrimitiveStringMultiline",
            "widgets_values": ["stale widget prompt"],
            "_resolved_inputs": { "value": "8" }
        },
        "6": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "negative": ["4", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "7": { "class_type": "OllamaGenerate", "inputs": { "prompt": "positive instruction" } },
        "8": { "class_type": "OllamaGenerate", "inputs": { "prompt": "negative instruction" } },
        "9": { "class_type": "VAEDecode", "inputs": { "samples": ["6", 0] } },
        "10": { "class_type": "SaveImage", "inputs": { "images": ["9", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::NegativePrompt),
        None
    );
}

#[test]
fn linked_qwen_prompt_is_authoritative_over_stale_direct_value() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "TextEncodeQwenImageEditPlus",
            "inputs": { "prompt": "stale widget prompt" },
            "_resolved_inputs": { "prompt": "3" }
        },
        "3": { "class_type": "PrimitiveStringMultiline", "inputs": { "value": "linked qwen prompt" } },
        "4": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "5": { "class_type": "VAEDecode", "inputs": { "samples": ["4", 0] } },
        "6": { "class_type": "SaveImage", "inputs": { "images": ["5", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "linked qwen prompt");
}

#[test]
fn unlinked_qwen_prompt_remains_available() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "TextEncodeQwenImageEditPlus",
            "inputs": { "prompt": "direct qwen prompt" }
        },
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "4": { "class_type": "VAEDecode", "inputs": { "samples": ["3", 0] } },
        "5": { "class_type": "SaveImage", "inputs": { "images": ["4", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "direct qwen prompt");
}

#[test]
fn unlinked_qwen_workflow_widget_remains_available() {
    let prompt = r#"{
        "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "model.safetensors" } },
        "2": {
            "class_type": "TextEncodeQwenImageEditPlus",
            "widgets_values": ["workflow qwen prompt"]
        },
        "3": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["2", 0],
                "seed": 1,
                "steps": 4,
                "cfg": 1.0,
                "sampler_name": "euler",
                "scheduler": "simple"
            }
        },
        "4": { "class_type": "VAEDecode", "inputs": { "samples": ["3", 0] } },
        "5": { "class_type": "SaveImage", "inputs": { "images": ["4", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);

    let meta = extract_comfyui_metadata(&chunks);

    assert_eq!(meta.positive_prompt, "workflow qwen prompt");
}

#[test]
fn string_replace_prefers_links_and_replaces_every_occurrence() {
    let (meta, diagnostics) = extract_transform_prompt(vec![
        (
            "3",
            json!({
                "class_type": "StringReplace",
                "inputs": {
                    "string": "stale {name}",
                    "find": "{name}",
                    "replace": "stale replacement"
                },
                "_resolved_inputs": { "string": "4", "replace": "5" }
            }),
        ),
        (
            "4",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "hello {name}, {name}" } }),
        ),
        (
            "5",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "Ada" } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "hello Ada, Ada");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn string_replace_supports_unlinked_workflow_widgets() {
    let (meta, _) = extract_transform_prompt(vec![(
        "3",
        json!({
            "class_type": "StringReplace",
            "widgets_values": ["alpha beta beta", "beta", "gamma"]
        }),
    )]);

    assert_eq!(meta.positive_prompt, "alpha gamma gamma");
}

#[test]
fn unresolved_or_cyclic_string_replace_does_not_reopen_stale_prompts() {
    let cases = [
        vec![
            (
                "3",
                json!({
                    "class_type": "StringReplace",
                    "widgets_values": ["stale prompt", "prompt", "result"],
                    "_resolved_inputs": { "string": "4" }
                }),
            ),
            (
                "4",
                json!({ "class_type": "OllamaGenerate", "inputs": { "prompt": "instruction" } }),
            ),
            (
                "99",
                json!({ "class_type": "CLIPTextEncode", "inputs": { "text": "disconnected prompt" } }),
            ),
        ],
        vec![
            (
                "3",
                json!({
                    "class_type": "StringReplace",
                    "inputs": { "find": "a", "replace": "b" },
                    "_resolved_inputs": { "string": "4" }
                }),
            ),
            (
                "4",
                json!({
                    "class_type": "StringReplace",
                    "inputs": { "find": "b", "replace": "a" },
                    "_resolved_inputs": { "string": "3" }
                }),
            ),
        ],
    ];

    for nodes in cases {
        let (meta, diagnostics) = extract_transform_prompt(nodes);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn string_replace_rejects_empty_find_and_transform_budget_overflows() {
    let over_limit = "a".repeat(64 * 1024 + 1);
    let expansion_source = "a".repeat(32 * 1024 + 1);
    let oversized_pattern = "a".repeat(4 * 1024 + 1);
    let cases = [
        json!({ "class_type": "StringReplace", "inputs": { "string": "prompt", "find": "", "replace": "x" } }),
        json!({ "class_type": "StringReplace", "inputs": { "string": over_limit, "find": "a", "replace": "b" } }),
        json!({ "class_type": "StringReplace", "inputs": { "string": expansion_source, "find": "a", "replace": "aa" } }),
        json!({ "class_type": "StringReplace", "inputs": { "string": "prompt", "find": oversized_pattern, "replace": "x" } }),
    ];

    for transform in cases {
        let (meta, diagnostics) = extract_transform_prompt(vec![("3", transform)]);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn regex_extract_supports_only_bounded_first_group_literals() {
    let (meta, diagnostics) = extract_transform_prompt(vec![
        (
            "3",
            json!({
                "class_type": "RegexExtract",
                "widgets_values": ["stale source", "(", "First Group", false, false, false, 1],
                "_resolved_inputs": { "string": "4", "regex_pattern": "5" }
            }),
        ),
        (
            "4",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "zero\nselected\ntwo" } }),
        ),
        (
            "5",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "^(?:[^\\n]*\\n){1}([^\\n]*)(?:\\n|$)" } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "selected");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn regex_extract_rejects_unsupported_or_invalid_configurations() {
    let oversized_pattern = "a".repeat(4 * 1024 + 1);
    let cases = [
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", "(", "First Group", false, false, false, 1] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", "(prompt)", "First Match", false, false, false, 1] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["PROMPT", "(prompt)", "First Group", true, false, false, 1] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", "(prompt)", "First Group", false, true, false, 1] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", "(prompt)", "First Group", false, false, true, 1] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", "(prompt)", "First Group", false, false, false, 0] }),
        json!({ "class_type": "RegexExtract", "widgets_values": ["prompt", oversized_pattern, "First Group", false, false, false, 1] }),
    ];

    for transform in cases {
        let (meta, diagnostics) = extract_transform_prompt(vec![("3", transform)]);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn string_concatenate_preserves_empty_sides_but_not_stale_link_fallbacks() {
    let (meta, _) = extract_transform_prompt(vec![(
        "3",
        json!({ "class_type": "StringConcatenate", "widgets_values": ["", "literal", ", "] }),
    )]);
    assert_eq!(meta.positive_prompt, "literal");

    let (meta, diagnostics) = extract_transform_prompt(vec![
        (
            "3",
            json!({
                "class_type": "StringConcatenate",
                "widgets_values": ["stale", "literal", ", "],
                "_resolved_inputs": { "string_a": "4" }
            }),
        ),
        (
            "4",
            json!({ "class_type": "OllamaGenerate", "inputs": { "prompt": "instruction" } }),
        ),
    ]);
    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

fn has_generated_prompt_issue(report: &ComfyParserDiagnosticsReport) -> bool {
    report.traversal_issues.iter().any(|issue| {
        issue.field == "positive_prompt"
            && issue.node_type == "TextGenerate"
            && issue.reason == "generated_value_unavailable"
    })
}

fn merge_with_traversal(
    chunks: &HashMap<String, String>,
    recover_enhancer_request: bool,
) -> (ImageMetadata, ComfyParseDiagnostics) {
    let mut meta = ImageMetadata::default();
    let diagnostics = super::super::merge_comfyui_metadata_internal(
        &mut meta,
        chunks,
        true,
        recover_enhancer_request,
    );
    (meta, diagnostics)
}

/// The typed request may stand in for the prompt only when the enhancer's
/// output reaches the encoder unchanged. Every rejection must parse exactly as
/// it did before the rule existed: empty prompt, no marker, and the same
/// field sources and traversal diagnostics.
fn assert_enhancer_request_rejected(nodes: Vec<(&str, Value)>, why: &str) {
    let chunks = transform_prompt_chunks(nodes);
    let with_rule = merge_with_traversal(&chunks, true);
    assert_eq!(with_rule.0.positive_prompt, "", "{why}");
    assert!(!with_rule.0.positive_prompt_before_enhancer, "{why}");
    assert_eq!(with_rule, merge_with_traversal(&chunks, false), "{why}");
}

#[test]
fn enhancer_request_stands_in_when_its_output_feeds_the_encoder_unchanged() {
    // Positive control for the rejections below: the same graph shape without
    // any of their changes shows the request, marked, and keeps the diagnostic.
    let chunks = transform_prompt_chunks(vec![(
        "3",
        json!({ "class_type": "TextGenerate", "inputs": { "prompt": "a cat" } }),
    )]);
    let (meta, _) = extract_comfyui_metadata_with_diagnostics(&chunks);
    assert_eq!(meta.positive_prompt, "a cat");
    assert!(meta.positive_prompt_before_enhancer);
    assert!(has_generated_prompt_issue(
        &build_comfyui_diagnostics_report(&chunks)
    ));
}

#[test]
fn enhancer_request_never_replaces_a_saved_parameters_prompt() {
    // Saver nodes write `parameters` from their runtime input, so with an
    // enhancer wired in that text is the enhanced prompt the model used. The
    // request must not replace it, and the pill would wrongly claim the used
    // prompt isn't saved, so the marker stays off.
    let enhanced = "a fluffy orange cat on a sunlit windowsill, soft light";
    let mut chunks = transform_prompt_chunks(vec![(
        "3",
        json!({ "class_type": "TextGenerate", "inputs": { "prompt": "a cat" } }),
    )]);
    chunks.insert(
        "parameters".to_string(),
        format!("{enhanced}\nSteps: 4, Sampler: euler, CFG scale: 1, Seed: 1"),
    );

    let with_rule = merge_with_traversal(&chunks, true);
    assert_eq!(with_rule.0.positive_prompt, enhanced);
    assert!(!with_rule.0.positive_prompt_before_enhancer);
    assert_eq!(with_rule, merge_with_traversal(&chunks, false));
}

#[test]
fn enhancer_request_is_not_shown_when_the_enhancer_reads_media() {
    for media in ["image", "video", "audio"] {
        let mut inputs = json!({ "prompt": "Describe this in detail." });
        inputs[media] = json!(["4", 0]);
        assert_enhancer_request_rejected(
            vec![
                (
                    "3",
                    json!({ "class_type": "TextGenerate", "inputs": inputs }),
                ),
                (
                    "4",
                    json!({ "class_type": "LoadImage", "inputs": { "image": "input.png" } }),
                ),
            ],
            &format!(
                "a linked {media} input makes the enhancer a captioner; its request is an \
                 instruction about the media, not the prompt the image was made from"
            ),
        );
    }
}

/// The MOSS-Image reference-image shape: the enhancer reads an image, and a
/// switch picks between the enhancer output and `off_branch` for the encoder.
/// Node "7" is the typed request feeding the enhancer's `prompt`.
fn reference_image_enhancer_nodes(
    off_branch: Value,
    extra_media: Option<&str>,
) -> Vec<(&'static str, Value)> {
    let mut enhancer_inputs = json!({ "prompt": ["7", 0], "image": ["8", 0] });
    if let Some(media) = extra_media {
        enhancer_inputs[media] = json!(["8", 0]);
    }
    vec![
        (
            "3",
            json!({ "class_type": "PreviewAny", "inputs": { "source": ["5", 0] } }),
        ),
        (
            "5",
            json!({
                "class_type": "ComfySwitchNode",
                "inputs": { "switch": true, "on_true": ["6", 0], "on_false": off_branch }
            }),
        ),
        (
            "6",
            json!({ "class_type": "TextGenerate", "inputs": enhancer_inputs }),
        ),
        (
            "7",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "a cat" } }),
        ),
        (
            "8",
            json!({ "class_type": "LoadImage", "inputs": { "image": "example.png" } }),
        ),
        (
            "9",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "a cat" } }),
        ),
    ]
}

#[test]
fn enhancer_request_stands_in_when_a_switch_offers_it_as_the_plain_prompt() {
    // A captioner never offers its request as the prompt when it is off. A
    // switch whose other branch is the same request makes it the user's
    // prompt even though the enhancer also reads a reference image.
    let chunks = transform_prompt_chunks(reference_image_enhancer_nodes(json!(["7", 0]), None));
    let (meta, _) = extract_comfyui_metadata_with_diagnostics(&chunks);
    assert_eq!(meta.positive_prompt, "a cat");
    assert!(meta.positive_prompt_before_enhancer);
    assert!(has_generated_prompt_issue(
        &build_comfyui_diagnostics_report(&chunks)
    ));
}

/// `nodes` with node `id` replaced by `node`.
fn with_node(
    mut nodes: Vec<(&'static str, Value)>,
    id: &str,
    node: Value,
) -> Vec<(&'static str, Value)> {
    let slot = nodes
        .iter_mut()
        .find(|(node_id, _)| *node_id == id)
        .expect("node to replace should exist");
    slot.1 = node;
    nodes
}

#[test]
fn enhancer_request_stands_in_whichever_switch_branch_holds_the_enhancer() {
    // The rule is about the switch offering the request when the enhancer is
    // off, not about which branch name the template wires the enhancer to.
    let nodes = with_node(
        reference_image_enhancer_nodes(json!(["7", 0]), None),
        "5",
        json!({
            "class_type": "ComfySwitchNode",
            "inputs": { "switch": false, "on_true": ["7", 0], "on_false": ["6", 0] }
        }),
    );
    let chunks = transform_prompt_chunks(nodes);
    let (meta, _) = extract_comfyui_metadata_with_diagnostics(&chunks);
    assert_eq!(meta.positive_prompt, "a cat");
    assert!(meta.positive_prompt_before_enhancer);
    assert!(has_generated_prompt_issue(
        &build_comfyui_diagnostics_report(&chunks)
    ));
}

#[test]
fn enhancer_request_with_an_image_is_not_shown_for_a_switch_off_the_encoder_path() {
    // Node "5" still offers the request, but the encoder reads the enhancer
    // without passing through it, so it says nothing about what the model
    // was given.
    let nodes = with_node(
        reference_image_enhancer_nodes(json!(["7", 0]), None),
        "3",
        json!({ "class_type": "PreviewAny", "inputs": { "source": ["6", 0] } }),
    );
    assert_enhancer_request_rejected(
        nodes,
        "only a switch on the positive encoder's path shows the request is the prompt; one \
         elsewhere in the graph does not",
    );
}

#[test]
fn enhancer_request_with_an_image_is_not_shown_when_the_switch_offers_other_text() {
    // Node "9" holds the same words in a different node: only the request
    // itself, offered as the plain prompt, shows the enhancer is a prompt
    // enhancer rather than a captioner.
    assert_enhancer_request_rejected(
        reference_image_enhancer_nodes(json!(["9", 0]), None),
        "the switch's other branch is not the enhancer's request, so nothing shows the request \
         is the prompt rather than an instruction about the image",
    );
}

#[test]
fn enhancer_request_with_a_linked_video_is_not_shown_even_behind_a_switch() {
    for media in ["video", "audio"] {
        assert_enhancer_request_rejected(
            reference_image_enhancer_nodes(json!(["7", 0]), Some(media)),
            &format!(
                "only a reference image is accepted behind the switch; a linked {media} input \
                 still makes the enhancer a captioner"
            ),
        );
    }
}

/// The text path of the Krea2 Turbo template: the enhancer reads its own
/// instructions joined with the request (node "19"), the refine switch offers
/// the request as the plain prompt, and the LoRA switch adds a trigger word.
fn krea_template_nodes(
    enhancer_type: &str,
    refine: bool,
    lora: bool,
    trigger_word: &str,
) -> Vec<(&'static str, Value)> {
    vec![
        (
            "3",
            json!({
                "class_type": "ComfySwitchNode",
                "inputs": { "switch": lora, "on_true": ["27", 0], "on_false": ["20", 0] }
            }),
        ),
        (
            "16",
            json!({ "class_type": enhancer_type, "inputs": { "prompt": ["17", 0] } }),
        ),
        (
            "17",
            json!({
                "class_type": "StringConcatenate",
                "inputs": { "string_a": ["18", 0], "string_b": ["19", 0], "delimiter": "" }
            }),
        ),
        (
            "18",
            json!({
                "class_type": "PrimitiveStringMultiline",
                "inputs": { "value": "Rewrite the request as a detailed prompt. " }
            }),
        ),
        (
            "19",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "a cat" } }),
        ),
        (
            "20",
            json!({ "class_type": "PreviewAny", "inputs": { "source": ["21", 0] } }),
        ),
        (
            "21",
            json!({
                "class_type": "ComfySwitchNode",
                "inputs": { "switch": refine, "on_true": ["16", 0], "on_false": ["19", 0] }
            }),
        ),
        (
            "27",
            json!({
                "class_type": "StringConcatenate",
                "inputs": { "string_a": ["20", 0], "string_b": trigger_word, "delimiter": ", " }
            }),
        ),
    ]
}

#[test]
fn krea_template_shows_the_request_with_refine_and_lora_on_or_off() {
    // The refine switch offers the request on its own, which tells it apart
    // from the instructions it is joined with. The prompt reads the same with
    // refine on as with refine off; only the marker differs.
    for enhancer_type in ["TextGenerate", "TextGenerateV2"] {
        for (lora, trigger_word, expected) in [
            (false, "inkwash", "a cat"),
            (true, "inkwash", "a cat, inkwash"),
            (true, "", "a cat"),
        ] {
            for refine in [true, false] {
                let case =
                    format!("{enhancer_type}, refine {refine}, lora {lora} '{trigger_word}'");
                let chunks = transform_prompt_chunks(krea_template_nodes(
                    enhancer_type,
                    refine,
                    lora,
                    trigger_word,
                ));
                let (meta, _) = extract_comfyui_metadata_with_diagnostics(&chunks);
                assert_eq!(meta.positive_prompt, expected, "{case}");
                assert_eq!(meta.positive_prompt_before_enhancer, refine, "{case}");
            }
        }
    }
}

#[test]
fn joined_enhancer_request_is_not_shown_without_a_switch_that_offers_it() {
    for (id, node, why) in [
        (
            "3",
            json!({ "class_type": "PreviewAny", "inputs": { "source": ["16", 0] } }),
            "without the refine switch nothing tells the request from the instructions",
        ),
        (
            "21",
            json!({
                "class_type": "ComfySwitchNode",
                "inputs": { "switch": true, "on_true": ["16", 0], "on_false": "a cat" }
            }),
            "the switch offers the same words from elsewhere, not a part of the enhancer's text",
        ),
    ] {
        assert_enhancer_request_rejected(
            with_node(
                krea_template_nodes("TextGenerateV2", true, false, ""),
                id,
                node,
            ),
            why,
        );
    }
}

#[test]
fn joined_enhancer_request_is_not_shown_when_the_enhancer_reads_an_image() {
    // The SUPIR upscaler joins a captioning instruction with a user hint and
    // offers the hint when captioning is off; the caption is about the image.
    let mut nodes = krea_template_nodes("TextGenerateV2", true, false, "");
    nodes.push((
        "8",
        json!({ "class_type": "LoadImage", "inputs": { "image": "example.png" } }),
    ));
    assert_enhancer_request_rejected(
        with_node(
            nodes,
            "16",
            json!({
                "class_type": "TextGenerateV2",
                "inputs": { "prompt": ["17", 0], "images.image1": ["8", 0] }
            }),
        ),
        "instructions joined with text about a linked image make the enhancer a captioner",
    );
}

#[test]
fn enhancer_request_is_not_shown_when_the_v2_enhancer_reads_media() {
    // TextGenerateV2 names its media inputs in growing groups.
    for media in ["images.image1", "videos.video1", "audios.audio2"] {
        let mut inputs = json!({ "prompt": "Describe this in detail." });
        inputs[media] = json!(["4", 0]);
        assert_enhancer_request_rejected(
            vec![
                (
                    "3",
                    json!({ "class_type": "TextGenerateV2", "inputs": inputs }),
                ),
                (
                    "4",
                    json!({ "class_type": "LoadImage", "inputs": { "image": "input.png" } }),
                ),
            ],
            &format!("a linked {media} input makes the enhancer a captioner"),
        );
    }
}

#[test]
fn enhancer_request_is_not_shown_when_its_output_is_concatenated() {
    assert_enhancer_request_rejected(
        vec![
            (
                "3",
                json!({
                    "class_type": "StringConcatenate",
                    "inputs": {
                        "string_a": ["4", 0],
                        "string_b": "masterpiece",
                        "delimiter": ", "
                    }
                }),
            ),
            (
                "4",
                json!({ "class_type": "TextGenerate", "inputs": { "prompt": "a cat" } }),
            ),
        ],
        "the encoder saw generated text plus a suffix; the request alone would misstate it",
    );
}

#[test]
fn enhancer_request_is_not_shown_when_its_output_is_replaced() {
    assert_enhancer_request_rejected(
        vec![
            (
                "3",
                json!({
                    "class_type": "StringReplace",
                    "inputs": { "string": ["4", 0], "find": "cat", "replace": "dog" }
                }),
            ),
            (
                "4",
                json!({ "class_type": "TextGenerate", "inputs": { "prompt": "a cat" } }),
            ),
        ],
        "the encoder saw edited generated text; the request alone would misstate it",
    );
}

#[test]
fn enhancer_request_is_not_shown_when_the_request_is_itself_computed() {
    assert_enhancer_request_rejected(
        vec![
            (
                "3",
                json!({ "class_type": "TextGenerate", "inputs": { "prompt": ["4", 0] } }),
            ),
            (
                "4",
                json!({
                    "class_type": "StringConcatenate",
                    "inputs": { "string_a": "a cat", "string_b": "sunset", "delimiter": ", " }
                }),
            ),
        ],
        "only text the user typed counts as their request; a built string is not",
    );
}

#[test]
fn string_concatenate_with_enhancer_side_keeps_empty_prompt() {
    // Same stale-link case as
    // string_concatenate_preserves_empty_sides_but_not_stale_link_fallbacks,
    // with the enhancer node: concatenation still blocks the request.
    let nodes = vec![
        (
            "3",
            json!({
                "class_type": "StringConcatenate",
                "widgets_values": ["stale", "literal", ", "],
                "_resolved_inputs": { "string_a": "4" }
            }),
        ),
        (
            "4",
            json!({ "class_type": "TextGenerate", "inputs": { "prompt": "instruction" } }),
        ),
    ];
    let (meta, diagnostics) = extract_transform_prompt(nodes.clone());
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
    assert!(!meta.positive_prompt_before_enhancer);
    assert_enhancer_request_rejected(
        nodes,
        "the encoder saw the enhancer output joined with other text; the request alone would \
         misstate it",
    );
}

#[test]
fn custom_combo_workflow_outputs_selected_value_and_validated_index() {
    let (meta, diagnostics) = extract_workflow_transform_prompt(
        vec![
            json!({
                "id": 3,
                "type": "StringConcatenate",
                "inputs": [
                    { "name": "string_a", "type": "STRING", "link": 6 },
                    { "name": "string_b", "type": "STRING", "link": 7 }
                ],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
                "widgets_values": ["", "", ":"]
            }),
            json!({
                "id": 4,
                "type": "CustomCombo",
                "inputs": [],
                "outputs": [
                    { "name": "STRING", "type": "STRING", "links": [6] },
                    { "name": "INDEX", "type": "INT", "links": [7] }
                ],
                "widgets_values": [
                    "Image Editing",
                    3,
                    "Default",
                    "Text to Image",
                    "Text to Video",
                    "Image Editing",
                    "Subject to Image"
                ]
            }),
        ],
        vec![
            json!([6, 4, 0, 3, 0, "STRING"]),
            json!([7, 4, 1, 3, 1, "STRING"]),
        ],
    );

    assert_eq!(meta.positive_prompt, "Image Editing:3");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn custom_combo_connected_choice_overrides_stale_widgets() {
    let (meta, _) = extract_transform_prompt(vec![
        (
            "3",
            json!({
                "class_type": "StringConcatenate",
                "inputs": {
                    "string_a": ["4", 0],
                    "string_b": ["4", 1],
                    "delimiter": ":"
                }
            }),
        ),
        (
            "4",
            json!({
                "class_type": "CustomCombo",
                "inputs": { "choice": ["5", 0] },
                "widgets_values": ["Default", 0, "Default", "Image Editing"]
            }),
        ),
        (
            "5",
            json!({
                "class_type": "PrimitiveStringMultiline",
                "inputs": { "value": "Image Editing" }
            }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "Image Editing:1");
}

#[test]
fn custom_combo_direct_api_choice_has_only_a_primary_output() {
    let (meta, _) = extract_transform_prompt(vec![(
        "3",
        json!({ "class_type": "CustomCombo", "inputs": { "choice": "Direct Choice" } }),
    )]);
    assert_eq!(meta.positive_prompt, "Direct Choice");

    let (meta, diagnostics) = extract_transform_prompt(vec![
        (
            "3",
            json!({ "class_type": "PreviewAny", "inputs": { "source": ["4", 1] } }),
        ),
        (
            "4",
            json!({ "class_type": "CustomCombo", "inputs": { "choice": "Direct Choice" } }),
        ),
    ]);
    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn custom_combo_rejects_unavailable_or_inconsistent_outputs() {
    let oversized = "x".repeat(64 * 1024 + 1);
    let cases = [
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 2] } },
            "4": { "class_type": "CustomCombo", "widgets_values": ["A", 0, "A"] }
        }),
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 0] } },
            "4": {
                "class_type": "CustomCombo",
                "inputs": { "choice": ["99", 0] },
                "widgets_values": ["stale", 0, "stale"]
            }
        }),
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 1] } },
            "4": { "class_type": "CustomCombo", "widgets_values": ["B", 0, "A", "B"] }
        }),
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 1] } },
            "4": { "class_type": "CustomCombo", "widgets_values": ["A", 5, "A"] }
        }),
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 1] } },
            "4": {
                "class_type": "CustomCombo",
                "inputs": { "choice": ["5", 0] },
                "widgets_values": ["stale", 0, "A", "A"]
            },
            "5": { "class_type": "PrimitiveStringMultiline", "inputs": { "value": "A" } }
        }),
        json!({
            "3": { "class_type": "PreviewAny", "inputs": { "source": ["4", 0] } },
            "4": { "class_type": "CustomCombo", "inputs": { "choice": ["4", 0] } }
        }),
        json!({
            "3": { "class_type": "CustomCombo", "inputs": { "choice": oversized } }
        }),
    ];

    for case in cases {
        let nodes = case
            .as_object()
            .expect("case should be an object")
            .iter()
            .map(|(id, node)| (id.as_str(), node.clone()))
            .collect();
        let (meta, diagnostics) = extract_transform_prompt(nodes);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn transform_cycles_through_preview_or_selected_switch_branch_return_no_prompt() {
    let cases = [
        vec![
            (
                "3",
                json!({
                    "class_type": "StringReplace",
                    "inputs": { "string": ["4", 0], "find": "a", "replace": "b" }
                }),
            ),
            (
                "4",
                json!({ "class_type": "PreviewAny", "inputs": { "source": ["3", 0] } }),
            ),
        ],
        vec![
            (
                "3",
                json!({
                    "class_type": "StringReplace",
                    "inputs": { "string": ["4", 0], "find": "a", "replace": "b" }
                }),
            ),
            (
                "4",
                json!({
                    "class_type": "ComfySwitchNode",
                    "inputs": {
                        "on_false": ["3", 0],
                        "on_true": ["5", 0],
                        "switch": false
                    }
                }),
            ),
            (
                "5",
                json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "unused" } }),
            ),
        ],
    ];

    for nodes in cases {
        let (meta, diagnostics) = extract_transform_prompt(nodes);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn unresolved_workflow_transform_links_do_not_reopen_stale_widgets() {
    let transforms = [
        json!({
            "id": 3,
            "type": "StringReplace",
            "inputs": [
                { "name": "string", "type": "STRING", "link": 123 },
                { "name": "find", "type": "STRING", "link": null },
                { "name": "replace", "type": "STRING", "link": null }
            ],
            "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
            "widgets_values": ["stale prompt", "prompt", "result"]
        }),
        json!({
            "id": 3,
            "type": "RegexExtract",
            "inputs": [
                { "name": "string", "type": "STRING", "link": 123 },
                { "name": "regex_pattern", "type": "STRING", "link": null }
            ],
            "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
            "widgets_values": ["stale prompt", "(stale prompt)", "First Group", false, false, false, 1]
        }),
        json!({
            "id": 3,
            "type": "StringConcatenate",
            "inputs": [
                { "name": "string_a", "type": "STRING", "link": 123 },
                { "name": "string_b", "type": "STRING", "link": null },
                { "name": "delimiter", "type": "STRING", "link": null }
            ],
            "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
            "widgets_values": ["stale", "prompt", " "]
        }),
    ];

    for transform in transforms {
        let (meta, diagnostics) = extract_workflow_transform_prompt(vec![transform], vec![]);
        assert_eq!(meta.positive_prompt, "");
        assert_eq!(
            diagnostics
                .field_sources
                .get(&ComfyMetadataField::PositivePrompt),
            None
        );
    }
}

#[test]
fn workflow_transform_operands_preserve_short_and_empty_string_primitives() {
    let (meta, _) = extract_workflow_transform_prompt(
        vec![
            json!({
                "id": 3,
                "type": "StringReplace",
                "inputs": [
                    { "name": "string", "type": "STRING", "link": 10 },
                    { "name": "find", "type": "STRING", "link": 11 },
                    { "name": "replace", "type": "STRING", "link": 12 }
                ],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
                "widgets_values": ["stale", "stale", "stale"]
            }),
            json!({
                "id": 4,
                "type": "PrimitiveStringMultiline",
                "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [10] }],
                "widgets_values": ["aba"]
            }),
            json!({
                "id": 5,
                "type": "PrimitiveStringMultiline",
                "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [11] }],
                "widgets_values": ["a"]
            }),
            json!({
                "id": 6,
                "type": "PrimitiveStringMultiline",
                "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [12] }],
                "widgets_values": [""]
            }),
        ],
        vec![
            json!([10, 4, 0, 3, 0, "STRING"]),
            json!([11, 5, 0, 3, 1, "STRING"]),
            json!([12, 6, 0, 3, 2, "STRING"]),
        ],
    );
    assert_eq!(meta.positive_prompt, "b");

    let (meta, _) = extract_workflow_transform_prompt(
        vec![
            json!({
                "id": 3,
                "type": "RegexExtract",
                "inputs": [
                    { "name": "string", "type": "STRING", "link": 10 },
                    { "name": "regex_pattern", "type": "STRING", "link": 11 }
                ],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
                "widgets_values": ["stale", "stale", "First Group", false, false, false, 1]
            }),
            json!({
                "id": 4,
                "type": "PrimitiveStringMultiline",
                "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [10] }],
                "widgets_values": ["x"]
            }),
            json!({
                "id": 5,
                "type": "PrimitiveStringMultiline",
                "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                "outputs": [{ "name": "STRING", "type": "STRING", "links": [11] }],
                "widgets_values": ["(.)"]
            }),
        ],
        vec![
            json!([10, 4, 0, 3, 0, "STRING"]),
            json!([11, 5, 0, 3, 1, "STRING"]),
        ],
    );
    assert_eq!(meta.positive_prompt, "x");

    for (left, right) in [("", "kept"), ("kept", "")] {
        let (meta, _) = extract_workflow_transform_prompt(
            vec![
                json!({
                    "id": 3,
                    "type": "StringConcatenate",
                    "inputs": [
                        { "name": "string_a", "type": "STRING", "link": 10 },
                        { "name": "string_b", "type": "STRING", "link": 11 },
                        { "name": "delimiter", "type": "STRING", "link": null }
                    ],
                    "outputs": [{ "name": "STRING", "type": "STRING", "links": [2] }],
                    "widgets_values": ["stale", "stale", ", "]
                }),
                json!({
                    "id": 4,
                    "type": "PrimitiveStringMultiline",
                    "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                    "outputs": [{ "name": "STRING", "type": "STRING", "links": [10] }],
                    "widgets_values": [left]
                }),
                json!({
                    "id": 5,
                    "type": "PrimitiveStringMultiline",
                    "inputs": [{ "name": "value", "type": "STRING", "link": null }],
                    "outputs": [{ "name": "STRING", "type": "STRING", "links": [11] }],
                    "widgets_values": [right]
                }),
            ],
            vec![
                json!([10, 4, 0, 3, 0, "STRING"]),
                json!([11, 5, 0, 3, 1, "STRING"]),
            ],
        );
        assert_eq!(meta.positive_prompt, "kept");
    }
}

#[test]
fn boogu_edit_api_prompt_is_positive_only_and_link_authoritative() {
    let (meta, _) = extract_custom_conditioning_prompt(vec![(
        "2",
        json!({
            "class_type": "TextEncodeBooguEdit",
            "inputs": { "prompt": "direct edit prompt" }
        }),
    )]);
    assert_eq!(meta.positive_prompt, "direct edit prompt");
    assert_eq!(meta.negative_prompt, "");

    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "TextEncodeBooguEdit",
                "widgets_values": ["stale widget prompt", ""],
                "inputs": { "prompt": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "linked edit prompt" } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "linked edit prompt");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::NegativePrompt),
        None
    );

    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![(
        "2",
        json!({
            "class_type": "TextEncodeBooguEdit",
            "widgets_values": ["stale widget prompt", ""],
            "inputs": { "prompt": ["99", 0] }
        }),
    )]);
    assert_eq!(meta.positive_prompt, "");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn boogu_edit_workflow_prompt_uses_unlinked_widget_and_rejects_stale_links() {
    let boogu = |prompt_link| {
        json!({
            "id": 2,
            "type": "TextEncodeBooguEdit",
            "inputs": [{ "name": "prompt", "type": "STRING", "link": prompt_link }],
            "outputs": [
                { "name": "positive", "type": "CONDITIONING", "links": [2] },
                { "name": "negative", "type": "CONDITIONING", "links": [3] }
            ],
            "widgets_values": ["workflow edit prompt", ""]
        })
    };

    let (meta, _) = extract_workflow_boogu_prompt(boogu(None), vec![], vec![]);
    assert_eq!(meta.positive_prompt, "workflow edit prompt");
    assert_eq!(meta.negative_prompt, "");

    let (meta, _) = extract_workflow_boogu_prompt(
        boogu(Some(10)),
        vec![json!({
            "id": 3,
            "type": "PrimitiveStringMultiline",
            "inputs": [{ "name": "value", "type": "STRING", "link": null }],
            "outputs": [{ "name": "STRING", "type": "STRING", "links": [10] }],
            "widgets_values": ["linked workflow prompt"]
        })],
        vec![json!([10, 3, 0, 2, 0, "STRING"])],
    );
    assert_eq!(meta.positive_prompt, "linked workflow prompt");

    let (meta, diagnostics) = extract_workflow_boogu_prompt(boogu(Some(99)), vec![], vec![]);
    assert_eq!(meta.positive_prompt, "");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn boogu_edit_prompt_socket_stays_link_authoritative_for_ordinary_ksampler() {
    // Boogu's prompt socket owns its link semantics even though ordinary KSampler
    // keeps best-effort widget recovery for generic text encoders.
    let workflow = r#"{
        "nodes": [
            { "id": 1, "type": "UNETLoader", "widgets_values": ["model.safetensors"] },
            {
                "id": 2,
                "type": "TextEncodeBooguEdit",
                "inputs": [{"name":"prompt","link":99}],
                "widgets_values": ["stale edit prompt", ""]
            },
            {
                "id": 3,
                "type": "KSampler",
                "inputs": [{"name":"model","link":1},{"name":"positive","link":2}],
                "widgets_values": [42,"fixed",20,5.5,"euler","normal",1]
            },
            { "id": 4, "type": "VAEDecode", "inputs": [{"name":"samples","link":3}] },
            { "id": 5, "type": "SaveImage", "inputs": [{"name":"images","link":4}] }
        ],
        "links": [
            [1,1,0,3,0,"MODEL"], [2,2,0,3,1,"CONDITIONING"],
            [3,3,0,4,0,"LATENT"], [4,4,0,5,0,"IMAGE"]
        ]
    }"#;
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn bernini_conditioning_follows_only_selected_literal_prompt_inputs() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "BerniniConditioning",
                "inputs": {
                    "positive": ["3", 0],
                    "negative": ["4", 0],
                    "source_video": ["5", 0],
                    "reference_images.reference_image_0": ["6", 0],
                    "width": 1024,
                    "height": 1024
                }
            }),
        ),
        (
            "3",
            json!({ "class_type": "CLIPTextEncode", "inputs": { "text": ["7", 0] } }),
        ),
        (
            "4",
            json!({ "class_type": "CLIPTextEncode", "inputs": { "text": "literal negative" } }),
        ),
        (
            "5",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "image input is not a prompt" } }),
        ),
        (
            "6",
            json!({ "class_type": "PrimitiveStringMultiline", "inputs": { "value": "reference input is not a prompt" } }),
        ),
        (
            "7",
            json!({
                "class_type": "StringConcatenate",
                "inputs": { "string_a": ["8", 0], "string_b": "!", "delimiter": "" }
            }),
        ),
        (
            "8",
            json!({
                "class_type": "StringReplace",
                "inputs": { "string": "make it day", "find": "day", "replace": "night" }
            }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "make it night!");
    assert_eq!(meta.negative_prompt, "literal negative");
    for field in [
        ComfyMetadataField::PositivePrompt,
        ComfyMetadataField::NegativePrompt,
    ] {
        assert_eq!(
            diagnostics.field_sources.get(&field),
            Some(&ComfyParseLayer::SamplerTraversal)
        );
    }
}

#[test]
fn bernini_unresolved_or_zeroed_conditioning_blocks_disconnected_fallbacks() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "0",
            json!({
                "class_type": "CLIPTextEncode",
                "_meta": { "title": "Positive Prompt" },
                "inputs": { "text": "disconnected stale prompt" }
            }),
        ),
        (
            "2",
            json!({
                "class_type": "BerniniConditioning",
                "inputs": {
                    "positive": ["99", 0],
                    "negative": ["3", 0],
                    "source_video": ["0", 0]
                }
            }),
        ),
        (
            "3",
            json!({ "class_type": "ConditioningZeroOut", "inputs": { "conditioning": ["0", 0] } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::NegativePrompt),
        None
    );
}

#[test]
fn bernini_missing_selected_input_never_uses_wireless_prompt_fallback() {
    let prompt = r#"{
        "0": {
            "class_type": "CLIPTextEncode",
            "_meta": { "title": "Positive Prompt" },
            "inputs": { "text": "disconnected wireless prompt" }
        },
        "2": { "class_type": "BerniniConditioning", "inputs": {} },
        "3": {
            "class_type": "KSampler",
            "inputs": { "positive": ["2", 0] }
        }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);
    let graph = super::super::graph::ComfyGraph::from_chunks(&chunks);

    let positive =
        super::super::conditioning::find_reachable_prompts(&graph, "3", "positive", false);

    assert_eq!(positive, "");
}

#[test]
fn mixed_direct_and_bernini_branches_deduplicate_prompts_in_first_seen_order() {
    let prompt = r#"{
        "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "A" } },
        "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "B" } },
        "3": { "class_type": "BerniniConditioning", "inputs": { "positive": ["1", 0] } },
        "4": {
            "class_type": "ConditioningCombine",
            "inputs": { "conditioning_1": ["2", 0], "conditioning_2": ["3", 0] }
        },
        "5": {
            "class_type": "ConditioningCombine",
            "inputs": { "conditioning_1": ["1", 0], "conditioning_2": ["4", 0] }
        },
        "6": { "class_type": "KSampler", "inputs": { "positive": ["5", 0] } }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);
    let graph = super::super::graph::ComfyGraph::from_chunks(&chunks);

    let positive =
        super::super::conditioning::find_reachable_prompts(&graph, "6", "positive", false);

    // Node 1 is reachable directly and through Bernini's strict branch, with B between them.
    assert_eq!(positive, "A, B");
}

#[test]
fn bernini_keeps_upstream_text_links_strict_for_ordinary_ksampler() {
    // Bernini owns strict prompt semantics even when its consumer keeps ordinary
    // KSampler's best-effort behavior for generic CLIP encoders.
    let workflow = r#"{
        "nodes": [
            { "id": 1, "type": "UNETLoader", "widgets_values": ["model.safetensors"] },
            {
                "id": 2,
                "type": "BerniniConditioning",
                "inputs": [{ "name": "positive", "link": 2 }]
            },
            {
                "id": 3,
                "type": "CLIPTextEncode",
                "inputs": [{ "name": "text", "link": 99 }],
                "widgets_values": ["stale Bernini prompt"]
            },
            {
                "id": 4,
                "type": "KSampler",
                "inputs": [{ "name": "model", "link": 1 }, { "name": "positive", "link": 3 }],
                "widgets_values": [42, "fixed", 20, 5.5, "euler", "normal", 1.0]
            },
            { "id": 5, "type": "VAEDecode", "inputs": [{ "name": "samples", "link": 4 }] },
            { "id": 6, "type": "SaveImage", "inputs": [{ "name": "images", "link": 5 }] }
        ],
        "links": [
            [1, 1, 0, 4, 0, "MODEL"],
            [2, 3, 0, 2, 0, "CONDITIONING"],
            [3, 2, 0, 4, 1, "CONDITIONING"],
            [4, 4, 0, 5, 0, "LATENT"],
            [5, 5, 0, 6, 0, "IMAGE"]
        ]
    }"#;
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn dual_cfg_cond1_uses_positive_custom_conditioning_semantics() {
    let prompt = r#"{
        "2": {
            "class_type": "TextEncodeBooguEdit",
            "inputs": { "prompt": "edit through cond1" }
        },
        "5": {
            "class_type": "DualCFGGuider",
            "inputs": { "cond1": ["2", 0] }
        }
    }"#;
    let chunks = HashMap::from([("prompt".to_string(), prompt.to_string())]);
    let graph = super::super::graph::ComfyGraph::from_chunks(&chunks);

    let positive = super::super::conditioning::find_reachable_prompts(&graph, "5", "cond1", false);

    assert_eq!(positive, "edit through cond1");
}

#[test]
fn sampler_custom_advanced_bernini_cond1_keeps_strict_upstream_context() {
    let workflow = r#"{
        "nodes": [
            { "id": 1, "type": "UNETLoader", "widgets_values": ["model.safetensors"] },
            {
                "id": 2,
                "type": "BerniniConditioning",
                "inputs": [{ "name": "positive", "link": 2 }]
            },
            {
                "id": 3,
                "type": "CLIPTextEncode",
                "inputs": [{ "name": "text", "link": 99 }],
                "widgets_values": ["stale Bernini guider prompt"]
            },
            { "id": 4, "type": "CLIPTextEncode", "widgets_values": ["negative"] },
            {
                "id": 5,
                "type": "DualCFGGuider",
                "inputs": [
                    { "name": "model", "link": 1 },
                    { "name": "cond1", "link": 3 },
                    { "name": "negative", "link": 4 }
                ],
                "widgets_values": [1.0, 2.0, "regular"]
            },
            { "id": 6, "type": "RandomNoise", "widgets_values": [42] },
            { "id": 7, "type": "KSamplerSelect", "widgets_values": ["euler"] },
            { "id": 8, "type": "BasicScheduler", "widgets_values": ["simple", 4, 1.0] },
            { "id": 9, "type": "EmptyLatentImage", "widgets_values": [1024, 1024, 1] },
            {
                "id": 10,
                "type": "SamplerCustomAdvanced",
                "inputs": [
                    { "name": "noise", "link": 6 },
                    { "name": "guider", "link": 5 },
                    { "name": "sampler", "link": 7 },
                    { "name": "sigmas", "link": 8 },
                    { "name": "latent_image", "link": 9 }
                ]
            },
            { "id": 11, "type": "VAEDecode", "inputs": [{ "name": "samples", "link": 10 }] },
            { "id": 12, "type": "SaveImage", "inputs": [{ "name": "images", "link": 11 }] }
        ],
        "links": [
            [1, 1, 0, 5, 0, "MODEL"],
            [2, 3, 0, 2, 0, "CONDITIONING"],
            [3, 2, 0, 5, 1, "CONDITIONING"],
            [4, 4, 0, 5, 2, "CONDITIONING"],
            [5, 5, 0, 10, 1, "GUIDER"],
            [6, 6, 0, 10, 0, "NOISE"],
            [7, 7, 0, 10, 2, "SAMPLER"],
            [8, 8, 0, 10, 3, "SIGMAS"],
            [9, 9, 0, 10, 4, "LATENT"],
            [10, 10, 0, 11, 0, "LATENT"],
            [11, 11, 0, 12, 0, "IMAGE"]
        ]
    }"#;
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(meta.negative_prompt, "negative");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn custom_conditioning_prompt_reroutes_reach_connected_literals() {
    let (meta, _) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "TextEncodeBooguEdit",
                "inputs": { "prompt": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({ "class_type": "Reroute", "inputs": { "input": ["4", 0] } }),
        ),
        (
            "4",
            json!({
                "class_type": "PrimitiveStringMultiline",
                "inputs": { "value": "routed Boogu prompt" }
            }),
        ),
    ]);
    assert_eq!(meta.positive_prompt, "routed Boogu prompt");

    let (meta, _) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "BerniniConditioning",
                "inputs": { "positive": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({ "class_type": "CLIPTextEncode", "inputs": { "text": ["4", 0] } }),
        ),
        (
            "4",
            json!({ "class_type": "Reroute", "inputs": { "value": ["5", 0] } }),
        ),
        (
            "5",
            json!({
                "class_type": "PrimitiveStringMultiline",
                "inputs": { "value": "routed Bernini prompt" }
            }),
        ),
    ]);
    assert_eq!(meta.positive_prompt, "routed Bernini prompt");
}

#[test]
fn boogu_unresolved_prompt_reroute_remains_authoritative() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "TextEncodeBooguEdit",
                "widgets_values": ["stale Boogu prompt", ""],
                "inputs": { "prompt": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({ "class_type": "Reroute", "inputs": { "": ["99", 0] } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}

#[test]
fn bernini_prompt_reroute_cycle_remains_authoritative() {
    let (meta, diagnostics) = extract_custom_conditioning_prompt(vec![
        (
            "2",
            json!({
                "class_type": "BerniniConditioning",
                "inputs": { "positive": ["3", 0] }
            }),
        ),
        (
            "3",
            json!({
                "class_type": "CLIPTextEncode",
                "widgets_values": ["stale Bernini prompt"],
                "inputs": { "text": ["4", 0] }
            }),
        ),
        (
            "4",
            json!({ "class_type": "Reroute", "inputs": { "any": ["5", 0] } }),
        ),
        (
            "5",
            json!({ "class_type": "Reroute", "inputs": { "input": ["4", 0] } }),
        ),
    ]);

    assert_eq!(meta.positive_prompt, "");
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::PositivePrompt),
        None
    );
}
