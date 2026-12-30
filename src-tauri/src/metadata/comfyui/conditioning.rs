use super::diagnostics::{
    push_resource_source_node_id, ComfyMetadataField, ComfyResourceSourceNodeIds,
};
use super::graph::{
    get_input_connection, get_input_source, get_node_input_link, get_node_param, get_node_type,
    get_reroute_source_id, get_source_id, get_strict_source_id, get_switch_branch_input,
    get_switch_branch_input_strict, ComfyGraph, InputConnection, InputSource,
    InputSourceConnection,
};
use super::heuristics::get_prompts_everywhere_source;
use super::parse_helper::parse_a1111_parameters;
use crate::metadata::{is_missing_prompt_value, is_placeholder_prompt_value};
use regex::Regex;
use serde_json::Value;
use std::collections::{HashSet, VecDeque};

const MAX_TRANSFORM_STRING_BYTES: usize = 64 * 1024;
const MAX_TRANSFORM_PATTERN_BYTES: usize = 4 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum StringEvaluationMode {
    Prompt,
    TransformOperand,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct ReachablePrompt {
    pub(crate) text: String,
    pub(crate) source_node_ids: Vec<String>,
}

/// Finds all prompts reachable from the given start node (usually KSampler) by traversing
/// upstream "conditioning" inputs using Breadth-First Search (BFS).
///
/// This resolves complex graphs where prompts are effectively hidden behind:
/// - Branching (ConditioningCombine)
/// - Pass-through nodes (ControlNet, SetArea)
/// - Unknown custom nodes (by heuristically following 'conditioning' inputs)
#[cfg(test)]
pub fn find_reachable_prompts(
    graph: &ComfyGraph,
    start_node_id: &str,
    input_name: &str,
    strict_connections: bool,
) -> String {
    let prompt_role = match input_name {
        "cond1" | "conditioning" => "positive",
        _ => input_name,
    };
    find_reachable_prompts_with_role(
        graph,
        start_node_id,
        input_name,
        prompt_role,
        strict_connections,
    )
}

#[cfg(test)]
pub(crate) fn find_reachable_prompts_with_role(
    graph: &ComfyGraph,
    start_node_id: &str,
    input_name: &str,
    prompt_role: &str,
    strict_connections: bool,
) -> String {
    find_reachable_prompts_with_role_and_sources(
        graph,
        start_node_id,
        input_name,
        prompt_role,
        strict_connections,
    )
    .text
}

pub(crate) fn find_reachable_prompts_with_sources(
    graph: &ComfyGraph,
    start_node_id: &str,
    input_name: &str,
    strict_connections: bool,
) -> ReachablePrompt {
    let prompt_role = match input_name {
        "cond1" | "conditioning" => "positive",
        _ => input_name,
    };
    find_reachable_prompts_with_role_and_sources(
        graph,
        start_node_id,
        input_name,
        prompt_role,
        strict_connections,
    )
}

pub(crate) fn find_reachable_prompts_with_role_and_sources(
    graph: &ComfyGraph,
    start_node_id: &str,
    input_name: &str,
    prompt_role: &str,
    strict_connections: bool,
) -> ReachablePrompt {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut prompts = Vec::new();
    let mut source_node_ids = Vec::new();

    // Initial push: Get source of the KSampler's conditioning input
    let source_id = graph.get_node(start_node_id).and_then(|node| {
        get_conditioning_source_id(graph, start_node_id, node, input_name, strict_connections)
    });
    if let Some(source_id) = source_id {
        queue.push_back((source_id, strict_connections));
    }

    while let Some((current_id, branch_strict_connections)) = queue.pop_front() {
        if !visited.insert((current_id.clone(), branch_strict_connections)) {
            continue;
        }

        if let Some(node) = graph.get_node(&current_id) {
            let t = get_node_type(node);
            let t_lower = t.to_lowercase();

            if t == "Reroute" {
                let source_id = if branch_strict_connections {
                    get_reroute_source_id(node)
                } else {
                    ["", "value", "input", "any"]
                        .into_iter()
                        .find_map(|key| get_source_id(graph, &current_id, key))
                };
                if let Some(source_id) = source_id {
                    queue.push_back((source_id, branch_strict_connections));
                }
                continue;
            }

            if t == "ComfySwitchNode" {
                let branch = if branch_strict_connections {
                    get_switch_branch_input_strict(graph, node)
                } else {
                    get_switch_branch_input(graph, &current_id, node)
                };
                let Some(branch) = branch else {
                    if branch_strict_connections {
                        return ReachablePrompt::default();
                    }
                    continue;
                };
                if let Some(source_id) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    branch,
                    branch_strict_connections,
                ) {
                    queue.push_back((source_id, branch_strict_connections));
                } else if branch_strict_connections {
                    return ReachablePrompt::default();
                }
                continue;
            }

            // 1. Found a Text Encode Node? Extract and Stop branch.
            // Nodes that directly contain or produce the final text
            if t_lower.contains("cliptextencode")
                || t_lower.contains("textencode")
                || t == "Text to Conditioning"
                || t == "PrimitiveNode"
                || t == "String"
                || t == "Text String"
                || t == "Text Multiline"
                || t == "PrimitiveString"
                || t == "PrimitiveStringMultiline"
                || t == "ImpactWildcardProcessor"
                || t.contains("Qwen")
                || t.contains("LLM")
            {
                if let Some(text) = extract_text_from_node(
                    graph,
                    &current_id,
                    node,
                    prompt_role,
                    branch_strict_connections,
                ) {
                    if !is_missing_prompt_value(&text) {
                        // Filter out A1111 parameter blobs (containing Steps/Model)
                        if text.contains("Steps:")
                            && (text.contains("Model:") || text.contains("Sampler:"))
                        {
                            // Try to rescue the positive prompt part if it exists before the blob
                            let parsed = parse_a1111_parameters(&text);
                            if !is_missing_prompt_value(&parsed.positive_prompt) {
                                prompts.push(parsed.positive_prompt);
                                source_node_ids.extend(prompt_value_source_node_ids(
                                    graph,
                                    &current_id,
                                    node,
                                ));
                            }
                            continue;
                        }
                        // Filter out explicit separate labels if misplaced
                        if prompt_role == "positive"
                            && text.trim().to_lowercase().starts_with("negative prompt:")
                        {
                            continue;
                        }

                        prompts.push(text);
                        source_node_ids.extend(prompt_value_source_node_ids(
                            graph,
                            &current_id,
                            node,
                        ));
                    }
                }
                // Usually a leaf for text/conditioning, but for some nodes we might want to continue.
                // For standard encoders, we stop here.
                continue;
            }

            // 2. Traversal Logic (Push upstream sources)

            // A. Known Splitters/Combiners
            if t == "ConditioningCombine" || t == "ConditioningAverage" {
                // Check conditioning_1, conditioning_2, etc. (often just 1 and 2)
                for branch in ["conditioning_1", "conditioning_2"] {
                    if branch_strict_connections {
                        match get_input_connection(node, branch) {
                            InputConnection::Connected(source_id) => {
                                queue.push_back((source_id, branch_strict_connections))
                            }
                            InputConnection::DeclaredUnresolved | InputConnection::Unconnected => {
                                return ReachablePrompt::default()
                            }
                        }
                    } else if let Some(source_id) = get_source_id(graph, &current_id, branch) {
                        queue.push_back((source_id, branch_strict_connections));
                    }
                }
                continue;
            }

            // C. ConditioningConcat
            if t == "ConditioningConcat" {
                if branch_strict_connections {
                    for branch in ["conditioning_to", "conditioning_from"] {
                        match get_input_connection(node, branch) {
                            InputConnection::Connected(source_id) => {
                                queue.push_back((source_id, branch_strict_connections))
                            }
                            InputConnection::DeclaredUnresolved | InputConnection::Unconnected => {
                                return ReachablePrompt::default()
                            }
                        }
                    }
                    continue;
                }
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_to",
                    branch_strict_connections,
                ) {
                    queue.push_back((s, branch_strict_connections));
                }
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_from",
                    branch_strict_connections,
                ) {
                    queue.push_back((s, branch_strict_connections));
                }
                continue;
            }

            // D. Terminators
            if t == "ConditioningZeroOut" {
                continue;
            }

            if t == "BerniniConditioning" {
                let selected_input = match prompt_role {
                    "positive" => "positive",
                    "negative" => "negative",
                    _ => continue,
                };
                match get_input_connection(node, selected_input) {
                    InputConnection::Connected(source_id) => queue.push_back((source_id, true)),
                    InputConnection::DeclaredUnresolved | InputConnection::Unconnected => {
                        return ReachablePrompt::default();
                    }
                }
                continue;
            }

            if t == "Prompts Everywhere" {
                match get_prompts_everywhere_source(node, prompt_role) {
                    InputSourceConnection::Connected(source) => {
                        queue.push_back((source.node_id, branch_strict_connections));
                    }
                    InputSourceConnection::DeclaredUnresolved
                    | InputSourceConnection::Unconnected => return ReachablePrompt::default(),
                }
                continue;
            }

            // B. Generic / Pass-through
            // We look for common input names that likely carry the conditioning signal upstream.
            // "Text to Conditioning" nodes take 'text' and 'clip' => output conditioning.
            // So we MUST follow 'text'.
            if t == "Text to Conditioning" {
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "text",
                    branch_strict_connections,
                ) {
                    queue.push_back((s, branch_strict_connections));
                }
                continue;
            }

            // Trace upstream
            let relevant_prefixes = [
                "conditioning",
                "positive",
                "negative",
                "cond",
                "c",
                "clip",
                "text_g",
                "text_l",
                "text",
            ];

            // 1. Check pre-resolved inputs (preferred, covers both API and UI format)
            if let Some(resolved) = node.get("_resolved_inputs").and_then(|v| v.as_object()) {
                for (key, val) in resolved {
                    let input_lower = key.to_lowercase();
                    let is_broadcaster = t.contains("Everywhere")
                        || t.contains("Wireless")
                        || t.contains("Broadcast");
                    if is_broadcaster || relevant_prefixes.iter().any(|&r| input_lower.contains(r))
                    {
                        if !is_broadcaster
                            && prompt_role == "positive"
                            && input_lower.contains("negative")
                        {
                            continue;
                        }
                        if !is_broadcaster
                            && prompt_role == "negative"
                            && input_lower.contains("positive")
                        {
                            continue;
                        }

                        // Handle both single string and array of strings (multiple inputs with same name)
                        if let Some(source_id) = val.as_str() {
                            queue.push_back((source_id.to_string(), branch_strict_connections));
                        } else if let Some(arr) = val.as_array() {
                            for item in arr {
                                if let Some(source_id) = item.as_str() {
                                    queue.push_back((
                                        source_id.to_string(),
                                        branch_strict_connections,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
            // 2. Fallback to raw inputs (API format object)
            else if let Some(inputs_obj) = node.get("inputs").and_then(|v| v.as_object()) {
                for (input_key, _input_val) in inputs_obj {
                    let input_lower = input_key.to_lowercase();
                    let is_relevant_prefix =
                        relevant_prefixes.iter().any(|&r| input_lower.contains(r));
                    let is_negative_input = input_lower.contains("negative");
                    let is_positive_input = input_lower.contains("positive");

                    if is_relevant_prefix {
                        if prompt_role == "positive" && is_negative_input {
                            continue;
                        }
                        if prompt_role == "negative" && is_positive_input {
                            continue;
                        }
                        if let Some(s) = get_conditioning_source_id(
                            graph,
                            &current_id,
                            node,
                            input_key,
                            branch_strict_connections,
                        ) {
                            queue.push_back((s, branch_strict_connections));
                        }
                    }
                }
            }
            // 3. Fallback to raw inputs (UI format array)
            else if let Some(inputs_arr) = node.get("inputs").and_then(|v| v.as_array()) {
                for input in inputs_arr {
                    if let Some(name) = input.get("name").and_then(|v| v.as_str()) {
                        let input_lower = name.to_lowercase();
                        if relevant_prefixes.iter().any(|&r| input_lower.contains(r)) {
                            if prompt_role == "positive" && input_lower.contains("negative") {
                                continue;
                            }
                            if prompt_role == "negative" && input_lower.contains("positive") {
                                continue;
                            }
                            if input.get("link").and_then(|v| v.as_i64()).is_some() {
                                // Link ID found but resolving it to Node ID requires more context or _resolved_inputs.
                            }
                        }
                    }
                }
            }
        }
    }

    // Dedup globally while preserving traversal order.
    let mut seen = HashSet::new();
    prompts.retain(|prompt| seen.insert(prompt.clone()));
    source_node_ids.sort_by(|left, right| super::graph::compare_node_ids(left, right));
    source_node_ids.dedup();
    ReachablePrompt {
        text: prompts.join(", "),
        source_node_ids,
    }
}

fn prompt_value_source_node_ids(graph: &ComfyGraph, node_id: &str, node: &Value) -> Vec<String> {
    let mut sources = Vec::new();
    for input_name in [
        "text", "prompt", "text_g", "text_l", "clip_l", "t5xxl", "value", "string",
    ] {
        if let InputSourceConnection::Connected(source) = get_input_source(node, input_name) {
            if let Some(source_id) = resolve_prompt_value_source_id(graph, source, 0) {
                sources.push(source_id);
            }
        }
    }
    if sources.is_empty() {
        sources.push(node_id.to_string());
    }
    sources
}

fn resolve_prompt_value_source_id(
    graph: &ComfyGraph,
    source: InputSource,
    depth: usize,
) -> Option<String> {
    if depth > 16 {
        return None;
    }
    let node = graph.get_node(&source.node_id)?;
    let node_type = get_node_type(node);
    if node_type == "Reroute" {
        return get_reroute_input_source(node)
            .and_then(|source| resolve_prompt_value_source_id(graph, source, depth + 1));
    }
    if node_type == "ComfySwitchNode" {
        let branch = get_switch_branch_input_strict(graph, node)?;
        return match get_input_source(node, branch) {
            InputSourceConnection::Connected(source) => {
                resolve_prompt_value_source_id(graph, source, depth + 1)
            }
            InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => None,
        };
    }
    if matches!(
        node_type,
        "PrimitiveNode"
            | "String"
            | "Text String"
            | "Text Multiline"
            | "PrimitiveString"
            | "PrimitiveStringMultiline"
    ) {
        for input_name in ["value", "string", "text", "input"] {
            match get_input_source(node, input_name) {
                InputSourceConnection::Connected(source) => {
                    return resolve_prompt_value_source_id(graph, source, depth + 1)
                }
                InputSourceConnection::DeclaredUnresolved => return None,
                InputSourceConnection::Unconnected => {}
            }
        }
    }
    Some(source.node_id)
}

pub fn find_connected_controlnets(
    graph: &ComfyGraph,
    start_node_id: &str,
    input_name: &str,
    ip_adapters: &mut Vec<String>,
    resource_source_node_ids: &mut ComfyResourceSourceNodeIds,
) -> Vec<String> {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut controlnets = Vec::new();
    let strict_connections = graph
        .get_node(start_node_id)
        .is_some_and(|node| get_node_type(node) == "SamplerCustom");

    let source_id = graph.get_node(start_node_id).and_then(|node| {
        get_conditioning_source_id(graph, start_node_id, node, input_name, strict_connections)
    });
    if let Some(source_id) = source_id {
        queue.push_back(source_id);
    }

    while let Some(current_id) = queue.pop_front() {
        if !visited.insert(current_id.clone()) {
            continue;
        }

        if let Some(node) = graph.get_node(&current_id) {
            let t = get_node_type(node);

            // ControlNet Apply Logic
            if t.contains("ControlNetApply") {
                // Extract the ControlNet name
                if let Some(cn_source) = get_source_id(graph, &current_id, "control_net") {
                    if let Some((cn_name, loader_id)) =
                        trace_controlnet_name_valid(graph, &cn_source)
                    {
                        let (category, _) =
                            crate::metadata::guidance::GuidanceClassifier::classify(&cn_name, None)
                                .unwrap_or((
                                    crate::metadata::guidance::GuidanceCategory::ControlNet,
                                    "other".to_string(),
                                ));

                        match category {
                            crate::metadata::guidance::GuidanceCategory::IPAdapter => {
                                if !ip_adapters.contains(&cn_name) {
                                    ip_adapters.push(cn_name.clone());
                                }
                                push_resource_source_node_id(
                                    resource_source_node_ids,
                                    ComfyMetadataField::IpAdapters,
                                    &cn_name,
                                    &loader_id,
                                );
                            }
                            _ => {
                                if !controlnets.contains(&cn_name) {
                                    controlnets.push(cn_name.clone());
                                }
                                push_resource_source_node_id(
                                    resource_source_node_ids,
                                    ComfyMetadataField::ControlNets,
                                    &cn_name,
                                    &loader_id,
                                );
                            }
                        }
                    }
                }
                // Continue upstream via conditioning
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "positive",
                    strict_connections,
                ) {
                    queue.push_back(s);
                } else if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "negative",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                continue;
            }

            // combiners/splitters
            if t == "ConditioningCombine" || t == "ConditioningAverage" {
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_1",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_2",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                continue;
            }
            if t == "ConditioningConcat" {
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_to",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                if let Some(s) = get_conditioning_source_id(
                    graph,
                    &current_id,
                    node,
                    "conditioning_from",
                    strict_connections,
                ) {
                    queue.push_back(s);
                }
                continue;
            }

            // General Pass-through
            let relevant_prefixes = ["conditioning", "positive", "cond", "c"];
            if let Some(resolved) = node.get("_resolved_inputs").and_then(|v| v.as_object()) {
                for (key, val) in resolved {
                    let input_lower = key.to_lowercase();
                    if relevant_prefixes.iter().any(|&r| input_lower.contains(r)) {
                        if input_name == "positive" && input_lower.contains("negative") {
                            continue;
                        }

                        if let Some(source_id) = val.as_str() {
                            queue.push_back(source_id.to_string());
                        } else if let Some(arr) = val.as_array() {
                            for item in arr {
                                if let Some(source_id) = item.as_str() {
                                    queue.push_back(source_id.to_string());
                                }
                            }
                        }
                    }
                }
            } else if let Some(inputs_obj) = node.get("inputs").and_then(|v| v.as_object()) {
                for (input_key, _input_val) in inputs_obj {
                    let input_lower = input_key.to_lowercase();
                    if relevant_prefixes.iter().any(|&r| input_lower.contains(r)) {
                        if input_name == "positive" && input_lower.contains("negative") {
                            continue;
                        }
                        if let Some(s) = get_conditioning_source_id(
                            graph,
                            &current_id,
                            node,
                            input_key,
                            strict_connections,
                        ) {
                            queue.push_back(s);
                        }
                    }
                }
            }
        }
    }
    controlnets
}

fn get_conditioning_source_id(
    graph: &ComfyGraph,
    node_id: &str,
    node: &Value,
    input_name: &str,
    strict_connections: bool,
) -> Option<String> {
    if strict_connections {
        get_strict_source_id(node, input_name)
    } else {
        get_source_id(graph, node_id, input_name)
    }
}

fn trace_controlnet_name_valid(graph: &ComfyGraph, node_id: &str) -> Option<(String, String)> {
    let mut current_id = node_id.to_string();
    for _ in 0..10 {
        if let Some(node) = graph.get_node(&current_id) {
            let t = get_node_type(node);
            if t == "ControlNetLoader" || t.contains("ControlNet Loader") {
                if let Some(name) =
                    get_node_param(node, "control_net_name").and_then(|v| v.as_str())
                {
                    return Some((
                        crate::metadata::guidance::GuidanceClassifier::clean_name(name),
                        current_id,
                    ));
                }
                if let Some(arr) = node.get("widgets_values").and_then(|v| v.as_array()) {
                    if let Some(s) = arr.first().and_then(|v| v.as_str()) {
                        return Some((
                            crate::metadata::guidance::GuidanceClassifier::clean_name(s),
                            current_id,
                        ));
                    }
                }
            }
            if let Some(s) = get_node_input_link(node, "control_net") {
                current_id = s;
                continue;
            }
        }
        break;
    }
    None
}

/// Extracts text from a node, executing simple string graph traversal if needed.
fn extract_text_from_node(
    graph: &ComfyGraph,
    node_id: &str,
    node: &Value,
    requested_input: &str,
    strict_connections: bool,
) -> Option<String> {
    let t = get_node_type(node);

    if t == "TextEncodeBooguEdit" {
        return (requested_input == "positive")
            .then(|| trace_text_input(graph, node_id, "prompt", true))
            .flatten();
    }

    // SDXL specific (if we want to combine them specifically)
    if t == "CLIPTextEncodeSDXL" {
        let mut parts = Vec::new();
        for input_name in ["text_g", "text_l"] {
            let text = trace_text_input(graph, node_id, input_name, strict_connections);
            if strict_connections
                && get_input_connection(node, input_name) != InputConnection::Unconnected
                && text.is_none()
            {
                return None;
            }
            if let Some(text) = text
                .filter(|text| !is_missing_prompt_value(text))
                .filter(|text| !parts.contains(text))
            {
                parts.push(text);
            }
        }
        if !parts.is_empty() {
            return Some(parts.join(" . "));
        }
    }

    if t == "CLIPTextEncodeFlux" {
        let mut parts = Vec::new();
        for input_name in ["clip_l", "t5xxl"] {
            if let Some(text) = trace_text_input(graph, node_id, input_name, true)
                .filter(|text| !is_missing_prompt_value(text))
                .filter(|text| !parts.contains(text))
            {
                parts.push(text);
            }
        }
        return (!parts.is_empty()).then(|| parts.join("\n\n"));
    }

    let mut visited = HashSet::new();
    evaluate_string_node_with_mode(
        graph,
        node_id,
        None,
        &mut visited,
        0,
        StringEvaluationMode::Prompt,
        strict_connections,
    )
}

fn trace_text_input(
    graph: &ComfyGraph,
    node_id: &str,
    input_name: &str,
    strict_connections: bool,
) -> Option<String> {
    trace_text_input_with_state(
        graph,
        node_id,
        input_name,
        &HashSet::new(),
        0,
        StringEvaluationMode::Prompt,
        strict_connections,
    )
}

// Recursive string evaluator
pub fn evaluate_string_node(
    graph: &ComfyGraph,
    node_id: &str,
    visited: &mut HashSet<String>,
    depth: usize,
) -> Option<String> {
    evaluate_string_node_with_mode(
        graph,
        node_id,
        None,
        visited,
        depth,
        StringEvaluationMode::Prompt,
        false,
    )
}

pub(crate) fn evaluate_string_node_strict(
    graph: &ComfyGraph,
    node_id: &str,
    visited: &mut HashSet<String>,
    depth: usize,
) -> Option<String> {
    evaluate_string_node_with_mode(
        graph,
        node_id,
        None,
        visited,
        depth,
        StringEvaluationMode::Prompt,
        true,
    )
}

pub(crate) fn evaluate_string_source_strict(
    graph: &ComfyGraph,
    source: &InputSource,
    visited: &mut HashSet<String>,
    depth: usize,
) -> Option<String> {
    evaluate_string_source_with_mode(
        graph,
        source,
        visited,
        depth,
        StringEvaluationMode::TransformOperand,
        true,
    )
}

fn evaluate_string_node_with_mode(
    graph: &ComfyGraph,
    node_id: &str,
    output_slot: Option<usize>,
    visited: &mut HashSet<String>,
    depth: usize,
    mode: StringEvaluationMode,
    strict_connections: bool,
) -> Option<String> {
    if depth > 10 || !visited.insert(node_id.to_string()) {
        return None;
    }
    let node = graph.get_node(node_id)?;
    let t = get_node_type(node);

    if t == "CustomCombo" {
        return evaluate_custom_combo(
            graph,
            node,
            output_slot.unwrap_or(0),
            visited,
            depth,
            strict_connections,
        );
    }

    if strict_connections && t == "Reroute" {
        let source = get_reroute_input_source(node)?;
        return evaluate_string_source_with_mode(
            graph,
            &source,
            visited,
            depth + 1,
            mode,
            strict_connections,
        );
    }

    // Primitives / String Literals
    // Also include ImpactWildcardProcessor (populated_text) and Qwen (0/text)
    if t == "ImpactWildcardProcessor" {
        if let Some(text) = get_node_param(node, "populated_text").and_then(|v| v.as_str()) {
            if !is_placeholder_prompt_value(text) {
                return Some(text.to_string());
            }
        }
    }

    if t.contains("Qwen") || t.contains("LLM") {
        for input_name in ["0", "text", "prompt"] {
            match get_input_source(node, input_name) {
                InputSourceConnection::Connected(source) => {
                    return evaluate_string_source_with_mode(
                        graph,
                        &source,
                        visited,
                        depth + 1,
                        mode,
                        strict_connections,
                    );
                }
                InputSourceConnection::DeclaredUnresolved if strict_connections => return None,
                InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => {}
            }
        }
        for input_name in ["0", "text", "prompt"] {
            if let Some(text) = get_node_param(node, input_name).and_then(|v| v.as_str()) {
                if !is_placeholder_prompt_value(text) {
                    return Some(text.to_string());
                }
            }
        }
        if let Some(text) = node
            .get("widgets_values")
            .and_then(Value::as_array)
            .and_then(|widgets| widgets.first())
            .and_then(Value::as_str)
        {
            if !is_placeholder_prompt_value(text) {
                return Some(text.to_string());
            }
        }
    }

    if t == "CLIPTextEncode" {
        return trace_text_input_with_state(
            graph,
            node_id,
            "text",
            visited,
            depth,
            mode,
            strict_connections,
        );
    }

    if t == "PrimitiveNode"
        || t == "String"
        || t.contains("StringLiteral")
        || t == "Text String"
        || t == "Text Multiline"
        || t == "PrimitiveString"
        || t == "PrimitiveStringMultiline"
        || t == "smZ CLIPTextEncode"
    {
        for input_name in ["value", "string", "String", "STRING", "VALUE", "text"] {
            match get_input_source(node, input_name) {
                InputSourceConnection::Connected(source) => {
                    return evaluate_string_source_with_mode(
                        graph,
                        &source,
                        visited,
                        depth + 1,
                        mode,
                        strict_connections,
                    );
                }
                InputSourceConnection::DeclaredUnresolved if strict_connections => return None,
                InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => {}
            }
        }

        for input_name in ["value", "string", "String", "STRING", "text"] {
            if let Some(value) = get_node_param(node, input_name).and_then(Value::as_str) {
                if mode == StringEvaluationMode::TransformOperand
                    || !is_placeholder_prompt_value(value)
                {
                    return Some(value.to_string());
                }
            }
        }

        // UI Format: widgets_values. Transform operands are typed strings, so
        // their literal value is authoritative even when short or empty.
        if let Some(s) = node
            .get("widgets_values")
            .and_then(Value::as_array)
            .and_then(|values| values.first())
            .and_then(Value::as_str)
        {
            if mode == StringEvaluationMode::TransformOperand {
                return Some(s.to_string());
            }

            let lower = s.to_lowercase();
            let exclusions = [
                "enable",
                "disable",
                "randomize",
                "fixed",
                "increment",
                "decrement",
                "true",
                "false",
                "undefined",
                "null",
                "none",
            ];
            if !exclusions.contains(&lower.as_str())
                && !is_placeholder_prompt_value(s)
                && s.len() > 2
            {
                return Some(s.to_string());
            }
        }

        // Linked input fallback (e.g. PrimitiveString linked to another PrimitiveString or logic)
        if let Some(s) = trace_text_input_with_state(
            graph,
            node_id,
            "value",
            visited,
            depth,
            mode,
            strict_connections,
        ) {
            return Some(s);
        }
    }

    // Pass-throughs
    if t == "Text to String"
        || t == "Text Parse Noodle Soup Prompts"
        || t == "GetNode"
        || t == "SetNode"
    {
        let names = ["text", "string", "value", "STRING", "VALUE"];
        for n in names {
            match get_input_source(node, n) {
                InputSourceConnection::Connected(source) => {
                    if let Some(s) = evaluate_string_source_with_mode(
                        graph,
                        &source,
                        visited,
                        depth + 1,
                        mode,
                        strict_connections,
                    ) {
                        return Some(s);
                    }
                }
                InputSourceConnection::DeclaredUnresolved if strict_connections => return None,
                InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => {}
            }
        }
        if strict_connections {
            return None;
        }
        for n in names {
            if let Some(val) = get_node_param(node, n) {
                if let Some(s) = val.as_str() {
                    if !is_placeholder_prompt_value(s) {
                        return Some(s.to_string());
                    }
                }
            }
        }
        return None;
    }

    if t == "ComfySwitchNode" {
        let branch = if strict_connections {
            get_switch_branch_input_strict(graph, node)
        } else {
            get_switch_branch_input(graph, node_id, node)
        };
        if let Some(branch) = branch {
            return trace_text_input_with_state(
                graph,
                node_id,
                branch,
                visited,
                depth,
                mode,
                strict_connections,
            );
        }
        return None;
    }

    if t == "PreviewAny" {
        return trace_text_input_with_state(
            graph,
            node_id,
            "source",
            visited,
            depth,
            mode,
            strict_connections,
        );
    }

    // JoinStringMulti
    if t == "JoinStringMulti" {
        let mut parts = Vec::new();
        // Check string_1..10
        for i in 1..=10 {
            let key = format!("string_{}", i);
            if let Some(s) = trace_text_input_with_state(
                graph,
                node_id,
                &key,
                visited,
                depth,
                mode,
                strict_connections,
            ) {
                parts.push(s);
            }
        }
        let delimiter = get_node_param(node, "delimiter")
            .and_then(|v| v.as_str())
            .unwrap_or(" ");
        return Some(parts.join(delimiter));
    }

    let transform_inputs = TransformInputs {
        graph,
        node,
        visited,
        depth,
        strict_connections,
    };

    if t == "StringReplace" {
        let source = evaluate_transform_input(
            &transform_inputs,
            "string",
            MAX_TRANSFORM_STRING_BYTES,
            None,
        )?;
        let find =
            evaluate_transform_input(&transform_inputs, "find", MAX_TRANSFORM_PATTERN_BYTES, None)?;
        let replacement = evaluate_transform_input(
            &transform_inputs,
            "replace",
            MAX_TRANSFORM_STRING_BYTES,
            None,
        )?;
        return replace_string_bounded(&source, &find, &replacement);
    }

    if t == "JsonExtractString" {
        if !matches!(output_slot, None | Some(0)) {
            return None;
        }
        let json_string = evaluate_transform_input(
            &transform_inputs,
            "json_string",
            MAX_TRANSFORM_STRING_BYTES,
            None,
        )?;
        let key =
            evaluate_transform_input(&transform_inputs, "key", MAX_TRANSFORM_PATTERN_BYTES, None)?;
        let parsed: Value = serde_json::from_str(&json_string).ok()?;
        let value = parsed.as_object()?.get(&key);
        let result = match value {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(value)) => value.clone(),
            Some(value) => serde_json::to_string(value).ok()?,
        };
        return (result.len() <= MAX_TRANSFORM_STRING_BYTES).then_some(result);
    }

    if t == "RegexExtract" {
        let source = evaluate_transform_input(
            &transform_inputs,
            "string",
            MAX_TRANSFORM_STRING_BYTES,
            None,
        )?;
        let pattern = evaluate_transform_input(
            &transform_inputs,
            "regex_pattern",
            MAX_TRANSFORM_PATTERN_BYTES,
            None,
        )?;
        let mode = get_node_param(node, "mode").and_then(Value::as_str)?;
        let case_insensitive = get_node_param(node, "case_insensitive").and_then(Value::as_bool)?;
        let multiline = get_node_param(node, "multiline").and_then(Value::as_bool)?;
        let dotall = get_node_param(node, "dotall").and_then(Value::as_bool)?;
        let group_index = get_node_param(node, "group_index").and_then(Value::as_u64)?;
        if mode != "First Group" || case_insensitive || multiline || dotall || group_index != 1 {
            return None;
        }

        let regex = Regex::new(&pattern).ok()?;
        let capture = regex.captures(&source)?.get(1)?.as_str();
        if capture.len() > MAX_TRANSFORM_STRING_BYTES {
            return None;
        }
        return Some(capture.to_string());
    }

    if t == "StringConcatenate" {
        let string_a = evaluate_transform_input(
            &transform_inputs,
            "string_a",
            MAX_TRANSFORM_STRING_BYTES,
            Some(""),
        )?;
        let string_b = evaluate_transform_input(
            &transform_inputs,
            "string_b",
            MAX_TRANSFORM_STRING_BYTES,
            Some(""),
        )?;
        let delimiter = evaluate_transform_input(
            &transform_inputs,
            "delimiter",
            MAX_TRANSFORM_STRING_BYTES,
            Some(""),
        )?;
        if string_a.is_empty() {
            return Some(string_b);
        }
        if string_b.is_empty() {
            return Some(string_a);
        }
        let output_len = string_a
            .len()
            .checked_add(delimiter.len())?
            .checked_add(string_b.len())?;
        if output_len > MAX_TRANSFORM_STRING_BYTES {
            return None;
        }
        let mut output = String::with_capacity(output_len);
        output.push_str(&string_a);
        output.push_str(&delimiter);
        output.push_str(&string_b);
        return Some(output);
    }

    // Text Concatenate (WAS Node suite)
    if t == "Text Concatenate" {
        let text_a = trace_text_input_with_state(
            graph,
            node_id,
            "text_a",
            visited,
            depth,
            mode,
            strict_connections,
        )
        .unwrap_or_default();
        let text_b = trace_text_input_with_state(
            graph,
            node_id,
            "text_b",
            visited,
            depth,
            mode,
            strict_connections,
        )
        .unwrap_or_default();
        let linebreak_val = get_node_param(node, "linebreak_addition")
            .and_then(|v| v.as_str())
            .unwrap_or("false");
        let sep = if linebreak_val == "true" { "\n" } else { "" };
        return Some(format!("{}{}{}", text_a, sep, text_b));
    }

    // Concat Text _O (Custom node)
    if t == "Concat Text _O" {
        let text_a = trace_text_input_with_state(
            graph,
            node_id,
            "text1",
            visited,
            depth,
            mode,
            strict_connections,
        )
        .unwrap_or_default();
        let text_b = trace_text_input_with_state(
            graph,
            node_id,
            "text2",
            visited,
            depth,
            mode,
            strict_connections,
        )
        .unwrap_or_default();
        // Typically these are joined with a comma or space
        if text_a.is_empty() {
            return Some(text_b);
        }
        if text_b.is_empty() {
            return Some(text_a);
        }
        return Some(format!("{}, {}", text_a, text_b));
    }

    // TriggerWord Toggle (LoraManager)
    if t == "TriggerWord Toggle (LoraManager)" {
        if let Some(text) = trace_text_input_with_state(
            graph,
            node_id,
            "trigger_words",
            visited,
            depth,
            mode,
            strict_connections,
        ) {
            return Some(text);
        }
    }

    // Lora Loader (LoraManager) - Extract text/trigger words
    if t == "Lora Loader (LoraManager)" {
        let mut potential_lists = Vec::new();

        // 1. Try UI format (widgets_values[1])
        if let Some(arr) = node.get("widgets_values").and_then(|v| v.as_array()) {
            if let Some(list) = arr.get(1).and_then(|v| v.as_array()) {
                potential_lists.push(list);
            }
        }

        // 2. Try API format (inputs.loras.__value__)
        if let Some(loras_obj) = node.get("inputs").and_then(|v| v.get("loras")) {
            if let Some(list) = loras_obj.get("__value__").and_then(|v| v.as_array()) {
                potential_lists.push(list);
            }
        }

        // Collect all active LoRAs from all sources
        let mut found_structured_data = false;
        let mut all_active_loras = Vec::new();

        for list in potential_lists {
            found_structured_data = true;
            for lora in list {
                let active = lora.get("active").and_then(|v| v.as_bool()).unwrap_or(true);
                if active {
                    if let Some(name) = lora.get("name").and_then(|v| v.as_str()) {
                        let strength = lora
                            .get("strength")
                            .and_then(|v| {
                                if let Some(f) = v.as_f64() {
                                    Some(f)
                                } else if let Some(s) = v.as_str() {
                                    s.parse::<f64>().ok()
                                } else {
                                    None
                                }
                            })
                            .unwrap_or(1.0);
                        all_active_loras.push(format!("<lora:{}:{}>", name, strength));
                    }
                }
            }
        }

        if found_structured_data {
            return Some(all_active_loras.join(" "));
        }

        // Fallback or API format (if prompt chunk has text param)
        if let Some(text) = get_node_param(node, "text").and_then(|s| s.as_str()) {
            if !is_placeholder_prompt_value(text) {
                return Some(text.to_string());
            }
        }
        // Check widgets if param didn't catch it
        if let Some(arr) = node.get("widgets_values").and_then(|v| v.as_array()) {
            if let Some(s) = arr.first().and_then(|v| v.as_str()) {
                if !is_placeholder_prompt_value(s) {
                    return Some(s.to_string());
                }
            }
        }
    }

    // Fallback: check all common inputs for links, then widgets
    let names = ["text", "string", "value", "STRING", "VALUE"];
    for n in names {
        match get_input_source(node, n) {
            InputSourceConnection::Connected(source) => {
                if let Some(s) = evaluate_string_source_with_mode(
                    graph,
                    &source,
                    visited,
                    depth + 1,
                    mode,
                    strict_connections,
                ) {
                    return Some(s);
                }
            }
            InputSourceConnection::DeclaredUnresolved if strict_connections => return None,
            InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => {}
        }
    }
    if strict_connections {
        return None;
    }
    for n in names {
        if let Some(val) = get_node_param(node, n) {
            if let Some(s) = val.as_str() {
                if !is_placeholder_prompt_value(s) {
                    return Some(s.to_string());
                }
            }
        }
    }

    None
}

const MAX_ENHANCER_PATH_DEPTH: usize = 10;

/// How a prompt enhancer's generated text reaches the encoder.
#[derive(Default)]
struct EnhancerPath<'a> {
    /// The branch every switch on the way did not take.
    unselected_branches: Vec<(&'a Value, &'static str)>,
    /// The typed texts joined to the generated text, nearest the encoder first.
    joined_texts: Vec<JoinedText>,
}

struct JoinedText {
    text: String,
    delimiter: String,
    before_generated: bool,
}

/// The request typed into a prompt enhancer whose generated text is the
/// sampler's positive prompt. The generated text is not stored in the image,
/// so the request stands in for it, and the caller marks the prompt with
/// `positive_prompt_before_enhancer`.
///
/// This holds only when nothing else shapes the prompt: the positive
/// conditioning comes straight from a `CLIPTextEncode` whose text is the
/// enhancer output (through previews and switches only), the enhancer has no
/// image, video or audio input, and its request is one typed text value.
/// Anything else (captioning a picture, text added after the enhancer,
/// instructions mixed into the request) returns `None`, because the request
/// would not describe what the model was given.
///
/// A switch on the way that offers the request as the plain prompt when the
/// enhancer is off is proof enough to go further: the enhancer may then read a
/// reference image (MOSS-Image), or read the request joined with its
/// instructions, and typed text may be added after it (both Krea2 Turbo). The
/// result is the prompt the graph would use with the enhancer switched off.
pub(crate) fn direct_enhancer_request(
    graph: &ComfyGraph,
    sampler_id: &str,
    sampler: &Value,
) -> Option<String> {
    let (owner_id, conditioning_input) = match get_input_source(sampler, "guider") {
        InputSourceConnection::Connected(source) => {
            let guider = graph.get_node(&source.node_id)?;
            let input = if get_node_type(guider) == "BasicGuider" {
                "conditioning"
            } else {
                super::eval_core::cfg_guider_params(guider)?.1
            };
            (source.node_id, input)
        }
        InputSourceConnection::DeclaredUnresolved => return None,
        InputSourceConnection::Unconnected => (sampler_id.to_string(), "positive"),
    };
    let owner = graph.get_node(&owner_id)?;
    let InputSourceConnection::Connected(encoder_source) =
        get_input_source(owner, conditioning_input)
    else {
        return None;
    };
    let encoder = graph.get_node(&encoder_source.node_id)?;
    if get_node_type(encoder) != "CLIPTextEncode" {
        return None;
    }
    let mut path = EnhancerPath::default();
    let enhancer = enhancer_feeding_input(graph, encoder, "text", 0, &mut path)?;
    if reads_media(enhancer, "video") || reads_media(enhancer, "audio") {
        return None;
    }
    let reads_image = reads_media(enhancer, "image");
    let switch_offers = |node: &Value, input: &str| {
        plain_request_origin(graph, node, input, 0).is_some_and(|request| {
            path.unselected_branches.iter().any(|(switch, branch)| {
                plain_request_origin(graph, switch, branch, 0).as_ref() == Some(&request)
            })
        })
    };

    let request = match plain_request_value(graph, enhancer, "prompt", 0) {
        Some(request) => {
            // A linked image usually means a captioner, whose request is an
            // instruction about the image.
            let needs_proof = reads_image || !path.joined_texts.is_empty();
            if needs_proof && !switch_offers(enhancer, "prompt") {
                return None;
            }
            request
        }
        // Instructions joined with text about a linked image are a captioner
        // with a hint (SUPIR), even when a switch offers the hint.
        None if reads_image => return None,
        None => {
            let joined = joined_request(graph, enhancer, "prompt", 0)?;
            let part = ["string_a", "string_b"]
                .into_iter()
                .find(|part| switch_offers(joined, part))?;
            plain_request_value(graph, joined, part, 0)?
        }
    };
    if is_missing_prompt_value(&request) {
        return None;
    }
    let prompt = path
        .joined_texts
        .iter()
        .rev()
        .filter(|joined| !joined.text.is_empty())
        .fold(request, |prompt, joined| {
            if joined.before_generated {
                format!("{}{}{prompt}", joined.text, joined.delimiter)
            } else {
                format!("{prompt}{}{}", joined.delimiter, joined.text)
            }
        });
    (prompt.len() <= MAX_TRANSFORM_STRING_BYTES).then_some(prompt)
}

/// Whether the enhancer has a linked `medium` input. `TextGenerate` has one per
/// medium (`image`), `TextGenerateV2` a growing group (`images.image1`).
fn reads_media(enhancer: &Value, medium: &str) -> bool {
    let is_medium = |name: &str| {
        let group = name.split('.').next().unwrap_or(name);
        group == medium || group.strip_suffix('s') == Some(medium)
    };
    let inputs = enhancer.get("inputs");
    let by_key = inputs.and_then(Value::as_object).into_iter().flatten();
    let by_name = inputs.and_then(Value::as_array).into_iter().flatten();
    by_key
        .map(|(name, _)| name.as_str())
        .chain(by_name.filter_map(|input| input.get("name")?.as_str()))
        .any(|name| {
            is_medium(name)
                && get_input_source(enhancer, name) != InputSourceConnection::Unconnected
        })
}

/// The `StringConcatenate` whose output `input_name` receives, through previews
/// and switches only.
fn joined_request<'a>(
    graph: &'a ComfyGraph,
    node: &Value,
    input_name: &str,
    depth: usize,
) -> Option<&'a Value> {
    if depth > MAX_ENHANCER_PATH_DEPTH {
        return None;
    }
    let InputSourceConnection::Connected(source) = get_input_source(node, input_name) else {
        return None;
    };
    let source_node = graph.get_node(&source.node_id)?;
    match get_node_type(source_node) {
        "StringConcatenate" => Some(source_node),
        "PreviewAny" => joined_request(graph, source_node, "source", depth + 1),
        "ComfySwitchNode" => {
            let branch = get_switch_branch_input_strict(graph, source_node)?;
            joined_request(graph, source_node, branch, depth + 1)
        }
        _ => None,
    }
}

/// The prompt enhancer whose generated text reaches `input_name`, unchanged or
/// joined with typed text. What lies on the way is recorded in `path`.
fn enhancer_feeding_input<'a>(
    graph: &'a ComfyGraph,
    node: &Value,
    input_name: &str,
    depth: usize,
    path: &mut EnhancerPath<'a>,
) -> Option<&'a Value> {
    if depth > MAX_ENHANCER_PATH_DEPTH {
        return None;
    }
    let InputSourceConnection::Connected(source) = get_input_source(node, input_name) else {
        return None;
    };
    let source_node = graph.get_node(&source.node_id)?;
    match get_node_type(source_node) {
        // ComfyUI's core prompt enhancers. Slot 0 is the generated text; slot 1
        // is the model's reasoning.
        "TextGenerate" | "TextGenerateV2" if source.output_slot.unwrap_or(0) == 0 => {
            Some(source_node)
        }
        "PreviewAny" => enhancer_feeding_input(graph, source_node, "source", depth + 1, path),
        "StringConcatenate" => {
            // One side is typed text, so the generated text is the other.
            let typed = |input| plain_request_value(graph, source_node, input, 0);
            let (generated, text) = match (typed("string_a"), typed("string_b")) {
                (None, Some(text)) => ("string_a", text),
                (Some(text), None) => ("string_b", text),
                _ => return None,
            };
            path.joined_texts.push(JoinedText {
                text,
                delimiter: typed("delimiter")?,
                before_generated: generated == "string_b",
            });
            enhancer_feeding_input(graph, source_node, generated, depth + 1, path)
        }
        "ComfySwitchNode" => {
            let branch = get_switch_branch_input_strict(graph, source_node)?;
            let other = if branch == "on_true" {
                "on_false"
            } else {
                "on_true"
            };
            path.unselected_branches.push((source_node, other));
            enhancer_feeding_input(graph, source_node, branch, depth + 1, path)
        }
        _ => None,
    }
}

/// The node output holding the typed text that `input_name` receives, found
/// along the same previews, primitives and switches as `plain_request_value`.
/// `None` when the text is a literal on `node` itself or is built by other
/// nodes.
fn plain_request_origin(
    graph: &ComfyGraph,
    node: &Value,
    input_name: &str,
    depth: usize,
) -> Option<InputSource> {
    if depth > MAX_ENHANCER_PATH_DEPTH {
        return None;
    }
    let InputSourceConnection::Connected(source) = get_input_source(node, input_name) else {
        return None;
    };
    let source_node = graph.get_node(&source.node_id)?;
    match get_node_type(source_node) {
        "PrimitiveNode" | "PrimitiveString" | "PrimitiveStringMultiline" => {
            match get_input_source(source_node, "value") {
                InputSourceConnection::Unconnected => Some(InputSource {
                    node_id: source.node_id,
                    output_slot: Some(source.output_slot.unwrap_or(0)),
                }),
                _ => plain_request_origin(graph, source_node, "value", depth + 1),
            }
        }
        "PreviewAny" => plain_request_origin(graph, source_node, "source", depth + 1),
        "ComfySwitchNode" => {
            let branch = get_switch_branch_input_strict(graph, source_node)?;
            plain_request_origin(graph, source_node, branch, depth + 1)
        }
        _ => None,
    }
}

/// The value of `input_name` when it is one typed text value, passed through
/// primitives, previews and switches only. A request built by string
/// transforms (for example the enhancer's own instructions joined with the
/// user's text) returns `None`, because the user's part cannot be told apart.
fn plain_request_value(
    graph: &ComfyGraph,
    node: &Value,
    input_name: &str,
    depth: usize,
) -> Option<String> {
    if depth > MAX_ENHANCER_PATH_DEPTH {
        return None;
    }
    let source = match get_input_source(node, input_name) {
        InputSourceConnection::Connected(source) => source,
        InputSourceConnection::DeclaredUnresolved => return None,
        InputSourceConnection::Unconnected => {
            return get_node_param(node, input_name)
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    };
    let source_node = graph.get_node(&source.node_id)?;
    match get_node_type(source_node) {
        "PrimitiveNode" | "PrimitiveString" | "PrimitiveStringMultiline" => {
            plain_request_value(graph, source_node, "value", depth + 1)
        }
        "PreviewAny" => plain_request_value(graph, source_node, "source", depth + 1),
        "ComfySwitchNode" => {
            let branch = get_switch_branch_input_strict(graph, source_node)?;
            plain_request_value(graph, source_node, branch, depth + 1)
        }
        _ => None,
    }
}

fn evaluate_string_source_with_mode(
    graph: &ComfyGraph,
    source: &InputSource,
    visited: &mut HashSet<String>,
    depth: usize,
    mode: StringEvaluationMode,
    strict_connections: bool,
) -> Option<String> {
    evaluate_string_node_with_mode(
        graph,
        &source.node_id,
        source.output_slot,
        visited,
        depth,
        mode,
        strict_connections,
    )
}

fn get_reroute_input_source(node: &Value) -> Option<InputSource> {
    for key in ["", "value", "input", "any"] {
        match get_input_source(node, key) {
            InputSourceConnection::Connected(source) => return Some(source),
            InputSourceConnection::DeclaredUnresolved => return None,
            InputSourceConnection::Unconnected => {}
        }
    }
    None
}

fn evaluate_custom_combo(
    graph: &ComfyGraph,
    node: &Value,
    output_slot: usize,
    visited: &HashSet<String>,
    depth: usize,
    strict_connections: bool,
) -> Option<String> {
    if output_slot > 1 {
        return None;
    }

    let widgets = node.get("widgets_values").and_then(Value::as_array);
    let connection = get_input_source(node, "choice");
    let (selected, selected_from_widgets) = match connection {
        InputSourceConnection::Connected(source) => {
            let mut branch_visited = visited.clone();
            let selected = evaluate_string_source_with_mode(
                graph,
                &source,
                &mut branch_visited,
                depth + 1,
                StringEvaluationMode::TransformOperand,
                strict_connections,
            )?;
            (selected, false)
        }
        InputSourceConnection::DeclaredUnresolved => return None,
        InputSourceConnection::Unconnected => {
            if let Some(selected) = node
                .get("inputs")
                .and_then(Value::as_object)
                .and_then(|inputs| inputs.get("choice"))
                .and_then(Value::as_str)
            {
                (selected.to_string(), false)
            } else {
                let selected = widgets?.first()?.as_str()?.to_string();
                (selected, true)
            }
        }
    };

    if selected.len() > MAX_TRANSFORM_STRING_BYTES {
        return None;
    }
    if output_slot == 0 {
        return Some(selected);
    }

    let widgets = widgets?;
    let index = if selected_from_widgets {
        let index = widgets
            .get(1)?
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())?;
        let option = widgets.get(index.checked_add(2)?)?.as_str()?;
        (option == selected).then_some(index)?
    } else {
        let mut matches = widgets
            .iter()
            .skip(2)
            .enumerate()
            .filter_map(|(index, option)| (option.as_str()? == selected).then_some(index));
        let index = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        index
    };

    Some(index.to_string())
}

fn trace_text_input_with_state(
    graph: &ComfyGraph,
    node_id: &str,
    input_name: &str,
    visited: &HashSet<String>,
    depth: usize,
    mode: StringEvaluationMode,
    strict_connections: bool,
) -> Option<String> {
    let node = graph.get_node(node_id)?;
    match get_input_source(node, input_name) {
        InputSourceConnection::Connected(source) => {
            let mut branch_visited = visited.clone();
            evaluate_string_source_with_mode(
                graph,
                &source,
                &mut branch_visited,
                depth + 1,
                mode,
                strict_connections,
            )
        }
        InputSourceConnection::DeclaredUnresolved if strict_connections => None,
        InputSourceConnection::DeclaredUnresolved | InputSourceConnection::Unconnected => {
            get_node_param(node, input_name)
                .and_then(Value::as_str)
                .filter(|value| !is_placeholder_prompt_value(value))
                .map(str::to_string)
        }
    }
}

/// The transform node whose inputs `evaluate_transform_input` reads, with the traversal
/// state those inputs are evaluated in.
struct TransformInputs<'a> {
    graph: &'a ComfyGraph,
    node: &'a Value,
    visited: &'a HashSet<String>,
    depth: usize,
    strict_connections: bool,
}

fn evaluate_transform_input(
    inputs: &TransformInputs,
    key: &str,
    max_bytes: usize,
    default: Option<&str>,
) -> Option<String> {
    let TransformInputs {
        graph,
        node,
        visited,
        depth,
        strict_connections,
    } = *inputs;
    let value = match get_input_source(node, key) {
        InputSourceConnection::Connected(source) => {
            let mut branch_visited = visited.clone();
            evaluate_string_source_with_mode(
                graph,
                &source,
                &mut branch_visited,
                depth + 1,
                StringEvaluationMode::TransformOperand,
                strict_connections,
            )?
        }
        InputSourceConnection::DeclaredUnresolved => return None,
        InputSourceConnection::Unconnected => {
            if let Some(value) = get_node_param(node, key).and_then(Value::as_str) {
                value.to_string()
            } else {
                default?.to_string()
            }
        }
    };

    (value.len() <= max_bytes).then_some(value)
}

fn replace_string_bounded(source: &str, find: &str, replacement: &str) -> Option<String> {
    if find.is_empty() {
        return None;
    }

    let matches = source.match_indices(find).count();
    let removed_bytes = matches.checked_mul(find.len())?;
    let added_bytes = matches.checked_mul(replacement.len())?;
    let output_len = source
        .len()
        .checked_sub(removed_bytes)?
        .checked_add(added_bytes)?;
    if output_len > MAX_TRANSFORM_STRING_BYTES {
        return None;
    }

    Some(source.replace(find, replacement))
}
