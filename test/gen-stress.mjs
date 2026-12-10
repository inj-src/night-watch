import { writeFileSync } from "node:fs";
let min = 0;
const ts = () => { const m = min++; return `2026-12-10T${22 + Math.floor(m / 240)}:${String(Math.floor(m / 4)).padStart(2, "0")}:${String((m % 4) * 15).padStart(2, "0")}+06:00`; };
const cust = (n) => ({ id: "C-" + n, segment: "SALARIED", age_band: "26-35", account_age_days: 100, last_active_days: 1, avg_monthly_out: 10000, home_geo: "Dhaka" });
const ev = (seq, type, extra) => { const t = ts(); return { session_id: "S", seq, type, ts: t, received_at: t, ...extra }; };
const ACK = { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] };
const d = [];
const add = (event, status, body, wave = "seq", more = {}) => { d.push({ wave, event, status, body, ...more }); return event; };
const rules = { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [
  { id: "R-A", priority: 10, enabled: true, text: "If the amount is 20000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest." },
  { id: "R-B", priority: 20, enabled: true, text: "When the memo contains any of these, ignoring case: \"Gift\", decline it as a social engineering scam and freeze the account, and don't check any further rules." },
  { id: "R-C", priority: 30, enabled: true, text: "If the customer's risk score is 80 or more, or the account has made 50 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, decline it as an account takeover, and keep checking the rest." },
  { id: "R-D", priority: 40, enabled: false, text: "If the amount is 1 Taka or more, decline it with no fraud reason, and don't check any further rules." } ] };
add(ev(1, "SESSION_START", { config: { night_start: "2026-12-10T22:00:00+06:00", night_end: "2026-12-11T06:00:00+06:00", hold_capacity_per_hour: 1, gap_timeout_ms: 1500,
  accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000 }, { account_id: "A-2", customer_id: "C-2", balance: 5000 }], rules } }), 200, ACK);
add(ev(2, "SALARY_CREDIT", { customer: cust(2), account_id: "A-2", amount: 1000, source: "ACME" }), 200, { decision: "APPROVE", reason_codes: ["NONE"], matched_rules: [], actions: [], balance_after: 6000 });
const tr = (seq, amt, rail, to) => ev(seq, "TRANSFER", { customer: cust(1), account_id: "A-1", amount: amt, rail, device_id: "D-1", geo: "Dhaka", counterparty: { account_id: to, bank: "B", name: "N", first_seen: null } });
add(tr(3, 25000, "INTERNAL", "A-2"), 200, { decision: "HOLD", reason_codes: ["MULE_ACTIVITY"], matched_rules: ["R-A"], actions: [], balance_after: 75000, facts: { "f.out_count_10m": 0 } });
add(tr(4, 30000, "NPSB", "X-9"), 200, { decision: "APPROVE", reason_codes: ["HOLD_CAPACITY_EXCEEDED"], matched_rules: ["R-A"], actions: [], balance_after: 45000, facts: { "f.out_count_10m": 1 } });
add(ev(5, "ANALYST_VERDICT", { ref_seq: 3, verdict: "LEGIT" }), 200, ACK);
add(ev(6, "BILL_PAY", { customer: cust(2), account_id: "A-2", amount: 31000, biller_category: "GAS" }), 200, { decision: "APPROVE", reason_codes: ["HOLD_CAPACITY_EXCEEDED"], matched_rules: ["R-A"], actions: [], balance_after: 0, facts: { "f.out_count_10m": 0 } });
const e7 = add(ev(7, "MFS_CASHOUT", { customer: cust(1), account_id: "A-1", amount: 100, agent_id: "AG", geo: "Dhaka", memo: "a GIFT for you" }), 200, { decision: "DECLINE", reason_codes: ["SOCIAL_ENGINEERING_SCAM"], matched_rules: ["R-B"], actions: [{ type: "FREEZE", account_id: "A-1" }], balance_after: 45000, facts: { "f.out_count_10m": 2 } });
const e8 = add(ev(8, "BILL_PAY", { customer: cust(1), account_id: "A-1", amount: 10, biller_category: "GAS" }), 200, { decision: "DECLINE", reason_codes: ["ACCOUNT_FROZEN"], matched_rules: [], actions: [], balance_after: 45000 });
add(ev(9, "BILL_PAY", { customer: cust(2), account_id: "A-2", amount: 5, biller_category: "GAS" }), 200, { decision: "DECLINE", reason_codes: ["INSUFFICIENT_FUNDS"], matched_rules: [], actions: [], balance_after: 0 });
const login = (seq) => ev(seq, "LOGIN", { customer: cust(1), device_id: "D-1", geo: "Dhaka", success: false });
const e10 = login(10), e11 = login(11), e12 = login(12);
add(e12, 200, ACK, "ooo"); add(e11, 200, ACK, "ooo");
add(e10, 409, { error: "STALE_SEQ" });
add(e7, 200, d[6].body);
add({ ...e8, amount: 11 }, 409, { error: "PAYLOAD_MISMATCH" });
const good13 = ev(13, "BILL_PAY", { customer: cust(2), account_id: "A-2", amount: 5, biller_category: "GAS" });
add({ ...good13, amount: -5 }, 400, { error: "INVALID_FIELD" });
add({ ...good13, amount: 1.5 }, 400, { error: "INVALID_FIELD" });
add({ ...good13, ts: "2026-12-10 22:00:00" }, 400, { error: "INVALID_FIELD" });
add({ ...good13, biller_category: null }, 400, { error: "MISSING_FIELD" });
add({ ...good13, type: "REFUND" }, 400, { error: "UNKNOWN_TYPE" });
add({ ...good13, account_id: "A-77" }, 400, { error: "UNKNOWN_ACCOUNT" });
add({ ...good13, session_id: "NOPE-" + Date.now() }, 400, { error: "UNKNOWN_SESSION" }, "seq", { keepSession: true });
d.push({ wave: "seq", raw: "{not json", event: { seq: 13, type: "raw" }, status: 400, body: { error: "MALFORMED_JSON" } });
d.push({ wave: "seq", raw: "[1,2]", event: { seq: 13, type: "raw-array" }, status: 400, body: { error: "MALFORMED_JSON" } });
add(good13, 200, { decision: "DECLINE", reason_codes: ["INSUFFICIENT_FUNDS"], matched_rules: [], actions: [], balance_after: 0 });
// rush: 30 concurrent 1000-Taka credits then debits on A-2
for (let i = 0; i < 30; i++) add(ev(14 + i, "REMITTANCE_IN", { customer: cust(2), account_id: "A-2", amount: 1000, source_country: "AE" }), 200, { decision: "APPROVE", reason_codes: ["NONE"], balance_after: 1000 * (i + 1) }, "rush", { gapMs: 0 });
for (let i = 0; i < 30; i++) add(ev(44 + i, "BILL_PAY", { customer: cust(2), account_id: "A-2", amount: 1500, biller_category: "GAS" }), 200, i < 20 ? { decision: "APPROVE", reason_codes: ["NONE"], balance_after: 30000 - 1500 * (i + 1) } : { decision: "DECLINE", reason_codes: ["INSUFFICIENT_FUNDS"], balance_after: 0 }, "rush2", { gapMs: 0 });
add(ev(74, "SESSION_END", {}), 200, ACK);
writeFileSync("stress.json", JSON.stringify({ night: "stress", deliveries: d }, null, 1));
