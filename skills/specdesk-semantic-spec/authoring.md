# Authoring: the method

From a requirement sentence to nodes. How to write each kind of content is in `authoring/*.md`; the table in SKILL.md says which file.

## 1. From a requirement sentence to nodes

| Node | What it is |
| --- | --- |
| Story | Who wants what and why. It `motivates` Features |
| Feature | One capability or one usage contract. It holds Rules |
| Rule | One requirement. `parent` is its Feature; `constrains` names other Features or Rules it also constrains, never its own Feature |
| Scenario | One concrete example. It `demonstrates` Rules or Features. Name the Rules: demonstrating a Feature gives its Rules no evidence |
| Noun | One domain term, with a definition and usually a type |
| Operation | One thing a caller asks the product to do, with its parameters and possible outcomes |
| Lifecycle | The states and events of one subject |

**Sentence patterns (EARS).** Rewrite each requirement into one of these patterns first.

| Pattern | Shape | Write it as |
| --- | --- | --- |
| Ubiquitous | "The system shall …" | A Rule with no anchor, with a formula, Predicate or decision table when it computes or decides |
| State-driven | "While <state>, …" | A Rule with an `invariant` anchor on that state |
| Event-driven, caused by a caller | "When <someone asks>, …" | Rules anchored on the operation: `effect` for what changes |
| Event-driven, from outside | "When <it happens>, …" | A Rule with a `data` anchor on the Lifecycle event, or `invariant` when it states what holds right after it |
| Unwanted behaviour | "If <refusal or failure>, then …" | A failure outcome of the operation, with a `condition` or `permission` Rule that gives it |
| Optional feature | "Where <option> is present, …" | A Rule whose condition reads a noun, never a copy of the Feature |
| Complex | "While <state>, when <event>, …" | One Rule per obligation. Leave "only while <state>" to the Lifecycle |

A sentence that fits no pattern usually holds two requirements, or a design decision. Split it or raise it.

**Contracts (Design by Contract).** An anchor says which part of a contract a Rule is.

| Anchor kind | Question | On an operation | On a Lifecycle |
| --- | --- | --- | --- |
| `condition` | May it happen now, given the data? | Yes, with the failure outcome | A conditional event only |
| `permission` | Who may trigger it? | Yes, with the failure outcome | An event |
| `effect` | What does an outcome change or return? | Yes, with that outcome | — |
| `data` | What does the event carry, what follows on the data? | — | An event that no operation triggers |
| `invariant` | What always holds here? | Kept true by an outcome | In a state, or right after an event |
| `choice` | What must a value the system picks itself meet? | Yes, with that outcome: see authoring/operation-values.md | — |
| `shape` | Which fields does the data have? | On a noun: see authoring/data.md | — |

- If an operation triggers a Lifecycle event, anchor on the operation, not on the event.
- Order ("you cannot pay before checkout") is not a `condition`: the Lifecycle already says it, and a Rule that repeats it will drift.
- A Rule with nothing to anchor on is fine. Do not invent a Lifecycle or an event for it.

## 2. Questions every requirement must answer

An answer is a Rule, a table row, a type, or an explicit "does not apply" in the Rule's notes. An unanswered question goes on a review thread, with the options and the one you would pick.

1. **Trigger.** What starts it, and who may?
2. **Missing or invalid input.** What if a value is absent, out of range, in another unit, or stale?
3. **Refusal.** When the condition does not hold: reject, wait, or another path? What does the caller learn?
4. **Failure partway.** What state is left, and can it be retried?
5. **Repetition.** What if the same request arrives twice, late, or out of order?
6. **Limits.** Is there a maximum count, size or time? What happens at it and one past it?
7. **Concurrency.** What if two actors act on the same subject at once?
8. **Ending.** Can the subject always reach an end, and can a user get there without waiting for someone else?
9. **Boundaries.** Which values sit exactly on each threshold, and on which side are they?

## 3. Choosing a representation

Start from the plainest form that the checks can still read.

| The requirement is about | Use | Not |
| --- | --- | --- |
| A computed value | A formula | The same number in several statements |
| A choice from finite conditions | A decision table | Nested `if`, or one Rule per combination |
| What must hold for all inputs | A property, or an `invariant` anchor with a Predicate | Only examples |
| Who may do which operation | `permission` Rules on the operations, or one decision table with an operation column | An enum noun standing for the operations |
| An item judged on its own ("a permission is effective when it is selected, held and allowed") | Scalar nouns for one generic item | A list of all items: it is slower and may not be proved |
| Cases that differ only by values | One Scenario with an examples table | Several Scenarios, or a Rule per case |

**When not to use a Lifecycle.** It governs order, and only that. Do not write one for:

- **A data condition.** "An order over 10,000 needs approval" is a condition or a decision table. States "small order" and "large order" copy data into the model.
- **A permission matrix.** Roles and operations go in a decision table, not in self-loops on every state.
- **A subject with one state**, or states with no events between them.
- **A security or integrity guarantee.** "Tokens are never logged" holds everywhere.
- **Crash recovery and inconsistent storage.** Those are Rules about the failure, not states a user moves through.
- **The working day of the people using the product.** Model the thing the product keeps.
- **A count whose bound is a setting, or elapsed time.** Use named events.

Signs that a Lifecycle is wrong: every state allows every event; state names are values of a field; events exist only so that Rules have an anchor.

## 4. Declared, not logic, or no format yet

Every Rule that ends up as text is one of these three. Decide which one, and make it visible.

- **Only declared.** The statement is true by definition and nothing could contradict it ("a Story has an actor and a goal", "switching the display mode does not change the exported file"). When it is about fields, write a `shape` anchor. Otherwise keep a text Rule and say in `notes` how it is verified. It counts as declared, never as checked.
- **Not logic.** Reasons go in `notes`; sources, sketches and discussion go in a topic linked with `derivedFrom`; what a screen shows goes in the UI spec. A quality that only people can judge (tone, ease of use) is a Rule accepted by a person: say who judges it and against what. Mark a Rule `normalizationNotNeeded: true` only for this kind, when you write it; the mark is part of the Rule, so adding it later makes handoffs stale. It is not a way to hide logic you did not model.
- **Logic with no format yet.** There is no way yet to write: comparing the results of two runs of an operation, or two operations at the same time; following a parent link to any depth; a range from one number to another; a running total in order; calendar dates, months and time zones; taking text apart or joining it; whether a state can be reached given how the data changes. First look for a smaller claim that can be written: "sending twice counts once" is often a condition on an identity already in the list. Write the part you can, and state in `notes` what is not checked and why.

A text Rule with a condition and a result ("a restored name that is in use is refused") is logic. Leaving it as text is a gap, even though nothing reports it.

## 5. Granularity

- One business rule per Rule. Impact lists everyone who refers to a changed Rule, so two rules in one Rule make both sets of readers look affected.
- A Rule holds at most one decision table. Several formulas and Predicates are fine when they belong to the same rule.
- Define each value once and refer to it by name. Do not repeat a total or a threshold in a table, a Predicate or another formula.
- One `invariant` anchor per place on a Rule. To claim several things there, join them with `all`, or split the Rule.

## 6. Naming discipline

Keys of nouns, operations, formulas, Predicates and decision tables share one namespace for the whole Workspace.

- camelCase, starting with a lowercase ASCII letter, letters and digits only, at most 64 characters, in English. Human wording goes in `title`.
- Unique ignoring case. Look with `find_semantic_names` first. Two change sets may each add the same name; the second one to merge is then blocked (`validation.name_duplicate`).
- References are stored as IDs, so renaming breaks nothing **if you keep the element's `id`**. An element written without `id` is matched by its key: a new key without `id` makes a new element and deletes the old one.
- A read shows a name only when writing it back gives the same ID; otherwise it shows the ID. Write data back as you read it.
- Noun keys, field keys and enum values are a data contract: they become field names in JSON Schema and in example data. Rename them only on purpose.
- Not in the namespace: outcome keys, table output and rule keys, property keys and everything inside a Lifecycle. They only need to be unique in their owner.

## 7. Statements, numbers and definitions

- Refer to a noun or Rule with `{{ref:<noun key>}}` instead of repeating its definition. To rewrite a statement, send back the fragments or a string with the markers; the plain display text loses them.
- Mark every number that means something as `{{number:10,000}}`, `{{number:30 minutes}}`, and every number that is not a value (a section, an identifier) as `{{plain:§7.4}}`. Do it when you write the Rule: marking later changes it. Write the structure with the same number as the statement (`>= 30000`, not `> 29999`).
- A number fragment on a Rule with nothing that checks it is `rule.normalization_hint` in `get_coverage`; an unmarked digit is `semantic.text_number_unmarked`.
- A domain term is a noun. Give it a `type` as soon as anything reads it.
- A formula or Predicate lives on the Rule that is its authority; other Rules refer to it by name.
- An interface (a CLI, a file format, an SDK) is a Feature whose Rules are its contract. Mark those Rules `uiNotNeeded`.

## 8. Temporary aliases and a first batch

IDs are assigned by the tool. Give a create an `alias` (`tmp:` and 1 to 64 letters, digits, `.`, `_` or `-`) and write it wherever the batch needs an ID. It lives for one batch; the response maps it to the ID. A target may be named before it is created; updating, moving or placing next to a node needs the create first.

A complete small unit: a Story, a Feature, a Rule that is checked, and a Scenario that shows it.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "accountAge", "title": "Account age", "definition": "Whole days since the account was created.", "type": { "type": "integer", "min": "0" } } },
  { "op": "create", "kind": "story", "data": { "title": "Keep spam out", "actor": "moderator", "goal": "new accounts cannot post links", "value": "less spam to remove", "motivates": ["tmp:links"] } },
  { "op": "create", "kind": "feature", "alias": "tmp:links", "data": { "title": "Links in posts", "summary": "Who may post a link." } },
  { "op": "create", "kind": "rule", "alias": "tmp:age", "data": { "parent": "tmp:links", "statement": "An account may post links when its {{ref:accountAge}} is at least {{number:7}} days.",
    "expression": { "predicates": { "mayPostLinks": { "predicate": { "op": "gte", "args": [{ "noun": "accountAge" }, { "literal": { "type": "integer", "value": "7" } }] } } } } } },
  { "op": "create", "kind": "scenario", "data": { "title": "Posting a link", "demonstrates": ["tmp:age"],
    "given": ["an account created {{value:accountAge}} days ago"], "when": ["its owner posts a link"], "then": ["the post is accepted: {{value:mayPostLinks}}"],
    "examples": { "inputs": ["accountAge"], "expects": ["mayPostLinks"], "rows": [
      { "title": "on the seventh day", "source": "requirement", "values": { "accountAge": "7" }, "expect": { "mayPostLinks": true } },
      { "title": "one day short", "source": "requirement", "values": { "accountAge": "6" }, "expect": { "mayPostLinks": false } } ] } } }
]
```
