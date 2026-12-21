use super::super::diagnostics::{ComfyMetadataField, ComfyParseLayer};
use super::super::graph::{get_input_connection, ComfyGraph, InputConnection};
use super::super::workflow_normalizer::{
    normalize_workflow, normalize_workflow_with_test_limits, normalized_node_ids,
};
use crate::metadata::comfyui::extract_comfyui_metadata_with_diagnostics;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const KREA_FIXTURE: &str =
    include_str!("fixtures/real_world/krea2_turbo_official_template.chunks.json");

fn chunks_from_workflow(workflow: Value) -> HashMap<String, String> {
    HashMap::from([("workflow".to_string(), workflow.to_string())])
}

fn basic_definition(id: &str, model: &str, seed: i64) -> Value {
    json!({
        "id": id,
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [{ "name": "seed", "type": "INT" }],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [
            {
                "id": 1,
                "type": "CheckpointLoaderSimple",
                "inputs": [],
                "widgets_values": [format!("{model}.safetensors")]
            },
            {
                "id": 2,
                "type": "CLIPTextEncode",
                "inputs": [],
                "widgets_values": ["subgraph positive"]
            },
            {
                "id": 3,
                "type": "CLIPTextEncode",
                "inputs": [],
                "widgets_values": ["subgraph negative"]
            },
            {
                "id": 4,
                "type": "KSampler",
                "inputs": [
                    { "name": "model", "type": "MODEL", "link": 1 },
                    { "name": "positive", "type": "CONDITIONING", "link": 2 },
                    { "name": "negative", "type": "CONDITIONING", "link": 3 },
                    { "name": "latent_image", "type": "LATENT", "link": null },
                    { "name": "seed", "type": "INT", "widget": { "name": "seed" }, "link": 4 }
                ],
                "widgets_values": [seed, "fixed", 8, 1.0, "euler", "simple", 1.0]
            },
            {
                "id": 5,
                "type": "VAEDecode",
                "inputs": [{ "name": "samples", "type": "LATENT", "link": 5 }],
                "widgets_values": []
            }
        ],
        "links": [
            { "id": 1, "origin_id": 1, "origin_slot": 0, "target_id": 4, "target_slot": 0, "type": "MODEL" },
            { "id": 2, "origin_id": 2, "origin_slot": 0, "target_id": 4, "target_slot": 1, "type": "CONDITIONING" },
            { "id": 3, "origin_id": 3, "origin_slot": 0, "target_id": 4, "target_slot": 2, "type": "CONDITIONING" },
            { "id": 4, "origin_id": -10, "origin_slot": 0, "target_id": 4, "target_slot": 4, "type": "INT" },
            { "id": 5, "origin_id": 4, "origin_slot": 0, "target_id": 5, "target_slot": 0, "type": "LATENT" },
            { "id": 6, "origin_id": 5, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "IMAGE" }
        ]
    })
}

fn instance(id: i64, definition: &str, seed_override: Option<i64>, mode: i64) -> Value {
    json!({
        "id": id,
        "type": definition,
        "mode": mode,
        "inputs": [
            { "name": "seed", "type": "INT", "widget": { "name": "seed" }, "link": null }
        ],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [] }],
        "properties": { "proxyWidgets": [["4", "seed"]] },
        "widgets_values": seed_override.into_iter().collect::<Vec<_>>()
    })
}

fn save_node(id: i64, link: i64) -> Value {
    json!({
        "id": id,
        "type": "SaveImage",
        "mode": 0,
        "inputs": [{ "name": "images", "type": "IMAGE", "link": link }],
        "outputs": [],
        "widgets_values": ["subgraph"]
    })
}

fn single_instance_workflow(seed_override: Option<i64>, external_seed: Option<i64>) -> Value {
    let mut nodes = vec![instance(30, "basic", seed_override, 0), save_node(40, 1)];
    let mut links = vec![json!([1, 30, 0, 40, 0, "IMAGE"])];
    if let Some(seed) = external_seed {
        nodes.push(json!({
            "id": 20,
            "type": "PrimitiveInt",
            "inputs": [],
            "outputs": [{ "name": "INT", "type": "INT", "links": [2] }],
            "widgets_values": [seed]
        }));
        nodes[0]["inputs"][0]["link"] = json!(2);
        links.push(json!([2, 20, 0, 30, 0, "INT"]));
    }

    json!({
        "nodes": nodes,
        "links": links,
        "definitions": { "subgraphs": [basic_definition("basic", "subgraph-model", 11)] },
        "version": 0.4
    })
}

fn assert_traversal_source(
    diagnostics: &super::super::diagnostics::ComfyParseDiagnostics,
    field: ComfyMetadataField,
) {
    assert_eq!(
        diagnostics.field_sources.get(&field),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn workflow_only_subgraph_resource_source_uses_namespaced_loader_id() {
    let definition = json!({
        "id": "lora_subgraph",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [
            {
                "id": 1,
                "type": "UNETLoader",
                "inputs": [],
                "widgets_values": ["resource-model.safetensors", "default"]
            },
            {
                "id": 2,
                "type": "LoraLoaderModelOnly",
                "inputs": [{ "name": "model", "type": "MODEL", "link": 1 }],
                "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [2] }],
                "widgets_values": ["subgraph-style.safetensors", 1.0]
            },
            {
                "id": 3,
                "type": "CLIPTextEncode",
                "inputs": [],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [3] }],
                "widgets_values": ["subgraph resource prompt"]
            },
            {
                "id": 4,
                "type": "KSampler",
                "inputs": [
                    { "name": "model", "type": "MODEL", "link": 2 },
                    { "name": "positive", "type": "CONDITIONING", "link": 3 }
                ],
                "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [4] }],
                "widgets_values": [7, "fixed", 4, 1.0, "euler", "simple", 1.0]
            },
            {
                "id": 5,
                "type": "VAEDecode",
                "inputs": [{ "name": "samples", "type": "LATENT", "link": 4 }],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [5] }],
                "widgets_values": []
            }
        ],
        "links": [
            { "id": 1, "origin_id": 1, "origin_slot": 0, "target_id": 2, "target_slot": 0, "type": "MODEL" },
            { "id": 2, "origin_id": 2, "origin_slot": 0, "target_id": 4, "target_slot": 0, "type": "MODEL" },
            { "id": 3, "origin_id": 3, "origin_slot": 0, "target_id": 4, "target_slot": 1, "type": "CONDITIONING" },
            { "id": 4, "origin_id": 4, "origin_slot": 0, "target_id": 5, "target_slot": 0, "type": "LATENT" },
            { "id": 5, "origin_id": 5, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "IMAGE" }
        ]
    });
    let workflow = json!({
        "nodes": [
            {
                "id": 30,
                "type": "lora_subgraph",
                "mode": 0,
                "inputs": [],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [1] }],
                "widgets_values": []
            },
            save_node(40, 1)
        ],
        "links": [[1, 30, 0, 40, 0, "IMAGE"]],
        "definitions": { "subgraphs": [definition] },
        "version": 0.4
    });

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_eq!(meta.loras, ["subgraph_style"]);
    let source = diagnostics
        .resource_sources
        .get(&ComfyMetadataField::Loras)
        .and_then(|resources| resources.get("subgraph_style"))
        .expect("namespaced LoRA provenance");
    assert_eq!(source.layer, ComfyParseLayer::SamplerTraversal);
    assert_eq!(source.node_ids, ["30:2"]);
}

#[test]
fn krea_workflow_only_expands_official_subgraph_metadata() {
    let raw: HashMap<String, Value> =
        serde_json::from_str(KREA_FIXTURE).expect("Krea chunk fixture");
    let workflow = raw
        .get("workflow")
        .and_then(Value::as_str)
        .expect("Krea workflow chunk");
    let workflow_json: Value = serde_json::from_str(workflow).expect("Krea workflow JSON");
    let expected_prompt = workflow_json["definitions"]["subgraphs"][0]["nodes"]
        .as_array()
        .and_then(|nodes| nodes.iter().find(|node| node["id"] == 19))
        .and_then(|node| node["widgets_values"][0].as_str())
        .expect("Krea user prompt")
        .to_string();
    let chunks = HashMap::from([("workflow".to_string(), workflow.to_string())]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);
    let normalized_ids = normalized_node_ids(&workflow_json);

    assert_eq!(meta.model, "krea2_turbo_fp8_scaled");
    assert_eq!(meta.seed, Some(123_456_789_012_345));
    assert_eq!(meta.steps, 8);
    assert_eq!(meta.cfg, 1.0);
    assert_eq!(meta.sampler, "euler (simple)");
    assert_eq!(meta.positive_prompt, expected_prompt);
    assert_eq!(meta.negative_prompt, "");
    assert_eq!(meta.workflow_json.as_deref(), Some(workflow));
    assert!(meta.has_workflow_hint);
    assert!(normalized_ids.len() > 5);
    assert!(normalized_ids.contains("30:3"));
    assert!(normalized_ids.contains("30:19"));
    assert!(normalized_ids.contains("29"));
    assert!(!normalized_ids.contains("30"));
    assert_eq!(diagnostics.graph_node_count, normalized_ids.len());
    for field in [
        ComfyMetadataField::Model,
        ComfyMetadataField::Seed,
        ComfyMetadataField::Steps,
        ComfyMetadataField::Cfg,
        ComfyMetadataField::Sampler,
        ComfyMetadataField::PositivePrompt,
    ] {
        assert_traversal_source(&diagnostics, field);
        let source_ids = diagnostics
            .field_source_node_ids
            .get(&field)
            .unwrap_or_else(|| panic!("workflow-only {field:?} should expose source nodes"));
        assert!(
            source_ids.iter().all(|node_id| normalized_ids.contains(node_id)),
            "workflow-only {field:?} source IDs must resolve in the normalized graph: {source_ids:?}"
        );
    }
    assert!(
        diagnostics
            .field_source_node_ids
            .values()
            .flatten()
            .any(|node_id| node_id.contains(':')),
        "expanded subgraph provenance should retain namespaced node IDs"
    );
    assert_eq!(
        diagnostics
            .field_sources
            .get(&ComfyMetadataField::WorkflowJson),
        Some(&ComfyParseLayer::WorkflowChunk)
    );
}

#[test]
fn subgraph_inputs_use_defaults_then_proxy_then_external_link() {
    for (workflow, expected_seed) in [
        (single_instance_workflow(None, None), 11),
        (single_instance_workflow(Some(77), None), 77),
        (single_instance_workflow(Some(77), Some(99)), 99),
    ] {
        let (meta, diagnostics) =
            extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
        assert_eq!(meta.model, "subgraph_model");
        assert_eq!(meta.seed, Some(expected_seed));
        assert_traversal_source(&diagnostics, ComfyMetadataField::Seed);
    }
}

#[test]
fn singleton_object_definition_output_reaches_saved_output() {
    let mut workflow = single_instance_workflow(None, None);
    let mut output = workflow["definitions"]["subgraphs"][0]["outputs"][0].clone();
    output["linkIds"] = json!([6]);
    workflow["definitions"]["subgraphs"][0]["outputs"] = output;
    workflow["definitions"]["subgraphs"][0]["links"][5]["target_slot"] = json!(-1);

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_eq!(meta.model, "subgraph_model");
    assert_eq!(meta.seed, Some(11));
    assert_eq!(diagnostics.selected_output_candidate_count, 1);
    assert_eq!(diagnostics.unique_output_root_sampler_count, 1);
    assert_traversal_source(&diagnostics, ComfyMetadataField::Model);
}

#[test]
fn subgraph_inputs_without_proxy_widgets_use_definition_input_order() {
    for (seed_override, external_seed, expected_seed) in [
        (None, None, 11),
        (Some(77), None, 77),
        (Some(77), Some(99), 99),
    ] {
        let mut workflow = single_instance_workflow(seed_override, external_seed);
        workflow["nodes"][0]["properties"] = json!({});

        let (meta, diagnostics) =
            extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
        assert_eq!(meta.seed, Some(expected_seed));
        assert_traversal_source(&diagnostics, ComfyMetadataField::Seed);
    }

    let mut workflow = single_instance_workflow(Some(77), None);
    workflow["nodes"][0]["properties"] = json!({});
    workflow["nodes"][0]["widgets_values"] = json!([null]);
    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
    assert_eq!(meta.seed, Some(11));
    assert_traversal_source(&diagnostics, ComfyMetadataField::Seed);
}

#[test]
fn unlinked_boundary_input_removes_shadow_edges_before_using_the_default() {
    let mut definition = basic_definition("basic", "subgraph-model", 11);
    definition["nodes"]
        .as_array_mut()
        .expect("definition nodes")
        .push(json!({
            "id": 6,
            "type": "PrimitiveInt",
            "inputs": [],
            "outputs": [{ "name": "INT", "type": "INT", "links": [7] }],
            "widgets_values": [4]
        }));
    definition["links"]
        .as_array_mut()
        .expect("definition links")
        .push(json!({
            "id": 7,
            "origin_id": 6,
            "origin_slot": 0,
            "target_id": 4,
            "target_slot": 4,
            "type": "INT"
        }));
    let workflow = json!({
        "nodes": [
            instance(30, "basic", None, 0),
            save_node(40, 1)
        ],
        "links": [[1, 30, 0, 40, 0, "IMAGE"]],
        "definitions": { "subgraphs": [definition] }
    });

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_eq!(meta.seed, Some(11));
    assert_traversal_source(&diagnostics, ComfyMetadataField::Seed);
}

#[test]
fn declared_missing_subgraph_input_remains_unresolved() {
    // A non-null instance link says the definition default was not the runtime
    // value. If its edge is missing, flattening must preserve that fail-closed
    // state instead of exposing the proxied widget as an unlinked default.
    let mut workflow = single_instance_workflow(Some(77), None);
    workflow["nodes"][0]["inputs"][0]["link"] = json!(999);
    let graph = ComfyGraph::from_chunks(&chunks_from_workflow(workflow));
    let sampler = graph
        .get_node("30:4")
        .expect("the expanded sampler should remain available");

    assert!(matches!(
        get_input_connection(sampler, "seed"),
        InputConnection::DeclaredUnresolved
    ));
}

#[test]
fn null_proxy_widget_preserves_definition_default() {
    let mut workflow = single_instance_workflow(None, None);
    workflow["nodes"][0]["widgets_values"] = json!([null]);

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_eq!(meta.seed, Some(11));
    assert_traversal_source(&diagnostics, ComfyMetadataField::Seed);
}

#[test]
fn repeated_subgraph_instances_keep_namespaced_nodes_distinct() {
    let workflow = json!({
        "nodes": [
            instance(30, "basic", Some(30), 0),
            instance(31, "basic", Some(31), 0),
            save_node(40, 1),
            save_node(41, 2)
        ],
        "links": [
            [1, 30, 0, 40, 0, "IMAGE"],
            [2, 31, 0, 41, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [basic_definition("basic", "subgraph-model", 11)] }
    });
    let ids = normalized_node_ids(&workflow);
    assert!(ids.contains("30:4"));
    assert!(ids.contains("31:4"));

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
    assert!(diagnostics.output_ambiguous);
    assert_eq!(diagnostics.unique_output_root_sampler_count, 2);
    assert_eq!(meta.seed, Some(30));
    assert_eq!(
        diagnostics.field_sources.get(&ComfyMetadataField::Seed),
        Some(&ComfyParseLayer::SamplerFallback)
    );
}

#[test]
fn nested_subgraph_output_reaches_root_sampler() {
    let outer = json!({
        "id": "outer",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [{
            "id": 7,
            "type": "basic",
            "mode": 0,
            "inputs": [{ "name": "seed", "type": "INT", "widget": { "name": "seed" }, "link": null }],
            "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [1] }],
            "properties": { "proxyWidgets": [["4", "seed"]] },
            "widgets_values": [71]
        }],
        "links": [
            { "id": 1, "origin_id": 7, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "IMAGE" }
        ]
    });
    let workflow = json!({
        "nodes": [
            { "id": 30, "type": "outer", "mode": 0, "inputs": [], "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [1] }] },
            save_node(40, 1)
        ],
        "links": [[1, 30, 0, 40, 0, "IMAGE"]],
        "definitions": { "subgraphs": [basic_definition("basic", "nested-model", 11), outer] }
    });

    let ids = normalized_node_ids(&workflow);
    assert!(ids.contains("30:7:4"));
    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
    assert_eq!(meta.model, "nested_model");
    assert_eq!(meta.seed, Some(71));
    assert_traversal_source(&diagnostics, ComfyMetadataField::Model);
}

#[test]
fn inactive_cyclic_and_malformed_subgraphs_do_not_gain_traversal_authority() {
    let cyclic = json!({
        "id": "cycle",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [{ "id": 7, "type": "cycle", "mode": 0, "inputs": [], "outputs": [{ "name": "IMAGE", "type": "IMAGE" }] }],
        "links": [{ "origin_id": 7, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "IMAGE" }]
    });
    let malformed = json!({
        "id": "malformed",
        "inputNode": { "id": -10 },
        "inputs": [],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [],
        "links": []
    });

    for (definition, node) in [
        (
            basic_definition("basic", "muted-model", 11),
            instance(30, "basic", None, 2),
        ),
        (
            basic_definition("basic", "bypassed-model", 11),
            instance(30, "basic", None, 4),
        ),
        (cyclic, instance(30, "cycle", None, 0)),
        (malformed, instance(30, "malformed", None, 0)),
    ] {
        let workflow = json!({
            "nodes": [node, save_node(40, 1)],
            "links": [[1, 30, 0, 40, 0, "IMAGE"]],
            "definitions": { "subgraphs": [definition] }
        });
        let (meta, diagnostics) =
            extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
        assert_eq!(meta.model, "Unknown");
        assert_eq!(diagnostics.unique_output_root_sampler_count, 0);
        assert_ne!(
            diagnostics.field_sources.get(&ComfyMetadataField::Model),
            Some(&ComfyParseLayer::SamplerTraversal)
        );
    }
}

#[test]
fn inactive_subgraph_cannot_pass_an_image_source_to_saved_output_traversal() {
    let passthrough = json!({
        "id": "passthrough",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [{ "name": "image", "type": "IMAGE" }],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [],
        "links": [{ "origin_id": -10, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "IMAGE" }]
    });
    let workflow = json!({
        "nodes": [
            { "id": 1, "type": "CheckpointLoaderSimple", "inputs": [], "widgets_values": ["weak-model.safetensors"] },
            {
                "id": 2,
                "type": "KSampler",
                "inputs": [{ "name": "model", "type": "MODEL", "link": 1 }],
                "widgets_values": [22, "fixed", 4, 1.0, "euler", "simple", 1.0]
            },
            {
                "id": 30,
                "type": "passthrough",
                "mode": 2,
                "inputs": [{ "name": "image", "type": "IMAGE", "link": 2 }],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [3] }]
            },
            save_node(40, 3)
        ],
        "links": [
            [1, 1, 0, 2, 0, "MODEL"],
            [2, 2, 0, 30, 0, "IMAGE"],
            [3, 30, 0, 40, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [passthrough] }
    });

    let (_, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));
    assert_eq!(diagnostics.unique_output_root_sampler_count, 0);
    assert_ne!(
        diagnostics.field_sources.get(&ComfyMetadataField::Model),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn bypassed_subgraph_uses_its_unique_type_matching_input() {
    let passthrough = json!({
        "id": "model_passthrough",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [{ "name": "model", "type": "MODEL" }],
        "outputs": [{ "name": "MODEL", "type": "MODEL" }],
        "nodes": [],
        "links": [{ "origin_id": -10, "origin_slot": 0, "target_id": -20, "target_slot": 0, "type": "MODEL" }]
    });
    let workflow = json!({
        "nodes": [
            { "id": 1, "type": "UNETLoader", "inputs": [], "widgets_values": ["base.safetensors", "default"] },
            {
                "id": 2,
                "type": "LoraLoaderModelOnly",
                "inputs": [{ "name": "model", "type": "MODEL", "link": 1 }],
                "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [2] }],
                "widgets_values": ["style.safetensors", 1.0]
            },
            {
                "id": 30,
                "type": "model_passthrough",
                "mode": 4,
                "inputs": [{ "name": "model", "type": "MODEL", "link": 2 }],
                "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [3] }]
            },
            { "id": 31, "type": "CLIPTextEncode", "inputs": [], "widgets_values": ["bypass prompt"] },
            {
                "id": 32,
                "type": "KSampler",
                "inputs": [
                    { "name": "model", "type": "MODEL", "link": 3 },
                    { "name": "positive", "type": "CONDITIONING", "link": 4 }
                ],
                "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [5] }],
                "widgets_values": [22, "fixed", 4, 1.0, "euler", "simple", 1.0]
            },
            { "id": 33, "type": "VAEDecode", "inputs": [{ "name": "samples", "type": "LATENT", "link": 5 }], "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [6] }] },
            save_node(34, 6)
        ],
        "links": [
            [1, 1, 0, 2, 0, "MODEL"],
            [2, 2, 0, 30, 0, "MODEL"],
            [3, 30, 0, 32, 0, "MODEL"],
            [4, 31, 0, 32, 1, "CONDITIONING"],
            [5, 32, 0, 33, 0, "LATENT"],
            [6, 33, 0, 34, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [passthrough] }
    });

    let (meta, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_eq!(meta.model, "base");
    assert_eq!(meta.loras, ["style"]);
    assert_traversal_source(&diagnostics, ComfyMetadataField::Model);
    assert_traversal_source(&diagnostics, ComfyMetadataField::Loras);
}

#[test]
fn bypassed_subgraph_with_ambiguous_matching_inputs_stays_opaque() {
    let passthrough = json!({
        "id": "ambiguous_model_passthrough",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [
            { "name": "model_a", "type": "MODEL" },
            { "name": "model_b", "type": "MODEL" }
        ],
        "outputs": [{ "name": "MODEL", "type": "MODEL" }],
        "nodes": [],
        "links": []
    });
    let workflow = json!({
        "nodes": [
            { "id": 1, "type": "UNETLoader", "inputs": [], "widgets_values": ["first.safetensors", "default"] },
            { "id": 2, "type": "UNETLoader", "inputs": [], "widgets_values": ["second.safetensors", "default"] },
            {
                "id": 30,
                "type": "ambiguous_model_passthrough",
                "mode": 4,
                "inputs": [
                    { "name": "model_a", "type": "MODEL", "link": 1 },
                    { "name": "model_b", "type": "MODEL", "link": 2 }
                ],
                "outputs": [{ "name": "MODEL", "type": "MODEL", "links": [3] }]
            },
            {
                "id": 31,
                "type": "KSampler",
                "inputs": [{ "name": "model", "type": "MODEL", "link": 3 }],
                "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [4] }],
                "widgets_values": [22, "fixed", 4, 1.0, "euler", "simple", 1.0]
            },
            { "id": 32, "type": "VAEDecode", "inputs": [{ "name": "samples", "type": "LATENT", "link": 4 }], "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [5] }] },
            save_node(33, 5)
        ],
        "links": [
            [1, 1, 0, 30, 0, "MODEL"],
            [2, 2, 0, 30, 1, "MODEL"],
            [3, 30, 0, 31, 0, "MODEL"],
            [4, 31, 0, 32, 0, "LATENT"],
            [5, 32, 0, 33, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [passthrough] }
    });

    let (_, diagnostics) =
        extract_comfyui_metadata_with_diagnostics(&chunks_from_workflow(workflow));

    assert_ne!(
        diagnostics.field_sources.get(&ComfyMetadataField::Model),
        Some(&ComfyParseLayer::SamplerTraversal)
    );
}

#[test]
fn branching_subgraphs_stop_at_the_shared_node_budget() {
    fn branch_definition(id: &str, child: Option<&str>) -> Value {
        let nodes = child.map_or_else(Vec::new, |child| {
            (1..=4)
                .map(|node_id| {
                    json!({
                        "id": node_id,
                        "type": child,
                        "mode": 0,
                        "inputs": [],
                        "outputs": []
                    })
                })
                .collect()
        });
        json!({
            "id": id,
            "inputNode": { "id": -10 },
            "outputNode": { "id": -20 },
            "inputs": [],
            "outputs": [],
            "nodes": nodes,
            "links": []
        })
    }

    let workflow = json!({
        "nodes": [{ "id": 30, "type": "branch-a", "mode": 0, "inputs": [], "outputs": [] }],
        "links": [],
        "definitions": { "subgraphs": [
            branch_definition("branch-a", Some("branch-b")),
            branch_definition("branch-b", Some("branch-c")),
            branch_definition("branch-c", Some("branch-leaf")),
            branch_definition("branch-leaf", None)
        ] }
    });

    let normalized = normalize_workflow_with_test_limits(&workflow, 20, 1_000, 1_000_000)
        .expect("the top-level workflow should remain available");
    assert!(normalized.nodes.len() <= 20);
    assert!(normalized.nodes.iter().any(|node| {
        node.get("type")
            .and_then(Value::as_str)
            .is_some_and(|node_type| node_type.starts_with("branch-"))
    }));
}

#[test]
fn constrained_expansion_uses_deterministic_numeric_instance_order() {
    let definition = json!({
        "id": "limited",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [],
        "outputs": [],
        "nodes": [
            { "id": 1, "type": "PrimitiveInt", "inputs": [], "widgets_values": [1] },
            { "id": 2, "type": "PreviewAny", "inputs": [], "widgets_values": [] }
        ],
        "links": [[1, 1, 0, 2, 0, "*"]]
    });
    let workflow = json!({
        "nodes": [
            { "id": 10, "type": "limited", "mode": 0, "inputs": [], "outputs": [] },
            { "id": 2, "type": "limited", "mode": 0, "inputs": [], "outputs": [] }
        ],
        "links": [],
        "definitions": { "subgraphs": [definition] }
    });

    let normalize = || {
        let normalized = normalize_workflow_with_test_limits(&workflow, 4, 100, 1_000_000)
            .expect("the top-level workflow should remain available");
        let mut node_ids = normalized
            .nodes
            .iter()
            .filter_map(|node| node.get("id").and_then(Value::as_str).map(str::to_string))
            .collect::<Vec<_>>();
        node_ids.sort();
        let mut edges = normalized
            .edges
            .iter()
            .map(|edge| {
                format!(
                    "{}:{}>{}:{}:{}",
                    edge.source_id,
                    edge.source_slot,
                    edge.target_id,
                    edge.target_slot,
                    edge.link_type
                )
            })
            .collect::<Vec<_>>();
        edges.sort();
        (node_ids, edges)
    };

    let first = normalize();
    let second = normalize();
    assert_eq!(first, second);
    assert_eq!(first.0, vec!["10", "2:1", "2:2"]);
    assert_eq!(first.1, vec!["2:1:0>2:2:0:*"]);
}

#[test]
fn subgraph_edge_fanout_stops_at_the_shared_edge_budget() {
    let definition = json!({
        "id": "fanout",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [{ "id": 1, "type": "PreviewImage", "inputs": [], "outputs": [] }],
        "links": (1..=20)
            .map(|link_id| json!([link_id, 1, 0, -20, 0, "IMAGE"]))
            .collect::<Vec<_>>()
    });
    let workflow = json!({
        "nodes": [
            { "id": 30, "type": "fanout", "mode": 0, "inputs": [], "outputs": [{ "name": "IMAGE", "type": "IMAGE" }] },
            save_node(40, 1)
        ],
        "links": [[1, 30, 0, 40, 0, "IMAGE"]],
        "definitions": { "subgraphs": [definition] }
    });

    let normalized = normalize_workflow_with_test_limits(&workflow, 100, 10, 1_000_000)
        .expect("the rejected subgraph should remain opaque");
    assert!(normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30"))));
    assert!(!normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30:1"))));
}

#[test]
fn oversized_subgraph_payload_is_rejected_and_blocks_incoming_traversal() {
    let definition = json!({
        "id": "oversized",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [{ "name": "image", "type": "IMAGE" }],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [{
            "id": 1,
            "type": "PreviewAny",
            "inputs": [],
            "widgets_values": ["x".repeat(8_192)]
        }],
        "links": [
            [1, -10, 0, 1, 0, "IMAGE"],
            [2, 1, 0, -20, 0, "IMAGE"]
        ]
    });
    let workflow = json!({
        "nodes": [
            { "id": 2, "type": "KSampler", "inputs": [], "widgets_values": [22, "fixed", 4, 1.0, "euler", "simple", 1.0] },
            {
                "id": 30,
                "type": "oversized",
                "mode": 0,
                "inputs": [{ "name": "image", "type": "IMAGE", "link": 2 }],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [3] }]
            },
            save_node(40, 3)
        ],
        "links": [
            [2, 2, 0, 30, 0, "IMAGE"],
            [3, 30, 0, 40, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [definition] }
    });

    let normalized = normalize_workflow_with_test_limits(&workflow, 100, 100, 4_096)
        .expect("the rejected subgraph should leave the outer graph usable");
    assert!(normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30"))));
    assert!(!normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30:1"))));
    assert!(!normalized.edges.iter().any(|edge| edge.target_id == "30"));
}

#[test]
fn oversized_subgraph_edge_is_rejected_and_blocks_incoming_traversal() {
    let definition = json!({
        "id": "oversized-edge",
        "inputNode": { "id": -10 },
        "outputNode": { "id": -20 },
        "inputs": [{ "name": "image", "type": "IMAGE" }],
        "outputs": [{ "name": "IMAGE", "type": "IMAGE" }],
        "nodes": [{ "id": 1, "type": "PreviewAny", "inputs": [], "widgets_values": [] }],
        "links": [
            [1, -10, 0, 1, 0, "x".repeat(8_192)],
            [2, 1, 0, -20, 0, "IMAGE"]
        ]
    });
    let workflow = json!({
        "nodes": [
            { "id": 2, "type": "KSampler", "inputs": [], "widgets_values": [22, "fixed", 4, 1.0, "euler", "simple", 1.0] },
            {
                "id": 30,
                "type": "oversized-edge",
                "mode": 0,
                "inputs": [{ "name": "image", "type": "IMAGE", "link": 2 }],
                "outputs": [{ "name": "IMAGE", "type": "IMAGE", "links": [3] }]
            },
            save_node(40, 3)
        ],
        "links": [
            [2, 2, 0, 30, 0, "IMAGE"],
            [3, 30, 0, 40, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [definition] }
    });

    let normalized = normalize_workflow_with_test_limits(&workflow, 100, 100, 4_096)
        .expect("the rejected subgraph should leave the outer graph usable");
    assert!(normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30"))));
    assert!(!normalized
        .nodes
        .iter()
        .any(|node| node.get("id") == Some(&json!("30:1"))));
    assert!(!normalized.edges.iter().any(|edge| edge.target_id == "30"));
}

#[test]
fn api_prompt_graph_remains_authoritative() {
    let workflow = single_instance_workflow(Some(77), None);
    let prompt = json!({
        "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "prompt-model.safetensors" } },
        "2": { "class_type": "KSampler", "inputs": { "model": ["1", 0], "seed": 22, "steps": 4, "cfg": 2.0, "sampler_name": "euler", "scheduler": "simple" } },
        "3": { "class_type": "SaveImage", "inputs": { "images": ["2", 0] } }
    });
    let chunks = HashMap::from([
        ("workflow".to_string(), workflow.to_string()),
        ("prompt".to_string(), prompt.to_string()),
    ]);

    let (meta, diagnostics) = extract_comfyui_metadata_with_diagnostics(&chunks);
    assert_eq!(meta.model, "prompt_model");
    assert_eq!(meta.seed, Some(22));
    assert_eq!(diagnostics.graph_node_count, 3);
    assert_traversal_source(&diagnostics, ComfyMetadataField::Model);
}

/// A subgraph instance whose definition saves its output links with slot -1, so
/// only each output's `linkIds` names the slot. `read` lists the instance
/// outputs that a sink, `100 + slot`, is wired to: each needs a link to reach
/// it, or the instance stays closed.
fn output_boundary_workflow(outputs: Value, links: Vec<Value>, read: &[usize]) -> Value {
    let sinks = read
        .iter()
        .map(|slot| json!({ "id": 100 + slot, "type": "PreviewImage" }));
    let nodes = std::iter::once(json!({ "id": 10, "type": "boundary" }))
        .chain(sinks)
        .collect::<Vec<_>>();
    let root_links = read
        .iter()
        .map(|slot| json!([slot + 1, 10, slot, 100 + slot, 0, "IMAGE"]))
        .collect::<Vec<_>>();
    json!({
        "nodes": nodes,
        "links": root_links,
        "definitions": { "subgraphs": [{
            "id": "boundary",
            "inputNode": { "id": -10 },
            "outputNode": { "id": -20 },
            "inputs": [],
            "outputs": outputs,
            "nodes": [{ "id": 1, "type": "A" }],
            "links": links
        }] }
    })
}

/// A saved output link; `origin_slot` tells the links apart afterwards.
fn boundary_link(id: Value, origin_slot: usize) -> Value {
    json!({ "id": id, "origin_id": 1, "origin_slot": origin_slot, "target_id": -20, "target_slot": -1, "type": "IMAGE" })
}

/// Which saved link, by `origin_slot`, reaches which of the instance's outputs.
fn outputs_reached(workflow: Value) -> Vec<(usize, usize)> {
    let mut reached = normalize_workflow(&workflow)
        .expect("workflow normalizes")
        .edges
        .into_iter()
        .filter(|edge| edge.source_id == "10:1")
        .map(|edge| {
            let sink: usize = edge.target_id.parse().expect("root sink id");
            (edge.source_slot, sink - 100)
        })
        .collect::<Vec<_>>();
    reached.sort_unstable();
    reached
}

#[test]
fn first_subgraph_output_listing_a_link_id_keeps_it() {
    let outputs = json!([
        { "name": "no links" },
        { "linkIds": [null, 5] },
        { "linkIds": [5, 6] }
    ]);
    let links = vec![boundary_link(json!(5), 0), boundary_link(json!(6), 1)];

    assert_eq!(
        outputs_reached(output_boundary_workflow(outputs, links, &[1, 2])),
        [(0, 1), (1, 2)]
    );
}

#[test]
fn subgraph_output_link_ids_match_across_numbers_and_strings() {
    // A number matches any string that parses to it; two strings match only
    // when they are the same text.
    for (link_id, listed, matches) in [
        (json!(7), json!(7), true),
        (json!(7), json!("7"), true),
        (json!(7), json!("07"), true),
        (json!(7), json!("+7"), true),
        (json!("7"), json!(7), true),
        (json!("07"), json!(7), true),
        (json!("7"), json!("7"), true),
        (json!("abc"), json!("abc"), true),
        (json!("07"), json!("7"), false),
        (json!(7), json!("7.0"), false),
        (json!(7), json!(7.0), false),
        (json!(-7), json!("-7"), true),
        (json!(0), json!("-0"), true),
        (json!(u64::MAX), json!(u64::MAX.to_string()), true),
        (json!(u64::MAX.to_string()), json!(u64::MAX), true),
    ] {
        let outputs = json!([{ "linkIds": [] }, { "linkIds": [listed.clone()] }]);
        let links = vec![boundary_link(link_id.clone(), 0)];
        let expected: &[(usize, usize)] = if matches { &[(0, 1)] } else { &[] };

        assert_eq!(
            outputs_reached(output_boundary_workflow(outputs, links, &[1])),
            expected,
            "link id {link_id} against {listed}"
        );
    }
}

#[test]
fn first_subgraph_output_wins_between_number_and_string_spellings() {
    for (link_id, first, second) in [
        (json!(7), json!("7"), json!(7)),
        (json!(7), json!(7), json!("07")),
        (json!("7"), json!(7), json!("7")),
        (json!("7"), json!("7"), json!(7)),
    ] {
        let outputs = json!([{ "linkIds": [first] }, { "linkIds": [second] }]);
        let links = vec![boundary_link(link_id.clone(), 0)];

        assert_eq!(
            outputs_reached(output_boundary_workflow(outputs, links, &[0])),
            [(0, 0)],
            "link id {link_id}"
        );
    }
}

#[test]
fn subgraph_output_link_without_a_listing_output_is_skipped() {
    let outputs = json!([{ "linkIds": [5] }]);
    let links = vec![boundary_link(json!(8), 0), boundary_link(json!(5), 1)];

    assert_eq!(
        outputs_reached(output_boundary_workflow(outputs, links, &[0])),
        [(1, 0)]
    );
}

// Finding an output's slot must not scan `linkIds` once per link. The links' ids
// sit at the end of a long list, the worst case for a scan (#615).
#[test]
fn large_subgraph_output_link_list_is_scanned_once() {
    let link_ids = (0..210_000).collect::<Vec<_>>();
    let links = (200_000..210_000)
        .map(|id| boundary_link(json!(id), 0))
        .collect();
    let workflow = output_boundary_workflow(json!([{ "linkIds": link_ids }]), links, &[0]);

    let started = Instant::now();
    let normalized = normalize_workflow(&workflow).expect("workflow normalizes");
    let elapsed = started.elapsed();
    eprintln!("normalizing took {elapsed:?}");

    let bound = normalized
        .edges
        .iter()
        .filter(|edge| edge.source_id == "10:1" && edge.target_id == "100")
        .count();
    assert_eq!(bound, 10_000);
    // Unoptimised test builds included; a scan per link takes far longer.
    assert!(elapsed < Duration::from_secs(5), "took {elapsed:?}");
}

#[test]
fn subgraph_instances_and_definitions_keep_their_own_output_slots() {
    let definition = |id: &str, outputs: Value| {
        json!({
            "id": id,
            "inputNode": { "id": -10 },
            "outputNode": { "id": -20 },
            "inputs": [],
            "outputs": outputs,
            "nodes": [{ "id": 1, "type": "A" }],
            "links": [boundary_link(json!(5), 0)]
        })
    };
    // Both definitions use link id 5, for different outputs.
    let workflow = json!({
        "nodes": [
            { "id": 10, "type": "second" },
            { "id": 11, "type": "second" },
            { "id": 12, "type": "first" },
            { "id": 100, "type": "PreviewImage" },
            { "id": 101, "type": "PreviewImage" },
            { "id": 102, "type": "PreviewImage" }
        ],
        "links": [
            [1, 10, 1, 100, 0, "IMAGE"],
            [2, 11, 1, 101, 0, "IMAGE"],
            [3, 12, 0, 102, 0, "IMAGE"]
        ],
        "definitions": { "subgraphs": [
            definition("second", json!([{ "linkIds": [] }, { "linkIds": [5] }])),
            definition("first", json!([{ "linkIds": [5] }, { "linkIds": [] }]))
        ] }
    });

    let mut wires = normalize_workflow(&workflow)
        .expect("workflow normalizes")
        .edges
        .into_iter()
        .map(|edge| (edge.source_id, edge.target_id))
        .collect::<Vec<_>>();
    wires.sort();

    assert_eq!(
        wires,
        [("10:1", "100"), ("11:1", "101"), ("12:1", "102")]
            .map(|(source, target)| (source.to_string(), target.to_string()))
    );
}

// The slots are read once per definition, however many instances it has. More
// links than the edge budget allows, so no instance expands.
#[test]
fn subgraph_output_slots_are_read_once_for_many_instances() {
    let link_ids = (0..60_000).collect::<Vec<_>>();
    let links = (0..60_000)
        .map(|_| boundary_link(json!(0), 0))
        .collect::<Vec<_>>();
    let nodes = (1..=200)
        .map(|id| json!({ "id": id, "type": "wide" }))
        .collect::<Vec<_>>();
    let workflow = json!({
        "nodes": nodes,
        "definitions": { "subgraphs": [{
            "id": "wide",
            "inputNode": { "id": -10 },
            "outputNode": { "id": -20 },
            "outputs": [{ "linkIds": link_ids }],
            "nodes": [],
            "links": links
        }] }
    });

    let started = Instant::now();
    let normalized = normalize_workflow(&workflow).expect("workflow normalizes");
    let elapsed = started.elapsed();
    eprintln!("normalizing took {elapsed:?}");

    assert_eq!(normalized.nodes.len(), 200);
    assert!(normalized.edges.is_empty());
    // Unoptimised test builds included; reading per instance takes far longer.
    assert!(elapsed < Duration::from_secs(5), "took {elapsed:?}");
}
