// The rule language (Rule Language §1.1–1.4): conditions, operators, evaluation order.

export type Cond =
  | { fact: string; op: string; value?: unknown }
  | { all: Cond[] }
  | { any: Cond[] }
  | { not: Cond };
export type Decision = "APPROVE" | "HOLD" | "DECLINE";
export type Rule = {
  id: string;
  priority: number;
  enabled: boolean;
  when: Cond;
  then: { decision: Decision; reason: string; freeze: boolean };
  stop: boolean;
};
export type Ruleset = { version?: string; default: { decision: Decision; reason: string }; rules: Rule[] };

type Scalar = string | number | boolean;
const isScalar = (v: unknown): v is Scalar =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const same = (a: unknown, b: unknown) => isScalar(a) && isScalar(b) && typeof a === typeof b && a === b;
const norm = (s: string) => s.normalize("NFC").toLowerCase();

function leaf(fact: unknown, op: string, value: unknown): boolean {
  const missing = fact === undefined || fact === null;
  if (op === "is_missing") return missing;
  // Every other operator is false on a missing fact or a type it does not accept.
  if (missing || !isScalar(fact)) return false;
  switch (op) {
    case "eq":
      return same(fact, value);
    case "neq":
      return isScalar(value) && typeof fact === typeof value && fact !== value;
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      if (typeof fact !== "number" || typeof value !== "number") return false;
      return op === "gt" ? fact > value : op === "gte" ? fact >= value : op === "lt" ? fact < value : fact <= value;
    case "in":
      return Array.isArray(value) && value.some((v) => same(fact, v));
    case "not_in":
      return Array.isArray(value) && !value.some((v) => same(fact, v));
    case "contains_any": {
      if (typeof fact !== "string" || !Array.isArray(value)) return false;
      const f = norm(fact);
      return value.some((v) => typeof v === "string" && f.includes(norm(v)));
    }
  }
  return false;
}

export function evalCond(c: Cond, get: (fact: string) => unknown): boolean {
  if ("all" in c) return c.all.every((x) => evalCond(x, get));
  if ("any" in c) return c.any.some((x) => evalCond(x, get));
  if ("not" in c) return !evalCond(c.not, get);
  return leaf(get(c.fact), c.op, c.value);
}

/** Enabled rules in evaluation order: priority ascending, then id by code point. */
export function ordered(rs: Ruleset): Rule[] {
  const cmp = (a: string, b: string) => {
    const x = Array.from(a);
    const y = Array.from(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
      if (d) return d;
    }
    return x.length - y.length;
  };
  return rs.rules.filter((r) => r.enabled).sort((a, b) => a.priority - b.priority || cmp(a.id, b.id));
}

/** Names of every non-event fact the enabled rules read, in reading order. */
export function factsRead(rs: Ruleset): string[] {
  const out: string[] = [];
  const walk = (c: Cond) => {
    if ("all" in c) c.all.forEach(walk);
    else if ("any" in c) c.any.forEach(walk);
    else if ("not" in c) walk(c.not);
    else if (!c.fact.startsWith("event.") && !out.includes(c.fact)) out.push(c.fact);
  };
  for (const r of ordered(rs)) walk(r.when);
  return out;
}

const SEVERITY: Record<Decision, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

/**
 * How several matched rules become one decision (confirmed by the organisers): the strictest
 * decision wins, DECLINE > HOLD > APPROVE, and reason_codes lists the reasons only of the matched
 * rules that carry that winning decision, in evaluation order. Repeats are dropped, and NONE is
 * reported only when there is nothing else.
 */
export function combine(matched: Rule[], dflt: Ruleset["default"]): { decision: Decision; reasons: string[] } {
  if (matched.length === 0) return { decision: dflt.decision, reasons: [dflt.reason] };
  const decision = matched.reduce<Decision>(
    (d, r) => (SEVERITY[r.then.decision] > SEVERITY[d] ? r.then.decision : d),
    "APPROVE",
  );
  const reasons: string[] = [];
  for (const r of matched)
    if (r.then.decision === decision && r.then.reason !== "NONE" && !reasons.includes(r.then.reason))
      reasons.push(r.then.reason);
  return { decision, reasons: reasons.length ? reasons : ["NONE"] };
}

export function evaluate(rs: Ruleset, get: (fact: string) => unknown) {
  const matched: Rule[] = [];
  for (const r of ordered(rs)) {
    if (!evalCond(r.when, get)) continue;
    matched.push(r);
    if (r.stop) break;
  }
  return { matched, ...combine(matched, rs.default) };
}
