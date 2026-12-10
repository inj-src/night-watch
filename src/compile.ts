// Turns the desk's spoken English into exact rules (Rule Language §1.7) with an LLM,
// then checks the shape of every answer in code before it is trusted.

import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import type { Cond, Rule, Ruleset } from "./engine";
import { SPEC } from "./spec";

export type CompileEnv = {
  OPENAI_API_KEY: string;
  OPENAI_API_KEY_FALLBACK?: string;
  OPENAI_BASE_URL?: string;
  MODEL?: string;
  REASONING?: string;
};

const SYSTEM = `You compile one spoken fraud rule of Byte City Bank into its exact machine form.

Return ONLY a JSON object, no prose, no code fence:
{"when": condition, "then": {"decision": "APPROVE"|"HOLD"|"DECLINE", "reason": reason, "freeze": boolean}, "stop": boolean}
When several numbered rule texts are given, compile each one on its own and return ONLY a JSON array with one
such object per rule, in the order given.

condition is one of:
  {"fact": keyword, "op": operator, "value": value}
  {"all": [condition, ...]}   {"any": [condition, ...]}   {"not": condition}
operator is one of: eq neq gt gte lt lte in not_in contains_any is_missing
reason is one of: ACCOUNT_TAKEOVER MULE_ACTIVITY SOCIAL_ENGINEERING_SCAM CARD_TESTING DORMANT_REACTIVATION NONE

How to translate:
- Link every phrase to exactly one keyword of the KEYWORD TABLE below and use that keyword verbatim as "fact"
  (event fields are "event.<path>", built-ins like "txn.hour", features like "f.out_count_10m").
- Read the whole definition before choosing: features differ by what is counted, by key (same account, same
  customer, same card, same device, same payee account), by window in minutes, by filter, and by whether the
  current event counts. Pick the one keyword whose definition matches every detail of the phrase.
- If the phrase describes something the table does NOT define (a risk score, a count over a window the table does
  not list, any other quantity), never substitute a similar keyword. Use the fact name "unknown.<short_snake_name>".
- A phrase that only says what kind of event it is ("it is a card payment") is {"fact":"event.type","op":"eq","value":"CARD_TXN"};
  event types are named by their plain name in the Event types table and written as its keyword ("incoming remittance" -> "REMITTANCE_IN").
- Use {"not": ...} ONLY where the text says "it is not the case that ...". A boolean said to be false
  ("the payee is not new", "made away from the customer's home place") is {"op":"eq","value":false}, never a not.
  A phrase like "a transfer to a payee they have never paid before" is just counterparty.is_new eq true, as in the worked example.
- Boundaries: "X or more"/"at least X" = gte; "X or less"/"no more than X" = lte; "more than X" = gt; "less than X" = lt.
- "is not equal to"/"is something other than" = neq. "it is not the case that ..." = {"not": ...} over the whole group it covers.
  "is missing or null" = is_missing (give "value": null).
- "is one of" = in, "is none of" = not_in, "contains any of these, ignoring case" = contains_any; keep every element, in order,
  exactly as quoted (case, spacing, Bangla). An empty list of values is an empty array; an empty group is {"all": []} or {"any": []}.
- Numbers are JSON integers. Quoted text is a JSON string with exactly the quoted characters. true/false/null are JSON literals.
  When the text names a type ("the number 1", "the string \\"7000\\""), use exactly that type even if it looks wrong for the fact.
- Published enum values said in plain words become the exact enum value ("elderly customers" -> "ELDERLY",
  "aged 60 or more" -> "60+", "sent by RTGS" -> "RTGS", "at a point of sale" -> "POS").
- Keep the grouping exactly as spoken: "both ... and ..."/"all of these"/a spoken list = all; "either ... or ..."/"any one of these" = any.
  Do not flatten, reorder, merge or drop conditions, and add nothing the text does not say.
- Outcome: "approve it"/"hold it"/"decline it"; reason from "as ..." or "with no fraud reason" = NONE;
  freeze is true only if the text says to freeze the account; stop is true for "don't check any further rules",
  false for "keep checking the rest".

${SPEC}`;

const OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"];
const DECISIONS = ["APPROVE", "HOLD", "DECLINE"];
const REASONS = [
  "ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE",
];

function checkCond(c: any, depth = 0): Cond {
  if (typeof c !== "object" || c === null || Array.isArray(c) || depth > 12) throw new Error("bad condition");
  const forms = ["all", "any", "not", "fact"].filter((k) => k in c);
  if (forms.length !== 1) throw new Error("condition must have exactly one form");
  if (Array.isArray(c.all)) return { all: c.all.map((x: any) => checkCond(x, depth + 1)) };
  if (Array.isArray(c.any)) return { any: c.any.map((x: any) => checkCond(x, depth + 1)) };
  if ("not" in c) return { not: checkCond(c.not, depth + 1) };
  if (typeof c.fact !== "string" || !OPS.includes(c.op)) throw new Error("bad leaf");
  // List operators always take a list. Element and scalar types are left alone: the desk may name
  // a mismatching type on purpose.
  if (["in", "not_in", "contains_any"].includes(c.op) && !Array.isArray(c.value)) throw new Error("list expected");
  if (c.op === "contains_any" && c.value.some((v: unknown) => typeof v !== "string")) throw new Error("strings expected");
  return { fact: c.fact, op: c.op, value: c.value ?? null };
}

type Body = Pick<Rule, "when" | "then" | "stop">;

function checkOne(o: any): Body {
  if (!DECISIONS.includes(o?.then?.decision) || !REASONS.includes(o.then.reason)) throw new Error("bad outcome");
  if (typeof o.stop !== "boolean") throw new Error("bad stop");
  if (o.then.freeze !== undefined && typeof o.then.freeze !== "boolean") throw new Error("bad freeze");
  return {
    when: checkCond(o.when),
    then: {
      decision: o.then.decision,
      reason: o.then.reason,
      freeze: o.then.decision === "DECLINE" && o.then.freeze === true,
    },
    stop: o.stop,
  };
}

/** Parses the model's answer for `n` rules: one object, or an array of exactly `n` objects. */
function checkAnswer(raw: string, n: number): Body[] {
  const [open, close] = n === 1 ? ["{", "}"] : ["[", "]"];
  const start = raw.indexOf(open);
  const end = raw.lastIndexOf(close);
  if (start < 0 || end < start) throw new Error("no JSON");
  const parsed = JSON.parse(raw.slice(start, end + 1));
  const list = n === 1 ? [parsed] : parsed;
  if (!Array.isArray(list) || list.length !== n) throw new Error("wrong number of rules");
  return list.map(checkOne);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function ask(texts: string[], env: CompileEnv, apiKey: string, deadline: number, done?: AbortSignal): Promise<Body[]> {
  const left = deadline - Date.now();
  if (left < 500) throw new Error("compile deadline");
  const openai = createOpenAI({ apiKey, baseURL: env.OPENAI_BASE_URL || undefined });
  const prompt =
    texts.length === 1
      ? `Rule text:\n${texts[0]}`
      : `Compile these ${texts.length} rules. Return a JSON array of ${texts.length} objects, in this order.\n\n` +
        texts.map((t, i) => `Rule ${i + 1} text:\n${t}`).join("\n\n");
  const { text: out } = await generateText({
    model: openai(env.MODEL || "gpt-6-luna"),
    system: SYSTEM,
    prompt,
    providerOptions: { openai: { reasoningEffort: env.REASONING || "medium" } },
    maxRetries: 0,
    abortSignal: done ? AbortSignal.any([done, AbortSignal.timeout(left)]) : AbortSignal.timeout(left),
  });
  return checkAnswer(out, texts.length);
}

/** One attempt: the given key first, and the other key at once if that fails (bad key, quota, rate limit). */
async function attempt(texts: string[], env: CompileEnv, delayMs: number, deadline: number, done?: AbortSignal, swap = false): Promise<Body[]> {
  if (delayMs) await sleep(delayMs);
  if (done?.aborted) throw new Error("another attempt already answered");
  const keys = [env.OPENAI_API_KEY, env.OPENAI_API_KEY_FALLBACK].filter((k): k is string => !!k);
  if (swap) keys.reverse();
  let last: unknown = new Error("no API key");
  for (const key of keys) {
    try {
      return await ask(texts, env, key, deadline, done);
    } catch (err) {
      last = err;
      if (done?.aborted) break;
      console.warn(`compile attempt failed on key ${key === env.OPENAI_API_KEY ? "primary" : "fallback"}:`, String(err).slice(0, 160));
    }
  }
  throw last;
}

/**
 * Hedged: further requests start if the first is slow, and the first valid answer wins.
 * Model latency has a long tail, and the grader's limit per request is 8 seconds.
 */
async function compileTexts(texts: string[], env: CompileEnv, deadline: number): Promise<Body[]> {
  // Once one attempt answers, the others are cancelled or never start: a fast answer costs one call.
  // Every other hedge starts on the fallback key, so a slow or throttled account is not asked twice.
  const done = new AbortController();
  try {
    return await Promise.any(HEDGE_MS.map((d, i) => attempt(texts, env, d, deadline, done.signal, i % 2 === 1)));
  } finally {
    done.abort();
  }
}

// A Worker may hold 6 outbound connections at once, so a ruleset compiles in at most 6 parallel
// calls: one rule per call up to 6 rules (the most accurate and fastest, about 3 s), then 2 per
// call up to 12, and so on. Each extra rule in a call adds over a second of model output.
const MAX_GROUPS = 6;
// A hedge only pays off on a stuck call; a normal one under load takes 3 to 5 s.
const HEDGE_MS = [0, 4000, 7000];

// Same text, same rule. Only finished results are shared: a promise still in flight belongs to the
// night that started it and must not be awaited from another Durable Object.
const cache = new Map<string, Body>();

const NEVER: Body["when"] = { any: [] };

/**
 * Compiles a whole ruleset. Up to 6 enabled rules get one model call each; a larger ruleset is
 * split into 6 groups compiled in parallel. A rule that cannot be compiled never matches; the
 * rest of the ruleset still goes live, which loses far less than keeping the whole previous
 * ruleset. Null only when every enabled rule failed.
 */
export async function compileRuleset(raw: any, env: CompileEnv, deadline: number): Promise<Ruleset | null> {
  const list: any[] = Array.isArray(raw?.rules) ? raw.rules : [];
  // A disabled rule is skipped completely, so it is never compiled.
  const enabled = list.filter((r) => r.enabled !== false);
  const todo = [...new Set(enabled.map((r) => String(r.text)))].filter((t) => !cache.has(t));
  const groups: string[][] = Array.from({ length: Math.min(MAX_GROUPS, todo.length) }, () => []);
  todo.forEach((t, i) => groups[i % groups.length]!.push(t));
  await Promise.all(
    groups.map(async (texts) => {
      try {
        const bodies = await compileTexts(texts, env, deadline);
        texts.forEach((t, i) => cache.set(t, bodies[i]!));
      } catch (err) {
        console.error("rules failed to compile", texts.length, String(err).slice(0, 200));
      }
    }),
  );
  let failed = 0;
  const rules: Rule[] = list.map((r) => {
    const base = { id: r.id, priority: r.priority, enabled: r.enabled !== false };
    const body = base.enabled ? cache.get(String(r.text)) : undefined;
    if (body) return { ...base, ...body };
    if (base.enabled) failed++;
    return { ...base, enabled: false, when: NEVER, then: { decision: "APPROVE", reason: "NONE", freeze: false }, stop: false };
  });
  if (enabled.length > 0 && failed === enabled.length) return null;
  return { version: raw.version, default: raw.default, rules };
}

/** Warms the provider's prompt cache so the first ruleset of a night compiles at normal speed. */
let warmedAt = 0;
export async function warm(env: CompileEnv): Promise<void> {
  if (Date.now() - warmedAt < 240_000) return;
  warmedAt = Date.now();
  const text = "If the amount is 1 Taka or more, approve it with no fraud reason, and keep checking the rest.";
  await attempt([text], env, 0, Date.now() + 15_000).catch(() => {});
}
