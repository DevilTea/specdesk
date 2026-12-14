---
name: specdesk-semantic-spec
description: Use when authoring or reviewing specdesk semantic specs (Stories, Features, Rules, Scenarios, nouns, Lifecycles) through the specdesk MCP tools, especially structured content such as typed nouns, units, formulas, Predicates, properties, decision tables and examples tables.
---

# specdesk semantic spec

specdesk stores product requirements as semantic nodes. Structured content on a Rule or Scenario (formulas, Predicates, properties, decision tables, invariant anchors with a Predicate, examples tables) is machine-checked and is the authority; a Rule's statement is a one-line summary of it (D261). These documents tell you how to write that content so the checks mean something, and how to review it.

## Which document to read

| Task | Read |
| --- | --- |
| Writing or changing nodes with `write_semantic_nodes` | [authoring.md](authoring.md) |
| Reviewing a change set, a handoff or someone else's structured content | [review.md](review.md), after skimming authoring.md |

## Tools these documents use

- Write: `write_semantic_nodes` (one batch, one transaction).
- Read: `get_semantic_node`, `get_semantic_outline`, `search_semantic_nodes`, `find_semantic_names`.
- Check without writing: `evaluate_expressions`, `validate_change_set`, `replay_event_path`.
- Before and after a change: `get_changes`, `get_impact`, `get_implementation_context`.

The tool descriptions give the exact input shapes; these documents give the method. Where they differ, the tool description is the current contract: report the difference.
