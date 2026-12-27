# Stored data: whose it is, and how it starts

Read this when the requirement says what a value is at first, that something outside decides it, whose it is, or what happens when the thing to create exists already. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

## 1. The fields

These fields are optional. Write them when the requirement says so. No check of operations or Rules uses them yet: the tools only check that they fit together, so leaving one out is not reported.

| Field | Write |
| --- | --- |
| `initial` on a noun | The value at first, written like a value in an example row; a list is written whole. `null` means that there is no value at first, and needs `"optional": true`. Leave the field out when nobody has said: a read then shows `initialUnknown: true` on a stored noun |
| `outside` on a noun | `"fixed"`: decided outside the product and never changes (then no `initial`, and no operation changes it). `"free"`: decided outside, and can change at any time |
| `per` on a noun that an operation changes, or that has `outside` | Whose data it is: `{ "lifecycleId": … }`, one for each subject of that Lifecycle; `{ "nounId": … }`, one for each value of that noun; or `"system"`, one for the whole system |
| `per` on a Lifecycle | The same three. `{ "nounId": … }` when callers name the subject, or the system picks its name (section 2) |

- The noun in `per` says which subject is meant: a param or a picked noun with one plain value, never stored data, a list, a record, a set or a noun with `definedBy`.
- Following `per` never leads back to where it starts: a Lifecycle that is its own kind of subject has none.
- At most one Lifecycle names a given noun in `per`. Two that do are the same subject, so only one could ever be created (`lifecycle.per_duplicate`). For another side of that subject, such as the payment of an order, write `"per": { "lifecycleId": <the order Lifecycle> }`: it starts with the order and has no `creates`, so "not paid yet" is one of its states. A payment that is a subject of its own has its own ID noun. Any number of nouns may name the same noun.
- A noun with `definedBy` takes none of the three.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "openTickets", "title": "Open tickets", "definition": "How many tickets are open now.", "type": { "type": "integer", "min": "0" }, "initial": "0", "per": "system" } },
  { "op": "create", "kind": "noun", "data": { "key": "ticketLimit", "title": "Ticket limit", "definition": "How many tickets may be open, set by the contract.", "type": { "type": "integer", "min": "1" }, "outside": "fixed" } },
  { "op": "create", "kind": "operation", "data": { "key": "openTicket", "title": "Open a ticket",
    "outcomes": [{ "key": "ticketOpened", "code": "TICKET_OPENED", "title": "Ticket opened", "kind": "success", "changes": ["openTickets"] }] } },
  { "op": "create", "kind": "feature", "alias": "tmp:tickets", "data": { "title": "Tickets", "summary": "How tickets are counted." } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:tickets", "statement": "Opening a ticket adds one to the {{ref:openTickets}}.",
    "anchors": [{ "operationId": "openTicket", "kind": "effect", "outcome": "ticketOpened" }],
    "expression": { "effects": [{ "outcome": "ticketOpened", "set": { "openTickets": { "op": "add", "args": [{ "noun": "openTickets" }, { "literal": { "type": "integer", "value": "1" } }] } } }] } } }
]
```

## 2. A subject that a noun names, and that may exist already

When a caller or the system says which subject it is (an account ID), write `"per": { "nounId": … }` on the Lifecycle. The noun is then a param of the operation that creates it, or one of its `choices`. That subject may already exist: `whenExists` names the failure the operation gives then. Nothing changes in that case, and the failure needs no Rule that gives it. Leave `whenExists` out only when the pick is `fresh`.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "accountId", "title": "Account ID", "definition": "The ID that says which account is meant.", "type": { "type": "text", "maxLength": 40 } } },
  { "op": "create", "kind": "lifecycle", "alias": "tmp:account", "data": { "subject": { "title": "Account", "summary": "Open until its owner closes it" }, "per": { "nounId": "accountId" }, "root": "account",
    "machines": { "account": { "kind": "fsm", "initial": "open",
      "states": {
        "open": { "title": "Open", "narrative": "The account can be used", "on": { "close": "closed" } },
        "closed": { "title": "Closed", "narrative": "The account is closed for good", "final": true } },
      "events": { "close": { "title": "Close the account", "initiator": "user" } } } } } },
  { "op": "create", "kind": "operation", "data": { "key": "registerAccount", "title": "Register an account", "params": ["accountId"],
    "outcomes": [
      { "key": "taken", "code": "TAKEN", "title": "The ID is in use", "kind": "failure" },
      { "key": "registered", "code": "REGISTERED", "title": "Account registered", "kind": "success", "creates": "tmp:account", "whenExists": "taken" } ] } }
]
```

A row cannot say whether the subject is there already: the model computes it as a new one. A row that expects the `whenExists` failure is accepted, but not verified (`example.model_unverifiable`).
