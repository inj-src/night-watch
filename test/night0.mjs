// Replays a night file (Night 0 format) against a running service and diffs every graded field.
import { readFileSync } from "node:fs";
const base = process.env.BASE_URL || "http://127.0.0.1:8787";
const file = process.argv[2] || "docs/Night_Watch_Night_0.json";
const night = JSON.parse(readFileSync(file, "utf8"));
const sid = "T-" + Date.now(); // fresh session per run
const send = async (d) => {
  const body = typeof d.raw === "string" ? d.raw : JSON.stringify({ ...d.event, session_id: d.event.session_id === undefined ? undefined : (d.keepSession ? d.event.session_id : sid) });
  const t0 = Date.now();
  const r = await fetch(base + "/decide", { method: "POST", headers: { "content-type": "application/json" }, body });
  let got; try { got = await r.json(); } catch { got = "<not json>"; }
  return { status: r.status, got, ms: Date.now() - t0 };
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let fail = 0, checks = 0;
const check = (d, res) => {
  const tag = `seq ${d.event?.seq} ${d.event?.type} (${res.ms} ms)`;
  const problems = [];
  if (res.status !== d.status) problems.push(`status ${res.status} != ${d.status}`);
  for (const k of ["error", "decision", "reason_codes", "matched_rules", "actions", "balance_after"]) {
    if (!(k in d.body)) continue;
    checks++;
    if (!same(res.got?.[k], d.body[k])) problems.push(`${k}: ${JSON.stringify(res.got?.[k])} != ${JSON.stringify(d.body[k])}`);
  }
  for (const [k, v] of Object.entries(d.body.facts ?? {})) {
    checks++;
    if (!same(res.got?.facts?.[k], v)) problems.push(`facts.${k}: ${JSON.stringify(res.got?.facts?.[k])} != ${JSON.stringify(v)}`);
  }
  if (problems.length) { fail += problems.length; console.log("FAIL", tag, "\n   " + problems.join("\n   ")); }
  else console.log("ok  ", tag);
};
const ds = night.deliveries;
for (let i = 0; i < ds.length; ) {
  if (ds[i].wave === "seq" || !ds[i].wave) { check(ds[i], await send(ds[i])); i++; continue; }
  // Any other wave is sent as a burst, in file order, staggered a little.
  const w = ds[i].wave; const batch = [];
  while (i < ds.length && ds[i].wave === w) batch.push(ds[i++]);
  const rs = await Promise.all(batch.map((d, j) => new Promise((ok) => setTimeout(() => ok(send(d)), j * (d.gapMs ?? 40)))));
  batch.forEach((d, j) => check(d, rs[j]));
}
console.log(fail ? `\n${fail} failed of ${checks} checks` : `\nall ${checks} checks passed`);
process.exit(fail ? 1 : 0);
