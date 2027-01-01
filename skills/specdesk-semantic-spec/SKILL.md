---
name: specdesk-semantic-spec
description: Use when writing or reviewing specdesk semantic specs (Stories, Features, Rules, Scenarios, nouns, operations, Lifecycles) through the specdesk MCP tools. Covers deciding what kind of requirement a sentence is, writing it so that it is checked (typed nouns, formulas, Predicates, lists, decision tables, operations with effects, Lifecycles, examples tables), reading what the checks found, and handing over a change set with nothing silently unchecked.
---

# specdesk semantic spec

specdesk stores product requirements as nodes. Structured content (types, formulas, Predicates, decision tables, effects, anchors, examples tables) is machine-checked and is the authority; a Rule's statement is a summary of it.

The goal is a strict spec: every piece of logic is written so that it can be checked, and checked as far as it can be. The tools let you store and merge content that is not fully checked yet. That is patience, not approval: finding and closing those places is part of the job (step 7).

## 1. What kind of requirement is it?

Take one sentence at a time and use the first row that fits. A sentence that fits two rows is usually two Rules.

| The sentence is about | Write | Read |
| --- | --- | --- |
| Something a caller asks the product to do: who may, when it is refused, what it changes or returns | An operation, with Rules anchored on it | [authoring/operations.md](authoring/operations.md) |
| One subject whose state decides what can happen next | A Lifecycle, with Rules anchored on it | [authoring/lifecycles.md](authoring/lifecycles.md) |
| One answer chosen from a combination of conditions | A decision table | [authoring/decision-tables.md](authoring/decision-tables.md) |
| The items of a list: every, some, how many, the first, the newest N, joined | A Predicate or formula over the list | [authoring/lists.md](authoring/lists.md) |
| A computed value, a yes/no condition, or something that must hold for all inputs | A formula, a Predicate, a property | [authoring/calculations.md](authoring/calculations.md) |
| A measured target: speed, availability, size | A noun for the measure, a formula for the limit, a Predicate | [authoring/calculations.md](authoring/calculations.md), "Measured targets" |
| What data looks like: fields, required or not, formats, limits | A typed noun, and a Rule with a `shape` anchor | [authoring/data.md](authoring/data.md) |
| One concrete case | A Scenario, usually with an examples table | [authoring/examples.md](authoring/examples.md) |
| A fact that nothing in the spec could contradict | A Rule that only declares | [authoring.md](authoring.md), section 4 |
| Reasons, scope, taste, wording, what a screen shows | Not logic: notes, a topic or the UI spec | [authoring.md](authoring.md), section 4 |
| Logic that none of these can express | A text Rule that says what is not checked | [authoring.md](authoring.md), section 4 |

## 2. Order of work

1. `get_identity`: what this token may write. A tool you do not see is one you cannot use.
2. Read before writing: `get_semantic_outline`, `search_semantic_nodes`, `find_semantic_names`, and the topics behind the area.
3. Read [authoring.md](authoring.md): sentence patterns, the questions every requirement must answer, granularity, names. Then sort each sentence with the table above and read only the files it names.
4. `open_change_set`, or pick one from `list_change_sets`. Every write names its change set. Before you change something others use, call `get_impact` with `refs`.
5. Write one coherent unit per `write_semantic_nodes` batch: the nouns, operations and Lifecycles, the Feature with its Rules, and Scenarios that demonstrate each Rule. Fix what `validation` in the response lists.
6. `validate_change_set` with `wait: true` until `checks.complete` is true. Fix every error and every known contradiction at its cause.
7. **Close what is not fully checked** ([authoring/checks.md](authoring/checks.md), "Before you hand over"): checks that did not finish, claims that are only sampled, Rules whose logic is only text. Rewrite them until they are checked. Where that is truly impossible, write the reason in the Rule's notes and raise it on a review thread, so that people can see it.
8. `get_changes`, `get_impact`, then `mark_change_set_ready`. Report what is proved, what is not, and why. People approve and merge; no tool does.

## 3. Rules that always hold

- Expected values come from the requirement, never from what a tool computed.
- "No error" is not "checked", and "not blocked" is not "done". Only **proved** means proof; **bounded**, **sampled** and **examples** each say less. Report the level the tool gives, in its words.
- Never make a finding disappear by waiving it, widening a type, weakening a property, or turning structure into text. Change what is wrong, or ask.
- When the requirement does not answer a question, ask on a review thread. Do not pick an answer silently.
- Keep every `id` you read when you write a node back.

## 4. Files

| File | When to read it |
| --- | --- |
| [authoring.md](authoring.md) | Before writing anything: the method |
| `authoring/*.md` | One file per kind of requirement, from the table in section 1. Each has a complete example that a test writes and validates |
| [authoring/operation-details.md](authoring/operation-details.md) | Permission matrices, Lifecycle events of an operation, or a finding on an operation you do not understand |
| [authoring/operation-values.md](authoring/operation-values.md) | Values an outcome gives to the caller, or the system picks itself: a new ID, one of several equally good |
| [authoring/stored-data.md](authoring/stored-data.md) | The first value of stored data, data that something outside decides, whose data it is, or creating something that may exist already |
| [state-claims.md](state-claims.md) | Reading the result of a claim about how the system runs (`claims` of a Rule). Writing one is not open yet |
| [authoring/worked-example.md](authoring/worked-example.md) | Optional: one requirement from its text to the check results |
| [authoring/checks.md](authoring/checks.md) | Reading findings, and before handing over |
| [tools.md](tools.md) | All tools by group, which version each reads, Impact, topics, review threads, chapters |
| [review.md](review.md) | Reviewing a change set, a handoff or someone else's spec |

The tool descriptions give the exact input shapes. Where they differ from these files, follow the tool and report the difference.
