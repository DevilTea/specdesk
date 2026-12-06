# R0 wire format (accepted)

The R0 semantics are accepted; this document records the accepted concrete JSON spellings. The schema handles shape only, not graph references, scopes, contracts or semantic validity.

- Closed tagged literals: `{type,value}` for boolean, integer, number and enum. Numeric values are strings; integer accepts signed decimal digits, number additionally accepts a nonempty fractional part. No leading zeros except zero itself, no exponent, plus, whitespace or trailing dot. Negative zero and decimal trailing zeroes compare by mathematical value. Serialization preserves spelling.
- Domains: `{type:'boolean'|'integer'|'number'}`, `{type:'enum',values:[...]}`, record output `{type:'record',fields:{...}}`. Enum values are strings, unique and nonempty set; record fields and input names are nonempty strings.
- References: `{input:name}`, `{binding:name}`, `{op:'call',decision:name,args:{...}}`; construction/projection: `{record:{...}}` and `{field:name,of:expression}`; `{result:true}` is only meaningful in an assertion scope. Context restrictions are enforced by M2.
- Predicate: `{op,args}`. Comparisons take two expressions; `in` takes a subject and array of candidates; logical operators take predicates; not takes exactly one. Empty all/any have Boolean identity semantics, membership in an empty set is false. Evaluate in order, short circuit all/any/in. Ordered predicates are numeric only; equality requires compatible kinds.
- Nodes: `{kind:'branch',cases:[{condition,then}],fallback}` and `{kind:'result',value}` using named node references. First-match order.
- Named maps for definitions, bindings, nodes and assertions; constraints are an ordered predicate array. Required fields: inputs, output, entry, nodes. Other fields may be omitted, meaning empty collection. No user-defined operations or nested record output domains.
- M1 schema can accept semantically invalid expressions (e.g. result reference in a node, incompatible comparison or undeclared identifier). M2 rejects structural errors, while M4 discharges semantic obligations. Public evaluation requires a validated definition from createDefinition.

Representative example: `fixtures/order-discount.ts` (typechecked and validated by the schema). Accepted on 2026-12-06 (Asia/Taipei).
