use serde_json::Value;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};

use super::graph::compare_node_ids;

const MAX_SUBGRAPH_DEPTH: usize = 16;
const MAX_EXPANDED_NODES: usize = 10_000;
const MAX_EXPANDED_EDGES: usize = 50_000;
const MAX_EXPANDED_CLONED_BYTES: usize = 32 * 1024 * 1024;
const INPUT_BOUNDARY: &str = "\u{0}subgraph_input";
const OUTPUT_BOUNDARY: &str = "\u{0}subgraph_output";

#[derive(Clone, Copy)]
struct ExpansionLimits {
    nodes: usize,
    edges: usize,
    cloned_bytes: usize,
}

impl Default for ExpansionLimits {
    fn default() -> Self {
        Self {
            nodes: MAX_EXPANDED_NODES,
            edges: MAX_EXPANDED_EDGES,
            cloned_bytes: MAX_EXPANDED_CLONED_BYTES,
        }
    }
}

struct ExpansionBudget {
    limits: ExpansionLimits,
    nodes: usize,
    edges: usize,
    cloned_bytes: usize,
    exhausted: bool,
}

impl ExpansionBudget {
    fn new(limits: ExpansionLimits) -> Self {
        Self {
            limits,
            nodes: 0,
            edges: 0,
            cloned_bytes: 0,
            exhausted: false,
        }
    }

    fn reserve_node(&mut self, node: &Value, extra_bytes: usize) -> bool {
        let Some(bytes) = self.value_clone_bytes(node, extra_bytes) else {
            return false;
        };
        self.reserve(1, 0, bytes)
    }

    fn reserve_edge(&mut self, edge: &WorkflowEdge) -> bool {
        let bytes = edge.link_id.as_ref().map_or(0, String::len)
            + edge.source_id.len()
            + edge.target_id.len()
            + edge.link_type.len();
        self.reserve(0, 1, bytes)
    }

    fn reserve_raw_edge(&mut self, edge: &BorrowedWorkflowEdge<'_>) -> bool {
        let bytes = edge.link_id.as_ref().map_or(0, BorrowedId::owned_len)
            + edge.source_id.owned_len()
            + edge.target_id.owned_len()
            + edge.link_type.len();
        self.reserve(0, 1, bytes)
    }

    fn reserve_raw_ue_link(&mut self, link: &BorrowedUeLink<'_>) -> bool {
        let bytes = link.source_id.owned_len()
            + link.target_id.owned_len()
            + link.controller_id.owned_len()
            + link.link_type.len();
        self.reserve(0, 1, bytes)
    }

    fn reserve_wireless_block(&mut self, node_id: &str) -> bool {
        self.reserve(0, 1, node_id.len())
    }

    fn reserve_value_clone(&mut self, value: &Value, extra_bytes: usize) -> bool {
        let Some(bytes) = self.value_clone_bytes(value, extra_bytes) else {
            return false;
        };
        self.reserve(0, 0, bytes)
    }

    fn reserve_auxiliary_clone(&mut self, bytes: usize) -> bool {
        self.reserve(0, 0, bytes)
    }

    fn value_clone_bytes(&mut self, value: &Value, extra_bytes: usize) -> Option<usize> {
        if self.exhausted {
            return None;
        }
        let remaining = self.limits.cloned_bytes.saturating_sub(self.cloned_bytes);
        let Some(available) = remaining.checked_sub(extra_bytes) else {
            self.exhausted = true;
            return None;
        };
        let Some(bytes) = estimate_clone_bytes(value, available) else {
            self.exhausted = true;
            return None;
        };
        match bytes.checked_add(extra_bytes) {
            Some(total) => Some(total),
            None => {
                self.exhausted = true;
                None
            }
        }
    }

    fn reserve(&mut self, nodes: usize, edges: usize, cloned_bytes: usize) -> bool {
        if self.exhausted {
            return false;
        }
        let Some(next_nodes) = self.nodes.checked_add(nodes) else {
            self.exhausted = true;
            return false;
        };
        let Some(next_edges) = self.edges.checked_add(edges) else {
            self.exhausted = true;
            return false;
        };
        let Some(next_bytes) = self.cloned_bytes.checked_add(cloned_bytes) else {
            self.exhausted = true;
            return false;
        };
        if next_nodes > self.limits.nodes
            || next_edges > self.limits.edges
            || next_bytes > self.limits.cloned_bytes
        {
            self.exhausted = true;
            return false;
        }
        self.nodes = next_nodes;
        self.edges = next_edges;
        self.cloned_bytes = next_bytes;
        true
    }
}

fn estimate_clone_bytes(value: &Value, available: usize) -> Option<usize> {
    fn add(total: &mut usize, amount: usize, available: usize) -> Option<()> {
        *total = total.checked_add(amount)?;
        (*total <= available).then_some(())
    }

    fn visit(value: &Value, total: &mut usize, available: usize) -> Option<()> {
        match value {
            Value::Null => add(total, 1, available),
            Value::Bool(_) => add(total, std::mem::size_of::<bool>(), available),
            Value::Number(_) => add(total, std::mem::size_of::<serde_json::Number>(), available),
            Value::String(value) => add(total, value.len(), available),
            Value::Array(values) => {
                add(
                    total,
                    values.len().saturating_mul(std::mem::size_of::<Value>()),
                    available,
                )?;
                for value in values {
                    visit(value, total, available)?;
                }
                Some(())
            }
            Value::Object(values) => {
                add(
                    total,
                    values.len().saturating_mul(
                        std::mem::size_of::<String>() + std::mem::size_of::<Value>(),
                    ),
                    available,
                )?;
                for (key, value) in values {
                    add(total, key.len(), available)?;
                    visit(value, total, available)?;
                }
                Some(())
            }
        }
    }

    let mut total = 0;
    visit(value, &mut total, available)?;
    Some(total)
}

#[derive(Clone, Debug)]
pub(crate) struct WorkflowEdge {
    pub link_id: Option<String>,
    pub source_id: String,
    pub source_slot: usize,
    pub target_id: String,
    pub target_slot: usize,
    pub link_type: String,
}

#[derive(Clone, Copy)]
enum BorrowedId<'a> {
    String(&'a str),
    Signed(i64),
    Unsigned(u64),
}

impl BorrowedId<'_> {
    fn owned_len(&self) -> usize {
        match self {
            Self::String(value) => value.len(),
            Self::Signed(value) => {
                usize::from(value.is_negative()) + decimal_len(value.unsigned_abs())
            }
            Self::Unsigned(value) => decimal_len(*value),
        }
    }

    fn into_owned(self) -> String {
        match self {
            Self::String(value) => value.to_string(),
            Self::Signed(value) => value.to_string(),
            Self::Unsigned(value) => value.to_string(),
        }
    }

    fn equals(self, other: Self) -> bool {
        match (self, other) {
            (Self::String(left), Self::String(right)) => left == right,
            (Self::Signed(left), Self::Signed(right)) => left == right,
            (Self::Unsigned(left), Self::Unsigned(right)) => left == right,
            (Self::Signed(left), Self::Unsigned(right))
            | (Self::Unsigned(right), Self::Signed(left)) => {
                u64::try_from(left).is_ok_and(|left| left == right)
            }
            (Self::String(left), Self::Signed(right))
            | (Self::Signed(right), Self::String(left)) => left.parse::<i64>() == Ok(right),
            (Self::String(left), Self::Unsigned(right))
            | (Self::Unsigned(right), Self::String(left)) => left.parse::<u64>() == Ok(right),
        }
    }
}

/// How a link id and an entry of an output's `linkIds` are looked up, so that
/// two ids share a key exactly when [`BorrowedId::equals`] says they match.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum OutputLinkKey<'a> {
    Text(&'a str),
    Number(i128),
    /// A string entry that parses to a number: only a numeric link id matches it.
    NumericText(i128),
}

fn numeric_text(text: &str) -> Option<i128> {
    text.parse::<i64>()
        .map(i128::from)
        .or_else(|_| text.parse::<u64>().map(i128::from))
        .ok()
}

impl<'a> BorrowedId<'a> {
    fn link_keys(self) -> [Option<OutputLinkKey<'a>>; 2] {
        let number = |value: i128| {
            [
                Some(OutputLinkKey::Number(value)),
                Some(OutputLinkKey::NumericText(value)),
            ]
        };
        match self {
            Self::String(value) => [
                Some(OutputLinkKey::Text(value)),
                numeric_text(value).map(OutputLinkKey::Number),
            ],
            Self::Signed(value) => number(value.into()),
            Self::Unsigned(value) => number(value.into()),
        }
    }

    fn listed_keys(self) -> [Option<OutputLinkKey<'a>>; 2] {
        match self {
            Self::String(value) => [
                Some(OutputLinkKey::Text(value)),
                numeric_text(value).map(OutputLinkKey::NumericText),
            ],
            Self::Signed(value) => [Some(OutputLinkKey::Number(value.into())), None],
            Self::Unsigned(value) => [Some(OutputLinkKey::Number(value.into())), None],
        }
    }
}

/// The first output slot listing each link id that a definition's output
/// boundary links ask about. Only those ids are kept, so the map grows with the
/// saved links and not with the length of `linkIds`.
struct OutputSlots<'a>(HashMap<OutputLinkKey<'a>, Option<usize>>);

impl<'a> OutputSlots<'a> {
    fn new(links: &'a [Value], output_id: &str, outputs: &'a Value) -> Self {
        let mut slots = links
            .iter()
            .filter_map(|link| output_boundary_link_id(link, output_id))
            .flat_map(|id| id.link_keys().into_iter().flatten())
            .map(|key| (key, None))
            .collect::<HashMap<_, _>>();
        let outputs = match outputs {
            Value::Array(outputs) => outputs.as_slice(),
            output @ Value::Object(_) => std::slice::from_ref(output),
            _ => &[],
        };
        for (slot, output) in outputs.iter().enumerate() {
            let listed = output
                .get("linkIds")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(borrowed_id);
            for key in listed.flat_map(|id| id.listed_keys().into_iter().flatten()) {
                if let Some(first) = slots.get_mut(&key) {
                    first.get_or_insert(slot);
                }
            }
        }
        Self(slots)
    }

    fn get(&self, link_id: BorrowedId<'_>) -> Option<usize> {
        link_id
            .link_keys()
            .into_iter()
            .flatten()
            .filter_map(|key| self.0.get(&key).copied().flatten())
            .min()
    }
}

/// A subgraph definition, with its output slots read once for all instances.
struct Definition<'a> {
    value: &'a Value,
    output_slots: OnceCell<OutputSlots<'a>>,
}

/// What `flatten_container` needs when the container is a subgraph definition.
struct Boundary<'d, 'a> {
    input_id: String,
    output_id: String,
    output_slots: &'d OnceCell<OutputSlots<'a>>,
}

struct BorrowedWorkflowEdge<'a> {
    link_id: Option<BorrowedId<'a>>,
    source_id: BorrowedId<'a>,
    source_slot: usize,
    target_id: BorrowedId<'a>,
    target_slot: usize,
    link_type: &'a str,
}

struct BorrowedUeLink<'a> {
    source_id: BorrowedId<'a>,
    source_slot: usize,
    target_id: BorrowedId<'a>,
    target_slot: usize,
    controller_id: BorrowedId<'a>,
    link_type: &'a str,
}

struct UeLink {
    source_id: String,
    source_slot: usize,
    target_id: String,
    target_slot: usize,
    controller_id: String,
    link_type: String,
}

impl BorrowedUeLink<'_> {
    fn into_owned(self) -> UeLink {
        UeLink {
            source_id: self.source_id.into_owned(),
            source_slot: self.source_slot,
            target_id: self.target_id.into_owned(),
            target_slot: self.target_slot,
            controller_id: self.controller_id.into_owned(),
            link_type: self.link_type.to_string(),
        }
    }
}

impl BorrowedWorkflowEdge<'_> {
    fn into_owned(self) -> WorkflowEdge {
        WorkflowEdge {
            link_id: self.link_id.map(BorrowedId::into_owned),
            source_id: self.source_id.into_owned(),
            source_slot: self.source_slot,
            target_id: self.target_id.into_owned(),
            target_slot: self.target_slot,
            link_type: self.link_type.to_string(),
        }
    }
}

pub(crate) struct NormalizedWorkflow {
    pub nodes: Vec<Value>,
    pub edges: Vec<WorkflowEdge>,
    pub blocked_wireless_targets: HashSet<(String, usize)>,
}

#[derive(Clone)]
struct BoundaryTarget {
    link_id: Option<String>,
    node_id: String,
    slot: usize,
    link_type: String,
}

#[derive(Clone)]
struct BoundarySource {
    node_id: String,
    slot: usize,
    link_type: String,
}

struct WorkflowFragment {
    nodes: HashMap<String, Value>,
    edges: Vec<WorkflowEdge>,
    blocked_wireless_targets: HashSet<(String, usize)>,
    input_targets: HashMap<usize, Vec<BoundaryTarget>>,
    output_sources: HashMap<usize, Vec<BoundarySource>>,
}

pub(crate) fn normalize_workflow(workflow: &Value) -> Option<NormalizedWorkflow> {
    normalize_workflow_with_limits(workflow, ExpansionLimits::default())
}

fn normalize_workflow_with_limits(
    workflow: &Value,
    limits: ExpansionLimits,
) -> Option<NormalizedWorkflow> {
    let definitions = workflow
        .get("definitions")
        .and_then(|value| value.get("subgraphs"))
        .and_then(Value::as_array)
        .map(|subgraphs| {
            subgraphs
                .iter()
                .filter_map(|value| {
                    let definition = Definition {
                        value,
                        output_slots: OnceCell::new(),
                    };
                    value_id(value.get("id")?).map(|id| (id, definition))
                })
                .collect::<HashMap<_, _>>()
        })
        .unwrap_or_default();

    let mut stack = Vec::new();
    let mut budget = ExpansionBudget::new(limits);
    let fragment = flatten_container(workflow, &definitions, "", None, &mut stack, 0, &mut budget)?;
    Some(NormalizedWorkflow {
        nodes: fragment.nodes.into_values().collect(),
        edges: fragment.edges,
        blocked_wireless_targets: fragment.blocked_wireless_targets,
    })
}

fn flatten_container<'a>(
    container: &'a Value,
    definitions: &HashMap<String, Definition<'a>>,
    prefix: &str,
    boundary: Option<Boundary<'_, 'a>>,
    stack: &mut Vec<String>,
    depth: usize,
    budget: &mut ExpansionBudget,
) -> Option<WorkflowFragment> {
    let source_nodes = container.get("nodes")?.as_array()?;
    let mut local_ids = HashMap::new();
    let mut nodes = HashMap::new();

    for source_node in source_nodes {
        let Some(local_id) = source_node.get("id").and_then(value_id) else {
            continue;
        };
        let namespaced_id = namespace_id(prefix, &local_id);
        if !budget.reserve_node(source_node, namespaced_id.len()) {
            return None;
        }
        let mut node = source_node.clone();
        let Some(object) = node.as_object_mut() else {
            continue;
        };
        object.insert("id".to_string(), Value::String(namespaced_id.clone()));
        local_ids.insert(local_id, namespaced_id.clone());
        nodes.insert(namespaced_id, node);
    }

    let (input_id, output_id, output_slots) = boundary
        .map(|boundary| {
            (
                Some(boundary.input_id),
                Some(boundary.output_id),
                Some(boundary.output_slots),
            )
        })
        .unwrap_or_default();
    let mut edges = Vec::new();
    if let Some(raw_edges) = container.get("links").and_then(Value::as_array) {
        for raw_edge in raw_edges {
            let Some(raw_edge) = parse_borrowed_edge(raw_edge).or_else(|| {
                let output_id = output_id.as_deref()?;
                let link_id = output_boundary_link_id(raw_edge, output_id)?;
                let outputs = container.get("outputs")?;
                // Built at the first link that needs it; most definitions have none.
                let output_slot = output_slots?
                    .get_or_init(|| OutputSlots::new(raw_edges, output_id, outputs))
                    .get(link_id)?;
                parse_borrowed_output_boundary_edge(raw_edge, link_id, output_slot)
            }) else {
                continue;
            };
            if !budget.reserve_raw_edge(&raw_edge) {
                return None;
            }
            let mut edge = raw_edge.into_owned();
            let mapped_source = map_endpoint(
                &edge.source_id,
                &local_ids,
                input_id.as_deref(),
                output_id.as_deref(),
            );
            let mapped_target = map_endpoint(
                &edge.target_id,
                &local_ids,
                input_id.as_deref(),
                output_id.as_deref(),
            );
            let source_changed = mapped_source != edge.source_id;
            let target_changed = mapped_target != edge.target_id;
            let replacement_bytes = usize::from(source_changed) * mapped_source.len()
                + usize::from(target_changed) * mapped_target.len();
            if !budget.reserve_auxiliary_clone(replacement_bytes) {
                return None;
            }
            let source_replacement = source_changed.then(|| mapped_source.to_string());
            let target_replacement = target_changed.then(|| mapped_target.to_string());
            if let Some(source) = source_replacement {
                edge.source_id = source;
            }
            if let Some(target) = target_replacement {
                edge.target_id = target;
            }
            edges.push(edge);
        }
    }

    let mut blocked_wireless_targets = HashSet::new();
    if !append_resolved_ue_edges(
        container,
        &local_ids,
        input_id.as_deref(),
        output_id.as_deref(),
        &nodes,
        &mut edges,
        &mut blocked_wireless_targets,
        budget,
    ) {
        return None;
    }

    let mut instance_ids = nodes
        .iter()
        .filter_map(|(id, node)| {
            let definition_id = node.get("type")?.as_str()?;
            definitions.contains_key(definition_id).then(|| id.clone())
        })
        .collect::<Vec<_>>();
    instance_ids.sort_by(|left, right| compare_node_ids(left, right));

    for instance_id in instance_ids {
        let Some(instance) = nodes.get(&instance_id) else {
            continue;
        };
        if is_muted(instance) || depth >= MAX_SUBGRAPH_DEPTH {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        }
        if is_bypassed(instance) {
            if bypass_instance(instance, &instance_id, &mut edges, budget) {
                nodes.remove(&instance_id);
            } else {
                block_instance_inputs(&mut edges, &instance_id);
            }
            continue;
        }

        let Some(definition_id) = instance.get("type").and_then(Value::as_str) else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };
        if stack.iter().any(|id| id == definition_id) {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        }
        let Some(Definition {
            value: definition,
            output_slots,
        }) = definitions.get(definition_id)
        else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };
        let Some(definition_input_id) = definition
            .get("inputNode")
            .and_then(|value| value.get("id"))
            .and_then(value_id)
        else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };
        let Some(definition_output_id) = definition
            .get("outputNode")
            .and_then(|value| value.get("id"))
            .and_then(value_id)
        else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };

        stack.push(definition_id.to_string());
        let child = flatten_container(
            definition,
            definitions,
            &instance_id,
            Some(Boundary {
                input_id: definition_input_id,
                output_id: definition_output_id,
                output_slots,
            }),
            stack,
            depth + 1,
            budget,
        );
        stack.pop();
        let Some(mut child) = child else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };

        let blocked_instance_slots = blocked_wireless_targets
            .iter()
            .filter_map(|(node_id, slot)| (node_id == &instance_id).then_some(*slot))
            .collect::<Vec<_>>();
        blocked_wireless_targets.retain(|(node_id, _)| node_id != &instance_id);
        block_child_inputs(
            &blocked_instance_slots,
            &mut child.nodes,
            &mut child.edges,
            &child.input_targets,
            &mut child.blocked_wireless_targets,
        );

        clear_unlinked_boundary_input_links(
            instance,
            definition,
            &mut child.nodes,
            &mut child.edges,
            &child.input_targets,
        );

        if !apply_instance_widget_overrides(
            instance,
            definition,
            &instance_id,
            &mut child.nodes,
            &child.input_targets,
            budget,
        ) {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        }

        let incoming = edges
            .iter()
            .filter(|edge| edge.target_id == instance_id)
            .collect::<Vec<_>>();
        let outgoing = edges
            .iter()
            .filter(|edge| edge.source_id == instance_id)
            .collect::<Vec<_>>();

        let Some(input_bindings) =
            bind_instance_inputs(instance, definition, &incoming, &child, budget)
        else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };
        let Some(output_bindings) =
            bind_instance_outputs(instance, definition, &outgoing, &child, budget)
        else {
            block_instance_inputs(&mut edges, &instance_id);
            continue;
        };

        edges.retain(|edge| edge.source_id != instance_id && edge.target_id != instance_id);
        edges.extend(child.edges);
        edges.extend(input_bindings);
        edges.extend(output_bindings);
        blocked_wireless_targets.extend(child.blocked_wireless_targets);
        nodes.remove(&instance_id);
        nodes.extend(child.nodes);
    }

    let mut input_targets: HashMap<usize, Vec<BoundaryTarget>> = HashMap::new();
    let mut output_sources: HashMap<usize, Vec<BoundarySource>> = HashMap::new();
    let mut retained_edges = Vec::with_capacity(edges.len());
    for edge in edges {
        if edge.source_id == INPUT_BOUNDARY {
            let cloned_bytes = edge.link_id.as_ref().map_or(0, String::len)
                + edge.target_id.len()
                + edge.link_type.len();
            if !budget.reserve_auxiliary_clone(cloned_bytes) {
                return None;
            }
            input_targets
                .entry(edge.source_slot)
                .or_default()
                .push(BoundaryTarget {
                    link_id: edge.link_id.clone(),
                    node_id: edge.target_id.clone(),
                    slot: edge.target_slot,
                    link_type: edge.link_type.clone(),
                });
            continue;
        }
        if edge.target_id == OUTPUT_BOUNDARY {
            let cloned_bytes = edge.source_id.len() + edge.link_type.len();
            if !budget.reserve_auxiliary_clone(cloned_bytes) {
                return None;
            }
            output_sources
                .entry(edge.target_slot)
                .or_default()
                .push(BoundarySource {
                    node_id: edge.source_id.clone(),
                    slot: edge.source_slot,
                    link_type: edge.link_type.clone(),
                });
            continue;
        }
        if edge.source_id != OUTPUT_BOUNDARY && edge.target_id != INPUT_BOUNDARY {
            retained_edges.push(edge);
        }
    }

    Some(WorkflowFragment {
        nodes,
        edges: retained_edges,
        blocked_wireless_targets,
        input_targets,
        output_sources,
    })
}

fn block_child_inputs(
    blocked_slots: &[usize],
    nodes: &mut HashMap<String, Value>,
    edges: &mut Vec<WorkflowEdge>,
    input_targets: &HashMap<usize, Vec<BoundaryTarget>>,
    blocked_wireless_targets: &mut HashSet<(String, usize)>,
) {
    for slot in blocked_slots {
        let Some(targets) = input_targets.get(slot) else {
            continue;
        };
        for target in targets {
            edges
                .retain(|edge| edge.target_id != target.node_id || edge.target_slot != target.slot);
            blocked_wireless_targets.insert((target.node_id.clone(), target.slot));
            if let Some(input) = nodes
                .get_mut(&target.node_id)
                .and_then(Value::as_object_mut)
                .and_then(|node| node.get_mut("inputs"))
                .and_then(Value::as_array_mut)
                .and_then(|inputs| inputs.get_mut(target.slot))
                .and_then(Value::as_object_mut)
            {
                input.insert("link".to_string(), Value::Null);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn append_resolved_ue_edges(
    container: &Value,
    local_ids: &HashMap<String, String>,
    input_id: Option<&str>,
    output_id: Option<&str>,
    nodes: &HashMap<String, Value>,
    edges: &mut Vec<WorkflowEdge>,
    blocked_wireless_targets: &mut HashSet<(String, usize)>,
    budget: &mut ExpansionBudget,
) -> bool {
    let Some(raw_links) = container
        .get("extra")
        .and_then(|extra| extra.get("ue_links"))
        .and_then(Value::as_array)
    else {
        return true;
    };

    for (node_id, node) in nodes {
        let input_count = node
            .get("inputs")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        for slot in 0..input_count {
            if !budget.reserve_wireless_block(node_id) {
                return false;
            }
            blocked_wireless_targets.insert((node_id.clone(), slot));
        }
    }

    let mut candidates: HashMap<(String, usize), Option<WorkflowEdge>> = HashMap::new();

    for raw_link in raw_links {
        let Some(raw_link) = parse_borrowed_ue_link(raw_link) else {
            if !budget.reserve(0, 1, 0) {
                return false;
            }
            continue;
        };
        if !budget.reserve_raw_ue_link(&raw_link) {
            return false;
        }

        let mut link = raw_link.into_owned();
        let mapped_source = map_endpoint(&link.source_id, local_ids, input_id, output_id);
        let mapped_target = map_endpoint(&link.target_id, local_ids, input_id, output_id);
        let mapped_controller = local_ids.get(&link.controller_id);

        let source_changed = mapped_source != link.source_id;
        let target_changed = mapped_target != link.target_id;
        let controller_changed = mapped_controller.is_some_and(|id| id != &link.controller_id);
        let replacement_bytes = usize::from(source_changed) * mapped_source.len()
            + usize::from(target_changed) * mapped_target.len()
            + mapped_controller
                .filter(|_| controller_changed)
                .map_or(0, |id| id.len());
        if !budget.reserve_auxiliary_clone(replacement_bytes) {
            return false;
        }
        let source_replacement = source_changed.then(|| mapped_source.to_string());
        let target_replacement = target_changed.then(|| mapped_target.to_string());
        let controller_replacement = mapped_controller.filter(|_| controller_changed).cloned();
        if let Some(source) = source_replacement {
            link.source_id = source;
        }
        if let Some(target) = target_replacement {
            link.target_id = target;
        }
        if let Some(controller) = controller_replacement {
            link.controller_id = controller;
        }

        if edges
            .iter()
            .any(|edge| edge.target_id == link.target_id && edge.target_slot == link.target_slot)
        {
            continue;
        }
        if !endpoint_slot_exists(nodes, &link.target_id, link.target_slot, false, container) {
            continue;
        }
        if !budget.reserve_auxiliary_clone(link.target_id.len()) {
            return false;
        }
        let target = (link.target_id.clone(), link.target_slot);
        if mapped_controller.is_none()
            || !endpoint_slot_exists(nodes, &link.source_id, link.source_slot, true, container)
            || !endpoint_is_active(nodes, &link.source_id)
            || !endpoint_is_active(nodes, &link.target_id)
            || !endpoint_is_active(nodes, &link.controller_id)
        {
            candidates.insert(target, None);
            continue;
        }

        let edge = WorkflowEdge {
            link_id: None,
            source_id: link.source_id,
            source_slot: link.source_slot,
            target_id: link.target_id,
            target_slot: link.target_slot,
            link_type: link.link_type,
        };
        match candidates.entry(target) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Some(edge));
            }
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                let is_duplicate = entry.get().as_ref().is_some_and(|existing| {
                    existing.source_id == edge.source_id
                        && existing.source_slot == edge.source_slot
                        && existing.link_type == edge.link_type
                });
                if !is_duplicate {
                    entry.insert(None);
                }
            }
        }
    }

    for (target, edge) in candidates {
        if let Some(edge) = edge {
            edges.push(edge);
        } else {
            blocked_wireless_targets.insert(target);
        }
    }
    true
}

fn endpoint_slot_exists(
    nodes: &HashMap<String, Value>,
    node_id: &str,
    slot: usize,
    source: bool,
    container: &Value,
) -> bool {
    if source && node_id == INPUT_BOUNDARY {
        return container
            .get("inputs")
            .and_then(Value::as_array)
            .is_some_and(|inputs| slot < inputs.len());
    }
    if !source && node_id == OUTPUT_BOUNDARY {
        return container
            .get("outputs")
            .and_then(Value::as_array)
            .is_some_and(|outputs| slot < outputs.len());
    }
    let slots_key = if source { "outputs" } else { "inputs" };
    nodes
        .get(node_id)
        .and_then(|node| node.get(slots_key))
        .and_then(Value::as_array)
        .is_some_and(|slots| slot < slots.len())
}

fn endpoint_is_active(nodes: &HashMap<String, Value>, node_id: &str) -> bool {
    if node_id == INPUT_BOUNDARY || node_id == OUTPUT_BOUNDARY {
        return true;
    }
    nodes
        .get(node_id)
        .is_some_and(|node| !is_muted(node) && !is_bypassed(node))
}

fn clear_unlinked_boundary_input_links(
    instance: &Value,
    definition: &Value,
    nodes: &mut HashMap<String, Value>,
    edges: &mut Vec<WorkflowEdge>,
    input_targets: &HashMap<usize, Vec<BoundaryTarget>>,
) {
    let Some(instance_inputs) = instance.get("inputs").and_then(Value::as_array) else {
        return;
    };
    let Some(definition_inputs) = definition.get("inputs").and_then(Value::as_array) else {
        return;
    };

    for (definition_slot, definition_input) in definition_inputs.iter().enumerate() {
        let Some(input_name) = definition_input.get("name").and_then(Value::as_str) else {
            continue;
        };
        let instance_input = instance_inputs
            .iter()
            .find(|input| input.get("name").and_then(Value::as_str) == Some(input_name));
        if instance_input
            .and_then(|input| input.get("link"))
            .is_some_and(|link| !link.is_null())
        {
            continue;
        }
        let Some(targets) = input_targets.get(&definition_slot) else {
            continue;
        };

        for target in targets {
            edges
                .retain(|edge| edge.target_id != target.node_id || edge.target_slot != target.slot);
            if let Some(input) = nodes
                .get_mut(&target.node_id)
                .and_then(Value::as_object_mut)
                .and_then(|node| node.get_mut("inputs"))
                .and_then(Value::as_array_mut)
                .and_then(|inputs| inputs.get_mut(target.slot))
                .and_then(Value::as_object_mut)
            {
                input.insert("link".to_string(), Value::Null);
            }
        }
    }
}

fn block_instance_inputs(edges: &mut Vec<WorkflowEdge>, instance_id: &str) {
    edges.retain(|edge| edge.target_id != instance_id);
}

fn bypass_instance(
    instance: &Value,
    instance_id: &str,
    edges: &mut Vec<WorkflowEdge>,
    budget: &mut ExpansionBudget,
) -> bool {
    let Some(inputs) = instance.get("inputs").and_then(Value::as_array) else {
        return false;
    };
    let Some(outputs) = instance.get("outputs").and_then(Value::as_array) else {
        return false;
    };
    let incoming = edges
        .iter()
        .enumerate()
        .filter(|(_, edge)| edge.target_id == instance_id)
        .collect::<Vec<_>>();
    let outgoing = edges
        .iter()
        .enumerate()
        .filter(|(_, edge)| edge.source_id == instance_id)
        .collect::<Vec<_>>();
    if outgoing.is_empty() {
        return false;
    }

    let mut rewrites = Vec::with_capacity(outgoing.len());
    for (outgoing_index, outgoing_edge) in outgoing {
        let Some(output_type) = outputs
            .get(outgoing_edge.source_slot)
            .and_then(|output| output.get("type"))
            .and_then(Value::as_str)
        else {
            return false;
        };
        let mut candidates = incoming.iter().filter(|(_, incoming_edge)| {
            inputs
                .get(incoming_edge.target_slot)
                .and_then(|input| input.get("type"))
                .and_then(Value::as_str)
                == Some(output_type)
        });
        let Some((_, source)) = candidates.next() else {
            return false;
        };
        if candidates.next().is_some() {
            return false;
        }
        let link_type = stronger_link_type(&source.link_type, &outgoing_edge.link_type);
        if !budget.reserve_auxiliary_clone(source.source_id.len() + link_type.len()) {
            return false;
        }
        rewrites.push((
            outgoing_index,
            source.source_id.clone(),
            source.source_slot,
            link_type,
        ));
    }

    for (index, source_id, source_slot, link_type) in rewrites {
        let edge = &mut edges[index];
        edge.source_id = source_id;
        edge.source_slot = source_slot;
        edge.link_type = link_type;
    }
    edges.retain(|edge| edge.target_id != instance_id);
    true
}

fn bind_instance_inputs(
    instance: &Value,
    definition: &Value,
    incoming: &[&WorkflowEdge],
    child: &WorkflowFragment,
    budget: &mut ExpansionBudget,
) -> Option<Vec<WorkflowEdge>> {
    let instance_inputs = instance.get("inputs").and_then(Value::as_array);
    let definition_inputs = definition.get("inputs").and_then(Value::as_array)?;
    let mut bindings = Vec::new();

    for edge in incoming {
        let input_name = instance_inputs
            .and_then(|inputs| inputs.get(edge.target_slot))
            .and_then(|input| input.get("name"))
            .and_then(Value::as_str)?;
        let definition_slot = definition_inputs
            .iter()
            .position(|input| input.get("name").and_then(Value::as_str) == Some(input_name))?;
        let targets = child.input_targets.get(&definition_slot)?;
        if targets.is_empty() {
            return None;
        }
        for target in targets {
            let binding = WorkflowEdge {
                link_id: target.link_id.clone(),
                source_id: edge.source_id.clone(),
                source_slot: edge.source_slot,
                target_id: target.node_id.clone(),
                target_slot: target.slot,
                link_type: stronger_link_type(&edge.link_type, &target.link_type),
            };
            if !budget.reserve_edge(&binding) {
                return None;
            }
            bindings.push(binding);
        }
    }

    Some(bindings)
}

fn bind_instance_outputs(
    instance: &Value,
    definition: &Value,
    outgoing: &[&WorkflowEdge],
    child: &WorkflowFragment,
    budget: &mut ExpansionBudget,
) -> Option<Vec<WorkflowEdge>> {
    let instance_outputs = instance.get("outputs").and_then(Value::as_array);
    let definition_outputs = definition.get("outputs")?;
    let definition_outputs = match definition_outputs {
        Value::Array(outputs) => outputs.as_slice(),
        output @ Value::Object(_) => std::slice::from_ref(output),
        _ => return None,
    };
    let mut bindings = Vec::new();

    for edge in outgoing {
        let output_name = instance_outputs
            .and_then(|outputs| outputs.get(edge.source_slot))
            .and_then(|output| output.get("name"))
            .and_then(Value::as_str);
        let definition_slot = output_name
            .and_then(|name| {
                definition_outputs
                    .iter()
                    .position(|output| output.get("name").and_then(Value::as_str) == Some(name))
            })
            .unwrap_or(edge.source_slot);
        if definition_slot >= definition_outputs.len() {
            return None;
        }
        let sources = child.output_sources.get(&definition_slot)?;
        if sources.is_empty() {
            return None;
        }
        for source in sources {
            let binding = WorkflowEdge {
                link_id: edge.link_id.clone(),
                source_id: source.node_id.clone(),
                source_slot: source.slot,
                target_id: edge.target_id.clone(),
                target_slot: edge.target_slot,
                link_type: stronger_link_type(&edge.link_type, &source.link_type),
            };
            if !budget.reserve_edge(&binding) {
                return None;
            }
            bindings.push(binding);
        }
    }

    Some(bindings)
}

fn apply_instance_widget_overrides(
    instance: &Value,
    definition: &Value,
    instance_id: &str,
    nodes: &mut HashMap<String, Value>,
    input_targets: &HashMap<usize, Vec<BoundaryTarget>>,
    budget: &mut ExpansionBudget,
) -> bool {
    if instance
        .get("properties")
        .and_then(|value| value.get("proxyWidgets"))
        .is_some()
    {
        return apply_proxy_widget_overrides(instance, instance_id, nodes, budget);
    }

    apply_definition_input_widget_overrides(instance, definition, nodes, input_targets, budget)
}

fn apply_definition_input_widget_overrides(
    instance: &Value,
    definition: &Value,
    nodes: &mut HashMap<String, Value>,
    input_targets: &HashMap<usize, Vec<BoundaryTarget>>,
    budget: &mut ExpansionBudget,
) -> bool {
    let Some(values) = instance.get("widgets_values").and_then(Value::as_array) else {
        return true;
    };
    let Some(definition_inputs) = definition.get("inputs").and_then(Value::as_array) else {
        return true;
    };
    let instance_inputs = instance.get("inputs").and_then(Value::as_array);
    let mut values = values.iter();

    for (definition_slot, definition_input) in definition_inputs.iter().enumerate() {
        let Some(targets) = input_targets.get(&definition_slot) else {
            continue;
        };
        if !targets
            .iter()
            .any(|target| target_widget_name(nodes, target).is_some())
        {
            continue;
        }

        let Some(value) = values.next() else {
            break;
        };
        // ComfyUI uses null instance values to mean "use the definition default".
        if value.is_null() {
            continue;
        }
        let input_name = definition_input.get("name").and_then(Value::as_str);
        if input_name.is_some_and(|name| {
            instance_inputs
                .and_then(|inputs| {
                    inputs
                        .iter()
                        .find(|input| input.get("name").and_then(Value::as_str) == Some(name))
                })
                .and_then(|input| input.get("link"))
                .is_some_and(|link| !link.is_null())
        }) {
            continue;
        }

        for target in targets {
            let Some(widget_name) = target_widget_name(nodes, target) else {
                continue;
            };
            if !budget.reserve_value_clone(value, widget_name.len()) {
                return false;
            }
            let widget_name = widget_name.to_string();
            insert_reserved_widget_override(nodes, &target.node_id, &widget_name, value);
        }
    }

    true
}

fn apply_proxy_widget_overrides(
    instance: &Value,
    instance_id: &str,
    nodes: &mut HashMap<String, Value>,
    budget: &mut ExpansionBudget,
) -> bool {
    let Some(proxy_widgets) = instance
        .get("properties")
        .and_then(|value| value.get("proxyWidgets"))
        .and_then(Value::as_array)
    else {
        return true;
    };
    let Some(values) = instance.get("widgets_values").and_then(Value::as_array) else {
        return true;
    };

    for (proxy, value) in proxy_widgets.iter().zip(values) {
        // ComfyUI uses null instance values to mean "use the definition default".
        if value.is_null() {
            continue;
        }
        let Some(proxy) = proxy.as_array() else {
            continue;
        };
        let (Some(node_id), Some(widget_name)) = (
            proxy.first().and_then(value_id),
            proxy.get(1).and_then(Value::as_str),
        ) else {
            continue;
        };
        let target_id = namespace_id(instance_id, &node_id);
        if !nodes.contains_key(&target_id) {
            continue;
        }
        if !insert_widget_override(nodes, &target_id, widget_name, value, budget) {
            return false;
        }
    }
    true
}

fn insert_widget_override(
    nodes: &mut HashMap<String, Value>,
    target_id: &str,
    widget_name: &str,
    value: &Value,
    budget: &mut ExpansionBudget,
) -> bool {
    if !budget.reserve_value_clone(value, widget_name.len()) {
        return false;
    }
    insert_reserved_widget_override(nodes, target_id, widget_name, value);
    true
}

fn insert_reserved_widget_override(
    nodes: &mut HashMap<String, Value>,
    target_id: &str,
    widget_name: &str,
    value: &Value,
) {
    let Some(target) = nodes.get_mut(target_id).and_then(Value::as_object_mut) else {
        return;
    };
    let overrides = target
        .entry("_widget_overrides".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Some(overrides) = overrides.as_object_mut() {
        overrides.insert(widget_name.to_string(), value.clone());
    }
}

fn target_widget_name<'a>(
    nodes: &'a HashMap<String, Value>,
    target: &BoundaryTarget,
) -> Option<&'a str> {
    nodes
        .get(&target.node_id)?
        .get("inputs")?
        .as_array()?
        .get(target.slot)?
        .get("widget")?
        .get("name")?
        .as_str()
}

/// One saved link, in either the array or the object form, as an owned edge.
pub(crate) fn parse_workflow_edge(value: &Value) -> Option<WorkflowEdge> {
    parse_borrowed_edge(value).map(BorrowedWorkflowEdge::into_owned)
}

fn parse_borrowed_edge(value: &Value) -> Option<BorrowedWorkflowEdge<'_>> {
    if let Some(edge) = value.as_array() {
        return Some(BorrowedWorkflowEdge {
            link_id: edge.first().and_then(borrowed_id),
            source_id: borrowed_id(edge.get(1)?)?,
            source_slot: value_usize(edge.get(2)?)?,
            target_id: borrowed_id(edge.get(3)?)?,
            target_slot: value_usize(edge.get(4)?)?,
            link_type: edge.get(5).and_then(Value::as_str).unwrap_or("*"),
        });
    }

    Some(BorrowedWorkflowEdge {
        link_id: value.get("id").and_then(borrowed_id),
        source_id: borrowed_id(value.get("origin_id")?)?,
        source_slot: value_usize(value.get("origin_slot")?)?,
        target_id: borrowed_id(value.get("target_id")?)?,
        target_slot: value_usize(value.get("target_slot")?)?,
        link_type: value.get("type").and_then(Value::as_str).unwrap_or("*"),
    })
}

/// The id of a link saved into the container's outputs with slot -1, which only
/// an output's `linkIds` can place.
fn output_boundary_link_id<'a>(value: &'a Value, output_id: &str) -> Option<BorrowedId<'a>> {
    let target_id = borrowed_id(value.get("target_id")?)?;
    if !target_id.equals(BorrowedId::String(output_id))
        || value.get("target_slot")?.as_i64() != Some(-1)
    {
        return None;
    }
    borrowed_id(value.get("id")?)
}

fn parse_borrowed_output_boundary_edge<'a>(
    value: &'a Value,
    link_id: BorrowedId<'a>,
    output_slot: usize,
) -> Option<BorrowedWorkflowEdge<'a>> {
    Some(BorrowedWorkflowEdge {
        link_id: Some(link_id),
        source_id: borrowed_id(value.get("origin_id")?)?,
        source_slot: value_usize(value.get("origin_slot")?)?,
        target_id: borrowed_id(value.get("target_id")?)?,
        target_slot: output_slot,
        link_type: value.get("type").and_then(Value::as_str).unwrap_or("*"),
    })
}

fn parse_borrowed_ue_link(value: &Value) -> Option<BorrowedUeLink<'_>> {
    Some(BorrowedUeLink {
        source_id: borrowed_id(value.get("upstream")?)?,
        source_slot: value_usize(value.get("upstream_slot")?)?,
        target_id: borrowed_id(value.get("downstream")?)?,
        target_slot: value_usize(value.get("downstream_slot")?)?,
        controller_id: borrowed_id(value.get("controller")?)?,
        link_type: value.get("type")?.as_str()?,
    })
}

fn map_endpoint<'a>(
    id: &'a str,
    local_ids: &'a HashMap<String, String>,
    input_id: Option<&'a str>,
    output_id: Option<&'a str>,
) -> &'a str {
    if input_id == Some(id) {
        return INPUT_BOUNDARY;
    }
    if output_id == Some(id) {
        return OUTPUT_BOUNDARY;
    }
    local_ids.get(id).map(String::as_str).unwrap_or(id)
}

fn namespace_id(prefix: &str, id: &str) -> String {
    if prefix.is_empty() {
        id.to_string()
    } else {
        format!("{prefix}:{id}")
    }
}

pub(crate) fn value_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_string)
        .or_else(|| value.as_i64().map(|id| id.to_string()))
        .or_else(|| value.as_u64().map(|id| id.to_string()))
}

fn borrowed_id(value: &Value) -> Option<BorrowedId<'_>> {
    value
        .as_str()
        .map(BorrowedId::String)
        .or_else(|| value.as_i64().map(BorrowedId::Signed))
        .or_else(|| value.as_u64().map(BorrowedId::Unsigned))
}

fn decimal_len(mut value: u64) -> usize {
    let mut len = 1;
    while value >= 10 {
        value /= 10;
        len += 1;
    }
    len
}

fn value_usize(value: &Value) -> Option<usize> {
    value
        .as_u64()
        .and_then(|value| usize::try_from(value).ok())
        .or_else(|| value.as_i64().and_then(|value| usize::try_from(value).ok()))
}

pub(crate) fn is_muted(node: &Value) -> bool {
    node.get("mode").and_then(Value::as_i64) == Some(2)
}

pub(crate) fn is_bypassed(node: &Value) -> bool {
    node.get("mode").and_then(Value::as_i64) == Some(4)
}

fn stronger_link_type<'a>(left: &'a str, right: &'a str) -> String {
    if left.is_empty() || left == "*" {
        right.to_string()
    } else {
        left.to_string()
    }
}

#[cfg(test)]
pub(crate) fn normalized_node_ids(workflow: &Value) -> std::collections::HashSet<String> {
    normalize_workflow(workflow)
        .map(|normalized| {
            normalized
                .nodes
                .iter()
                .filter_map(|node| node.get("id").and_then(value_id))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn normalize_workflow_with_test_limits(
    workflow: &Value,
    nodes: usize,
    edges: usize,
    cloned_bytes: usize,
) -> Option<NormalizedWorkflow> {
    normalize_workflow_with_limits(
        workflow,
        ExpansionLimits {
            nodes,
            edges,
            cloned_bytes,
        },
    )
}
