// Distributions from test-results/perf/results.ndjson (written by perf/channel.spec.ts).
import { readFileSync } from "node:fs";

const rows = readFileSync(process.argv[2] ?? "test-results/perf/results.ndjson", "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));

const stats = (values) => {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return "n/a";
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return `n=${v.length} min=${v[0]} p50=${q(0.5)} p90=${q(0.9)} max=${v.at(-1)} (ms)`;
};

for (const [group, list] of Object.entries(Object.groupBy(rows, (r) => r.blocked ? `blocked ${r.blocked}` : "all relays"))) {
  console.log(`\n== ${group}: ${list.length} runs`);
  console.log("cold first row:", stats(list.map((r) => r.coldFirstRowMs)), `hangs=${list.filter((r) => r.coldHang).length}`);
  console.log("warm first row:", stats(list.map((r) => r.warmFirstRowMs)), `hangs=${list.filter((r) => r.warmHang).length}`);
  const pages = list.flatMap((r) => r.history?.pages ?? []);
  console.log("history page:  ", stats(pages.map((p) => p.ms)));
  const stalls = list.flatMap((r) => r.history?.stalls ?? []);
  console.log(`stalls >2s: ${stalls.length}`, stalls.slice(0, 10).map((s) => `${s.ms}ms@${s.atRows}${s.hang ? " (captured)" : ""}`).join(", "));
  console.log("rows reached:", list.map((r) => `${r.history?.totalRows ?? "-"}${r.history?.reachedEnd ? " (end)" : ""}`).join(", "));
}
