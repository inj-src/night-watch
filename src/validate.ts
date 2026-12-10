// Request validation (Problem Statement §7, §8.4). Returns an error code or null.

export const MONEY_IN = ["SALARY_CREDIT", "REMITTANCE_IN"];
export const MONEY_OUT = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];
const TYPES = [
  "ANALYST_VERDICT", "BENEFICIARY_ADD", "BILL_PAY", "CARD_TXN", "DEVICE_CHANGE", "LOGIN",
  "MFS_CASHOUT", "PASSWORD_RESET", "REMITTANCE_IN", "RULES_UPDATE", "SALARY_CREDIT",
  "SESSION_END", "SESSION_START", "SIM_SWAP", "TRANSFER",
];
const NO_CUSTOMER = ["ANALYST_VERDICT", "RULES_UPDATE", "SESSION_START", "SESSION_END"];
const SEGMENTS = ["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"];
const AGE_BANDS = ["18-25", "26-35", "36-45", "46-59", "60+"];
const RAILS = ["NPSB", "BEFTN", "RTGS", "INTERNAL"];

const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Epoch seconds of a `YYYY-MM-DDTHH:MM:SS+06:00` timestamp, or null if malformed. */
export function parseTs(s: unknown): number | null {
  if (typeof s !== "string" || !TS.test(s)) return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return null;
  // Reject impossible dates that Date.parse rolls over (e.g. Feb 30).
  if (new Date(ms + 6 * 3600_000).toISOString().slice(0, 19) !== s.slice(0, 19)) return null;
  return ms / 1000;
}

export function validDate(s: unknown): boolean {
  if (typeof s !== "string" || !DATE.test(s)) return false;
  const ms = Date.parse(s + "T00:00:00Z");
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

class Bad extends Error {
  constructor(public code: string) {
    super(code);
  }
}
const missing = (v: unknown) => v === undefined || v === null;
const isObj = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

type Kind = "str" | "int" | "nat" | "pos" | "bool" | "ts" | "obj" | "arr" | string[];

function need(o: Record<string, any>, key: string, kind: Kind) {
  const v = o[key];
  if (missing(v)) throw new Bad("MISSING_FIELD");
  let ok: boolean;
  if (Array.isArray(kind)) ok = typeof v === "string" && kind.includes(v);
  else if (kind === "str") ok = typeof v === "string";
  else if (kind === "int") ok = isInt(v);
  else if (kind === "nat") ok = isInt(v) && v >= 0;
  else if (kind === "pos") ok = isInt(v) && v > 0;
  else if (kind === "bool") ok = typeof v === "boolean";
  else if (kind === "ts") ok = parseTs(v) !== null;
  else if (kind === "obj") ok = isObj(v);
  else ok = Array.isArray(v);
  if (!ok) throw new Bad("INVALID_FIELD");
}

function customer(e: Record<string, any>) {
  need(e, "customer", "obj");
  const c = e.customer;
  need(c, "id", "str");
  need(c, "segment", SEGMENTS);
  need(c, "age_band", AGE_BANDS);
  need(c, "account_age_days", "nat");
  need(c, "last_active_days", "nat");
  need(c, "avg_monthly_out", "nat");
  need(c, "home_geo", "str");
}

function party(e: Record<string, any>, key: string, fields: string[]) {
  need(e, key, "obj");
  for (const f of fields) need(e[key], f, "str");
}

function memo(e: Record<string, any>) {
  if (!missing(e.memo) && typeof e.memo !== "string") throw new Bad("INVALID_FIELD");
}

/** Validates everything that does not depend on session state. */
export function validateEvent(e: Record<string, any>): string | null {
  try {
    need(e, "session_id", "str");
    need(e, "seq", "pos");
    if (missing(e.type)) throw new Bad("MISSING_FIELD");
    if (typeof e.type !== "string") throw new Bad("INVALID_FIELD");
    if (!TYPES.includes(e.type)) throw new Bad("UNKNOWN_TYPE");
    need(e, "ts", "ts");
    need(e, "received_at", "ts");
    // The bank never receives an event before it happened.
    if (parseTs(e.received_at)! < parseTs(e.ts)!) throw new Bad("INVALID_FIELD");
    const t = e.type as string;
    if (!NO_CUSTOMER.includes(t)) customer(e);
    if (MONEY_IN.includes(t) || MONEY_OUT.includes(t)) {
      need(e, "account_id", "str");
      need(e, "amount", "pos");
    }
    switch (t) {
      case "ANALYST_VERDICT":
        need(e, "ref_seq", "int");
        need(e, "verdict", ["FRAUD", "LEGIT"]);
        break;
      case "BENEFICIARY_ADD":
        party(e, "beneficiary", ["account_id", "bank", "name"]);
        break;
      case "BILL_PAY":
        need(e, "biller_category", "str");
        break;
      case "CARD_TXN":
        need(e, "card_id", "str");
        party(e, "merchant", ["id", "category", "country"]);
        need(e, "entry_mode", ["ONLINE", "POS"]);
        break;
      case "DEVICE_CHANGE":
        need(e, "old_device_id", "str");
        need(e, "new_device_id", "str");
        break;
      case "LOGIN":
        need(e, "device_id", "str");
        need(e, "geo", "str");
        need(e, "success", "bool");
        break;
      case "MFS_CASHOUT":
        need(e, "agent_id", "str");
        need(e, "geo", "str");
        memo(e);
        break;
      case "PASSWORD_RESET":
        need(e, "device_id", "str");
        need(e, "method", "str");
        break;
      case "REMITTANCE_IN":
        need(e, "source_country", "str");
        break;
      case "SALARY_CREDIT":
        need(e, "source", "str");
        break;
      case "TRANSFER": {
        need(e, "rail", RAILS);
        need(e, "device_id", "str");
        need(e, "geo", "str");
        party(e, "counterparty", ["account_id", "bank", "name"]);
        const fs = e.counterparty.first_seen;
        // The key itself is required; null means "never paid before".
        if (fs === undefined) throw new Bad("MISSING_FIELD");
        if (fs !== null && !validDate(fs)) throw new Bad("INVALID_FIELD");
        memo(e);
        break;
      }
      case "RULES_UPDATE":
        need(e, "rules", "obj");
        break;
      case "SESSION_START": {
        need(e, "config", "obj");
        const c = e.config;
        need(c, "night_start", "ts");
        need(c, "night_end", "ts");
        need(c, "hold_capacity_per_hour", "nat");
        need(c, "gap_timeout_ms", "nat");
        need(c, "accounts", "arr");
        for (const a of c.accounts) {
          if (!isObj(a)) throw new Bad("INVALID_FIELD");
          need(a, "account_id", "str");
          need(a, "customer_id", "str");
          need(a, "balance", "int");
        }
        need(c, "rules", "obj");
        break;
      }
    }
    return null;
  } catch (err) {
    if (err instanceof Bad) return err.code;
    throw err;
  }
}

/** Canonical JSON with sorted keys, ignoring the top-level `received_at` (it has no meaning). */
export function canonical(e: Record<string, any>): string {
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (isObj(v)) {
      const o: Record<string, any> = {};
      for (const k of Object.keys(v).sort()) o[k] = walk(v[k]);
      return o;
    }
    return v;
  };
  const { received_at: _ignored, ...rest } = e;
  return JSON.stringify(walk(rest));
}
