// Facts: event fields, built-in facts and features (Rule Language §1.5, §1.6, §2).
// `undefined` always means "missing".

import { MONEY_OUT } from "./validate";

export type Ev = Record<string, any>;
export type Past = { e: Ev; t: number };

type Key = "account" | "customer" | "card" | "device" | "payee";
type Def = {
  k: "count" | "sum" | "max" | "distinct" | "last" | "since";
  types: string[];
  key: Key;
  w?: number; // window in minutes; absent = whole night
  inc?: boolean; // the current event also counts if it qualifies
  filter?: (e: Ev) => boolean;
  field?: string; // dotted path read by distinct / last
};

const failed = (e: Ev) => e.success === false;
const DEFS: Record<string, Def> = {
  "f.agents_90m": { k: "distinct", types: ["MFS_CASHOUT"], key: "account", w: 90, inc: true, field: "agent_id" },
  "f.bills_20m": { k: "count", types: ["BILL_PAY"], key: "account", w: 20 },
  "f.card_30m": { k: "count", types: ["CARD_TXN"], key: "card", w: 30 },
  "f.card_cnt_5m": { k: "count", types: ["CARD_TXN"], key: "card", w: 5 },
  "f.card_count_10m": { k: "count", types: ["CARD_TXN"], key: "card", w: 10 },
  "f.card_max_120m": { k: "max", types: ["CARD_TXN"], key: "card", w: 120, inc: true },
  "f.card_max_30m": { k: "max", types: ["CARD_TXN"], key: "card", w: 30 },
  "f.card_txn_15m": { k: "count", types: ["CARD_TXN"], key: "card", w: 15 },
  "f.cash_count_60m": { k: "count", types: ["MFS_CASHOUT"], key: "customer", w: 60 },
  "f.cash_max_45m": { k: "max", types: ["MFS_CASHOUT"], key: "account", w: 45 },
  "f.cashouts_10m": { k: "count", types: ["MFS_CASHOUT"], key: "account", w: 10 },
  "f.cp_senders_30m": { k: "distinct", types: ["TRANSFER"], key: "payee", w: 30, inc: true, field: "account_id" },
  "f.cust_amt_60m": { k: "sum", types: ["TRANSFER", "LOGIN"], key: "customer", w: 60 },
  "f.dev_big_60m": {
    k: "count", types: ["TRANSFER", "MFS_CASHOUT"], key: "device", w: 60,
    filter: (e) => typeof e.amount === "number" && e.amount >= 10000,
  },
  "f.dev_fail_30m": { k: "count", types: ["LOGIN"], key: "device", w: 30, filter: failed },
  "f.dev_people_60m": { k: "distinct", types: ["LOGIN", "TRANSFER"], key: "device", w: 60, field: "customer.id" },
  "f.devices_60m": { k: "distinct", types: ["LOGIN"], key: "customer", w: 60, field: "device_id" },
  "f.failed_25m": { k: "count", types: ["LOGIN"], key: "customer", w: 25, filter: failed },
  "f.last_memo": { k: "last", types: ["TRANSFER"], key: "account", field: "memo" },
  "f.last_out_memo": { k: "last", types: ["TRANSFER", "MFS_CASHOUT"], key: "account", field: "memo" },
  "f.last_reset_method": { k: "last", types: ["PASSWORD_RESET"], key: "customer", field: "method" },
  "f.mins_since_device_change": { k: "since", types: ["DEVICE_CHANGE"], key: "customer" },
  "f.mins_since_fail": { k: "since", types: ["LOGIN"], key: "customer", filter: failed },
  "f.mins_since_login": { k: "since", types: ["LOGIN"], key: "customer", filter: (e) => e.success === true },
  "f.mins_since_out": { k: "since", types: MONEY_OUT, key: "account" },
  "f.mins_since_reset": { k: "since", types: ["PASSWORD_RESET"], key: "customer" },
  "f.mins_since_sim_swap": { k: "since", types: ["SIM_SWAP"], key: "customer" },
  "f.new_device": { k: "last", types: ["DEVICE_CHANGE"], key: "customer", field: "new_device_id" },
  "f.out_cnt_60m": { k: "count", types: MONEY_OUT, key: "account", w: 60 },
  "f.out_new_sum_90m": {
    k: "sum", types: ["TRANSFER"], key: "account", w: 90,
    filter: (e) => e.counterparty?.first_seen == null,
  },
  "f.out_sum_30m_inc": { k: "sum", types: MONEY_OUT, key: "account", w: 30, inc: true },
  "f.payers_60m": { k: "distinct", types: ["TRANSFER"], key: "payee", w: 60, field: "account_id" },
  "f.senders_15m": { k: "distinct", types: ["TRANSFER"], key: "payee", w: 15, inc: true, field: "account_id" },
  "f.senders_to_cp_60m": { k: "distinct", types: ["TRANSFER"], key: "payee", w: 60, inc: true, field: "account_id" },
  "f.small_card_10m": {
    k: "count", types: ["CARD_TXN"], key: "card", w: 10,
    filter: (e) => typeof e.amount === "number" && e.amount <= 100,
  },
  "f.tr_max_60m": { k: "max", types: ["TRANSFER"], key: "account", w: 60 },
};
for (const n of [20, 30, 45, 60])
  DEFS[`f.failed_logins_${n}m`] = { k: "count", types: ["LOGIN"], key: "customer", w: n, filter: failed };
for (const n of [10, 15, 20, 25, 30])
  DEFS[`f.out_count_${n}m`] = { k: "count", types: MONEY_OUT, key: "account", w: n };
for (const n of [15, 30, 60, 90])
  DEFS[`f.out_sum_${n}m`] = { k: "sum", types: MONEY_OUT, key: "account", w: n };

const EVENT_FIELDS = new Set(
  `type amount account_id customer.id customer.segment customer.age_band customer.account_age_days
   customer.last_active_days customer.avg_monthly_out customer.home_geo geo device_id rail memo
   counterparty.account_id counterparty.bank counterparty.name counterparty.first_seen agent_id card_id
   merchant.id merchant.category merchant.country entry_mode biller_category source source_country
   success old_device_id new_device_id method beneficiary.account_id beneficiary.bank beneficiary.name
   ref_seq verdict`.split(/\s+/).map((p) => "event." + p),
);
const BUILTINS = new Set([
  "account.balance", "txn.hour", "txn.geo_is_home", "txn.amount_pct_of_monthly_avg", "counterparty.is_new",
  "counterparty.first_seen_days", "counterparty.confirmed_fraud", "counterparty.mins_since_beneficiary_add",
]);

/** True when the keyword table defines this name. */
export const isKnownFact = (name: string) => EVENT_FIELDS.has(name) || BUILTINS.has(name) || name in DEFS;

function path(e: Ev, p: string): unknown {
  let v: any = e;
  for (const part of p.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = v[part];
  }
  return v === null ? undefined : v;
}

function keyVal(e: Ev, key: Key): unknown {
  switch (key) {
    case "account": return path(e, "account_id");
    case "customer": return path(e, "customer.id");
    case "card": return path(e, "card_id");
    case "device": return path(e, "device_id");
    case "payee": return path(e, "counterparty.account_id");
  }
}

function feature(def: Def, hist: Past[], cur: Ev, t: number): unknown {
  const kv = keyVal(cur, def.key);
  if (kv === undefined) return undefined;
  const qualifies = (e: Ev) => def.types.includes(e.type) && (!def.filter || def.filter(e));
  const lo = def.w === undefined ? -Infinity : t - def.w * 60;
  const items = hist.filter((h) => qualifies(h.e) && keyVal(h.e, def.key) === kv && h.t >= lo && h.t <= t);
  if (def.inc && qualifies(cur)) items.push({ e: cur, t });
  const amounts = () => items.map((h) => h.e.amount).filter((a) => typeof a === "number") as number[];
  switch (def.k) {
    case "count":
      return items.length;
    case "sum":
      return amounts().reduce((a, b) => a + b, 0);
    case "max": {
      const a = amounts();
      return a.length ? Math.max(...a) : undefined;
    }
    case "distinct": {
      const seen = new Set<string>();
      for (const h of items) {
        const v = path(h.e, def.field!);
        if (v !== undefined) seen.add(typeof v + ":" + String(v));
      }
      return seen.size;
    }
    case "last": {
      const last = items[items.length - 1];
      return last ? path(last.e, def.field!) : undefined;
    }
    case "since": {
      const last = items[items.length - 1];
      return last ? Math.floor((t - last.t) / 60) : undefined;
    }
  }
}

export type Ctx = { hist: Past[]; balance: number; fraudPayees: Record<string, true> };

function builtin(name: string, cur: Ev, t: number, ctx: Ctx): unknown {
  const moneyOut = MONEY_OUT.includes(cur.type);
  const transfer = cur.type === "TRANSFER";
  switch (name) {
    case "account.balance":
      return moneyOut ? ctx.balance : undefined;
    case "txn.hour":
      return moneyOut ? Number(cur.ts.slice(11, 13)) : undefined;
    case "txn.geo_is_home":
      return moneyOut && typeof cur.geo === "string" ? cur.geo === cur.customer.home_geo : undefined;
    case "txn.amount_pct_of_monthly_avg":
      return moneyOut ? Math.floor((cur.amount * 100) / Math.max(1, cur.customer.avg_monthly_out)) : undefined;
    case "counterparty.is_new":
      return transfer ? cur.counterparty.first_seen === null : undefined;
    case "counterparty.first_seen_days": {
      if (!transfer || cur.counterparty.first_seen === null) return undefined;
      const day = (d: string) => Date.parse(d + "T00:00:00Z") / 86_400_000;
      return Math.round(day(cur.ts.slice(0, 10)) - day(cur.counterparty.first_seen));
    }
    case "counterparty.confirmed_fraud":
      return transfer ? ctx.fraudPayees[cur.counterparty.account_id] === true : undefined;
    case "counterparty.mins_since_beneficiary_add": {
      if (!transfer) return undefined;
      for (let i = ctx.hist.length - 1; i >= 0; i--) {
        const h = ctx.hist[i]!;
        if (
          h.e.type === "BENEFICIARY_ADD" &&
          h.e.customer?.id === cur.customer.id &&
          h.e.beneficiary?.account_id === cur.counterparty.account_id
        )
          return Math.floor((t - h.t) / 60);
      }
      return undefined;
    }
  }
  return undefined;
}

/** Value of any fact for the current event; `undefined` when missing or not in the keyword table. */
export function factValue(name: string, cur: Ev, t: number, ctx: Ctx): unknown {
  if (EVENT_FIELDS.has(name)) return path(cur, name.slice(6));
  if (BUILTINS.has(name)) return builtin(name, cur, t, ctx);
  const def = DEFS[name];
  return def ? feature(def, ctx.hist, cur, t) : undefined;
}
