#!/usr/bin/env node
// 资料包结构校验：用法 node src/validate-pack.mjs <pack.json>
import process from "node:process";
import { loadPackFile } from "./irrigation/pack-schema.mjs";

const packPath = process.argv[2];
if (!packPath) {
  console.error("用法：node src/validate-pack.mjs <irrigation-pack.json>");
  process.exit(2);
}
try {
  const pack = loadPackFile(packPath);
  console.log(`资料包结构有效：${pack.scenarioId}（${pack.title ?? ""}）`);
  console.log(
    `  合作社 ${pack.coop?.id}｜农户 ${pack.farmers?.length ?? 0}｜地块 ${pack.plots?.length ?? 0}｜` +
    `网关 ${pack.gateways?.length ?? 0}｜泵站 ${pack.pumpStations?.length ?? 0}｜额度 ${pack.entitlements?.length ?? 0}｜` +
    `安排 ${pack.arrangements?.length ?? 0}｜事件 ${pack.events?.length ?? 0}`,
  );
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
