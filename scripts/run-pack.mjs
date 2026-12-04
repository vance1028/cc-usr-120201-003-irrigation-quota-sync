#!/usr/bin/env node
// 通用资料包运行器：用任意一份 irrigation-pack/v1 资料运行同一项目，
// 输出完整中文对账报告、执行不变量自检，并落盘 JSON 视图。
// 用法：node scripts/run-pack.mjs fixtures/packs/coop-beishan.json
import path from "node:path";
import fs from "node:fs";
import { loadPackFile } from "../src/irrigation/pack-schema.mjs";
import { Runtime } from "../src/irrigation/engine.mjs";
import { formatReport, buildReport } from "../src/irrigation/report.mjs";
import { verifyRuntime } from "../src/irrigation/verify.mjs";

const packArg = process.argv[2] ?? "fixtures/packs/coop-beishan.json";
const abs = path.resolve(process.cwd(), packArg);

let pack;
try {
  pack = loadPackFile(abs);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const rt = Runtime.fromPack(pack);
const checks = verifyRuntime(rt);
const failed = checks.filter((c) => !c.ok);

console.log(formatReport(rt));

const outDir = path.resolve(process.cwd(), ".irrigation", "reports");
fs.mkdirSync(outDir, { recursive: true });
const jsonPath = path.join(outDir, `${pack.scenarioId}-report.json`);
fs.writeFileSync(jsonPath, JSON.stringify(buildReport(rt), null, 2), "utf8");

console.log("\n" + "=".repeat(78));
console.log(`资料包：${pack.scenarioId}（${pack.title}）`);
console.log(`不变量自检：${checks.length - failed.length}/${checks.length} 通过`);
console.log(`结构化查询视图已写入：${jsonPath}`);
if (failed.length) {
  for (const f of failed) console.error(`  ✗ ${f.name}${f.detail ? ` —— ${f.detail}` : ""}`);
  process.exit(1);
}
console.log("运行完成。");
