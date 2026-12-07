"""Development-only exact Z3 differential oracle. Input: JSONL from generate.ts."""
import json
import sys
import z3

counts = {"sat": 0, "unsat": 0, "unknown": 0, "mismatch": 0, "replayed": 0, "solver_unknown": 0}


def check(row):
    query = row["query"]
    actual = row["actual"]
    domains = query["variables"]
    variables = [
        z3.Bool(f"v{i}") if d["type"] == "boolean"
        else z3.String(f"v{i}") if d["type"] == "enum"
        else z3.Real(f"v{i}")
        for i, d in enumerate(domains)
    ]

    def term(t):
        if "variable" in t:
            return variables[t["variable"]]
        if t["type"] == "boolean":
            return z3.BoolVal(t["value"])
        if t["type"] == "enum":
            return z3.StringVal(t["value"])
        return z3.RealVal(t["value"])

    def formula(f):
        if isinstance(f, bool):
            return z3.BoolVal(f)
        op = f["op"]
        if op == "and":
            return z3.And(*map(formula, f["args"]))
        if op == "or":
            return z3.Or(*map(formula, f["args"]))
        if op == "not":
            return z3.Not(formula(f["arg"]))
        if op == "integral":
            return z3.IsInt(term(f["term"]))
        if op == "member":
            return z3.Or(*[term(f["term"]) == z3.StringVal(v) for v in f["values"]])
        a, b = term(f["left"]), term(f["right"])
        return a == b if op == "eq" else a < b if op == "lt" else a <= b

    requirements = [formula(query["formula"])]
    for var, domain in zip(variables, domains):
        if domain["type"] == "integer":
            requirements.append(z3.IsInt(var))
        elif domain["type"] == "enum":
            requirements.append(z3.Or(*[var == z3.StringVal(v) for v in domain["values"]]))
    constraint = z3.And(*requirements)
    if actual["status"] == "sat":
        substitutions = [(var, term(w)) for var, w in zip(variables, actual["witness"])]
        replay = z3.simplify(z3.substitute(constraint, *substitutions))
        if not z3.is_true(replay):
            print("INVALID WITNESS " + json.dumps(row), file=sys.stderr)
            counts["mismatch"] += 1
        else:
            counts["replayed"] += 1
    elif actual["status"] == "unknown":
        counts["solver_unknown"] += 1
    solver = z3.Solver()
    solver.set(timeout=200)
    solver.add(constraint)
    expected = str(solver.check())
    counts[expected] += 1
    if expected != "unknown" and actual["status"] != "unknown" and expected != actual["status"]:
        print("VERDICT MISMATCH " + json.dumps(row), file=sys.stderr)
        counts["mismatch"] += 1


for line in sys.stdin:
    check(json.loads(line))
print(json.dumps(counts))
sys.exit(bool(counts["mismatch"]))
