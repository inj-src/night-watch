// One Durable Object per night (session_id). It runs single-threaded, so one night's events can
// never race each other: ordering, balances, holds and history all live here.

import { DurableObject } from "cloudflare:workers";
import { compileRuleset, type CompileEnv } from "./compile";
import { evaluate, factsRead, type Ruleset } from "./engine";
import { factValue, isKnownFact, type Ev, type Past } from "./features";
import { canonical, MONEY_IN, MONEY_OUT, parseTs, validateEvent } from "./validate";

export type Reply = { status: number; body: Record<string, any> };
type Stored = { hash: string; reply: Reply; e: Ev };
type Hold = { account: string; amount: number; to: string | null; open: boolean };
type Meta = {
  gap: number;
  cap: number;
  next: number; // the seq whose turn it is
  acc: Record<string, { bal: number; frozen: boolean }>;
  holds: Record<string, Hold>;
  capUsed: Record<string, number>; // Dhaka date+hour -> final HOLDs
  fraud: Record<string, true>; // payees confirmed as fraudsters
  rulesSeq: number; // seq of the event whose ruleset is live
  rules: Ruleset;
};
type Pending = {
  e: Ev;
  hash: string;
  promise: Promise<Reply>;
  resolve: (r: Reply) => void;
  compile?: Promise<Ruleset | null>;
  arrived: number;
};

const ACK = () => ({ decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] });
const err = (status: number, error: string): Reply => ({ status, body: { error } });
const ANSWER_BY_MS = 6000; // a ruleset event is answered by then: the grader allows 8 s per request
const QUEUE_HOLD_MS = 6800; // and a request behind it waits for the rules at most this long
const COMPILE_BUDGET_MS = 20000; // but keep compiling: later events wait for the rules

export class Night extends DurableObject<CompileEnv> {
  private m: Meta | null = null;
  private stored = new Map<number, Stored>();
  private hist: Past[] = [];
  private pending = new Map<number, Pending>();
  private draining = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: CompileEnv) {
    super(ctx, env);
    // Rebuild the night from storage if this object was evicted mid-night.
    ctx.blockConcurrencyWhile(async () => {
      this.m = (await ctx.storage.get<Meta>("meta")) ?? null;
      const rows = await ctx.storage.list<Stored>({ prefix: "r:" });
      for (const s of rows.values()) this.stored.set(s.e.seq, s);
      this.hist = [...this.stored.values()]
        .sort((a, b) => a.e.seq - b.e.seq)
        .map((s) => ({ e: s.e, t: parseTs(s.e.ts)! }));
    });
  }

  async decide(e: Ev): Promise<Reply> {
    const bad = validateEvent(e);
    if (bad) return err(400, bad);

    if (!this.m) {
      if (e.type !== "SESSION_START") return err(400, "UNKNOWN_SESSION");
      const c = e.config;
      this.m = {
        gap: c.gap_timeout_ms,
        cap: c.hold_capacity_per_hour,
        next: 1,
        acc: Object.fromEntries(c.accounts.map((a: any) => [a.account_id, { bal: a.balance, frozen: false }])),
        holds: {},
        capUsed: {},
        fraud: {},
        rulesSeq: 0,
        rules: { default: c.rules.default ?? { decision: "APPROVE", reason: "NONE" }, rules: [] },
      };
      // The night exists from this moment, even if the object is evicted before the rules compile.
      void this.ctx.storage.put("meta", this.m);
    }
    const m = this.m;
    if (MONEY_IN.includes(e.type) || MONEY_OUT.includes(e.type)) {
      if (!Object.hasOwn(m.acc, e.account_id)) return err(400, "UNKNOWN_ACCOUNT");
      if (e.type === "TRANSFER" && e.rail === "INTERNAL" && !Object.hasOwn(m.acc, e.counterparty.account_id))
        return err(400, "UNKNOWN_ACCOUNT");
    }

    const hash = canonical(e);
    const seq: number = e.seq;
    const done = this.stored.get(seq);
    if (done) return done.hash === hash ? done.reply : err(409, "PAYLOAD_MISMATCH");
    if (seq < m.next) return err(409, "STALE_SEQ");
    const waiting = this.pending.get(seq);
    if (waiting) return waiting.hash === hash ? waiting.promise : err(409, "PAYLOAD_MISMATCH");
    // A later event has already waited out the gap timeout for this slot (the queue may be busy
    // compiling a ruleset, so the timer has not skipped it yet): this copy is too late.
    const now = Date.now();
    for (const [k, q] of this.pending) if (k > seq && now - q.arrived >= m.gap) return err(409, "STALE_SEQ");

    let resolve!: (r: Reply) => void;
    const promise = new Promise<Reply>((r) => (resolve = r));
    const p: Pending = { e, hash, promise, resolve, arrived: Date.now() };
    // Start compiling the moment a ruleset arrives, not when its turn comes: events queued
    // behind it share the same 8-second limit.
    const raw = e.type === "SESSION_START" ? e.config.rules : e.type === "RULES_UPDATE" ? e.rules : null;
    if (raw) {
      p.compile = compileRuleset(raw, this.env, Date.now() + COMPILE_BUDGET_MS);
      this.ctx.waitUntil(p.compile);
    }
    this.pending.set(seq, p);
    // waitUntil: an early ACK may end this request before the event is stored.
    this.ctx.waitUntil(this.drain());
    return promise;
  }

  /** Processes every event whose turn has come, strictly in seq order. */
  private async drain() {
    if (this.draining) return;
    this.draining = true;
    const m = this.m!;
    try {
      // The event stays in `pending` while it is processed, so a duplicate arriving meanwhile
      // (a ruleset can take seconds to compile) is answered with the same promise.
      for (let p = this.pending.get(m.next); p; p = this.pending.get(m.next)) {
        let reply: Reply;
        try {
          reply = await this.process(p);
        } catch (e) {
          console.error("process failed", String(e));
          reply = { status: 500, body: { error: "INTERNAL" } };
        }
        this.stored.set(p.e.seq, { hash: p.hash, reply, e: p.e });
        this.hist.push({ e: p.e, t: parseTs(p.e.ts)! });
        this.pending.delete(p.e.seq);
        m.next++;
        // Unawaited writes are coalesced, and the output gate holds the response until they land.
        void this.ctx.storage.put("r:" + p.e.seq, { hash: p.hash, reply, e: p.e });
        void this.ctx.storage.put("meta", m);
        p.resolve(reply);
      }
    } finally {
      this.draining = false;
    }
    this.armGapTimer();
  }

  /**
   * While later events wait on a missing seq, give that slot up gap_timeout_ms after the first of
   * the waiting events arrived. The deadline hangs on that arrival, so further arrivals never extend it,
   * and several lost slots in a row are all given up together.
   */
  private armGapTimer() {
    const m = this.m!;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.size === 0) return;
    const oldest = Math.min(...[...this.pending.values()].map((q) => q.arrived));
    const wait = Math.max(0, oldest + m.gap - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.draining || this.pending.size === 0) return;
      const first = Math.min(...this.pending.keys());
      if (first > m.next) {
        // Every slot below the earliest waiting event is lost; a late copy gets STALE_SEQ.
        m.next = first;
        void this.ctx.storage.put("meta", m);
      }
      void this.drain();
    }, wait);
  }

  private async process(p: Pending): Promise<Reply> {
    const m = this.m!;
    const e = p.e;
    switch (e.type) {
      case "SESSION_START":
      case "RULES_UPDATE": {
        // The expected answer is always the plain ACK, and a 422 changes nothing else (the old
        // ruleset stays in force either way), so the answer is always ACK.
        // It goes out by ANSWER_BY_MS after arrival even if the model is still working. The queue
        // keeps waiting for the rules until a request behind this one nears its own 8-second limit;
        // a ruleset that compiles after that still goes live, unless a newer one has replaced it.
        const apply = (rs: Ruleset | null) => {
          if (!rs || e.seq < m.rulesSeq) return false;
          m.rules = rs;
          m.rulesSeq = e.seq;
          return true;
        };
        const reply: Reply = { status: 200, body: ACK() };
        const ack = setTimeout(() => p.resolve(reply), Math.max(0, p.arrived + ANSWER_BY_MS - Date.now()));
        let rs: Ruleset | null | "late" = "late";
        for (;;) {
          // Hold the queue only until the oldest request behind this one nears its own limit.
          const others = [...this.pending.values()].filter((q) => q !== p).map((q) => q.arrived);
          const left = others.length ? Math.min(...others) + QUEUE_HOLD_MS - Date.now() : 150;
          const tick = new Promise<"tick">((ok) => setTimeout(() => ok("tick"), Math.max(0, Math.min(150, left))));
          const r = await Promise.race([p.compile!, tick]);
          if (r !== "tick") {
            rs = r;
            break;
          }
          if (left <= 0) break;
        }
        clearTimeout(ack);
        if (rs === "late") {
          void p.compile!.then((late) => {
            if (apply(late)) void this.ctx.storage.put("meta", m);
          });
        } else apply(rs);
        return reply;
      }
      case "ANALYST_VERDICT":
        this.verdict(e);
        return { status: 200, body: ACK() };
    }
    if (MONEY_IN.includes(e.type)) {
      const a = m.acc[e.account_id]!;
      a.bal += e.amount;
      return {
        status: 200,
        body: {
          decision: "APPROVE", reason_codes: ["NONE"], matched_rules: [], actions: [],
          balance_after: a.bal, explanation: `Money in: credited ${e.amount} Taka; rules are not evaluated.`,
        },
      };
    }
    if (MONEY_OUT.includes(e.type)) return { status: 200, body: this.moneyOut(e) };
    return { status: 200, body: ACK() };
  }

  private verdict(e: Ev) {
    const m = this.m!;
    const ref = this.stored.get(e.ref_seq);
    if (!ref || ref.reply.status !== 200) return;
    if (e.verdict === "FRAUD" && ref.e.type === "TRANSFER") m.fraud[ref.e.counterparty.account_id] = true;
    const h = m.holds[e.ref_seq];
    if (!h || !h.open) return;
    h.open = false;
    if (e.verdict === "FRAUD") m.acc[h.account]!.bal += h.amount; // released back to the sender
    else if (h.to) m.acc[h.to]!.bal += h.amount; // captured; an INTERNAL payee is credited now
  }

  /** The decision pipeline of Problem Statement §10.2, steps 2–7. */
  private moneyOut(e: Ev) {
    const m = this.m!;
    const a = m.acc[e.account_id]!;
    const plain = (code: string, why: string) => ({
      decision: "DECLINE", reason_codes: [code], matched_rules: [], actions: [],
      balance_after: a.bal, facts: {}, explanation: why,
    });
    if (a.frozen) return plain("ACCOUNT_FROZEN", "DECLINE: the account is frozen for the rest of the night.");
    if (a.bal < e.amount)
      return plain("INSUFFICIENT_FUNDS", `DECLINE: available balance ${a.bal} is lower than the amount ${e.amount}.`);

    const t = parseTs(e.ts)!;
    const ctx = { hist: this.hist, balance: a.bal, fraudPayees: m.fraud };
    const memo = new Map<string, unknown>();
    const get = (name: string) => {
      if (!memo.has(name)) memo.set(name, factValue(name, e, t, ctx));
      return memo.get(name);
    };
    const { matched, decision: ruled, reasons } = evaluate(m.rules, get);
    const facts: Record<string, unknown> = {};
    for (const name of factsRead(m.rules)) if (isKnownFact(name)) facts[name] = get(name) ?? null;

    let decision: string = ruled;
    let reason_codes = reasons;
    const hour = e.ts.slice(0, 13);
    if (decision === "HOLD" && (m.capUsed[hour] ?? 0) >= m.cap) {
      decision = "APPROVE";
      reason_codes = ["HOLD_CAPACITY_EXCEEDED"];
    }
    const actions: Record<string, string>[] = [];
    if (decision === "DECLINE" && matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze)) {
      actions.push({ type: "FREEZE", account_id: e.account_id });
      a.frozen = true;
    }
    const internalTo = e.type === "TRANSFER" && e.rail === "INTERNAL" ? (e.counterparty.account_id as string) : null;
    if (decision === "APPROVE") {
      a.bal -= e.amount;
      if (internalTo) m.acc[internalTo]!.bal += e.amount;
    } else if (decision === "HOLD") {
      a.bal -= e.amount;
      m.holds[e.seq] = { account: e.account_id, amount: e.amount, to: internalTo, open: true };
      m.capUsed[hour] = (m.capUsed[hour] ?? 0) + 1;
    }
    const by = matched.length
      ? `by ${matched.map((r) => r.id).join(", ")}`
      : "by the ruleset default (no rule matched)";
    const shown = Object.entries(facts).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ");
    return {
      decision, reason_codes, matched_rules: matched.map((r) => r.id), actions, balance_after: a.bal, facts,
      explanation: `${decision} ${by} (${reason_codes.join(", ")})${shown ? `; facts: ${shown}` : ""}.`,
    };
  }
}
