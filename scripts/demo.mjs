#!/usr/bin/env node
// 案例 A 端到端办理演示：按时间线驱动真实运行时（创建安排、模拟断连、
// 离线执行阀门/流量、墒情更新、取消、本地急停、重连、转交、冲突处置、
// 新农户安排、跨日迟到事实），最后打印完整查询报告并做不变量校验。
// 运行：npm run demo
import assert from "node:assert/strict";
import { buildCaseARuntime } from "../src/irrigation/case-a-story.mjs";
import { formatReport, buildReport } from "../src/irrigation/report.mjs";
import { assertVerified } from "../src/irrigation/verify.mjs";

const started = Date.now();
const { rt, steps, contract, contractStats, rejected } = buildCaseARuntime();

console.log("==============================================================");
console.log(" 联合灌区：用水资格 · 共享水量 · 阀门配置 · 实际流量对账 端到端演示");
console.log("==============================================================");
console.log(`契约资料：${contract.scenarioId}｜接收记录 ${contractStats.receivedRecords} 条 → 唯一设备消息 ${contractStats.uniqueMessages} 条` +
  `（重复转发 ${contractStats.duplicateForwardRecords} 条已合并）；换表 ${contractStats.meterReplacements} 次；重连 ${contractStats.reconnects} 次；缺水量流量 ${contractStats.flowWithoutAmount} 条。`);
console.log("");

for (const step of steps) {
  console.log(`▸ [${step.at}] ${step.title}`);
  if (step.detail) console.log(`  ${step.detail}`);
}

// 模拟中继把契约场景的全部接收记录再转发一遍（重复投递）
const redelivery = rt.ingest(contract.events);
console.log("");
console.log(`▸ 重复投递压测：再次送入契约 ${contract.events.length} 条记录 → 整单重放忽略 ${redelivery.replayRecords} 条，新增消息 ${redelivery.newMessages} 条；已结算水量保持不变。`);

// 关键业务断言（把需求中的硬规则钉死）
const s = rt.state;
const rep = buildReport(rt);
const arr = (id) => s.arrangements[id];
const m3 = (milli) => Number((milli / 1000).toFixed(3));

assert.equal(rejected.adjust.rejected, true, "已开始安排压低到最低水量以下必须被拒绝");
assert.equal(rejected.adjust.code, "MIN_COMPLETION_PROTECTED");
assert.equal(rejected.cancel.rejected, true, "已开始安排不能直接取消");
assert.equal(rejected.cancel.code, "STARTED_IRRIGATION_PROTECTED");

// ARR-1：累计读数差分 7.8，计划 18 → 释放 10.2
assert.equal(m3(arr("ARR-1").derived.usedMilli), 7.8, "ARR-1 已用应为 7.8");
assert.equal(m3(arr("ARR-1").derived.releasedMilli), 10.2, "ARR-1 释放应为 10.2");
assert.equal(arr("ARR-1").derived.phase, "stopped_emergency");

// ARR-2：急停阻止 + 转交撤销，零用水，6 全部释放且隔离给 alpha 旧命令
assert.equal(arr("ARR-2").derived.usedMilli, 0);
assert.equal(arr("ARR-2").status, "revoked");
assert.equal(arr("ARR-2").farmerId, "F-ALPHA", "撤销命令仍属原农户");
assert.ok(s.quarantine.some((q) => q.arrangementId === "ARR-2" && q.oldFarmerId === "F-ALPHA" && q.newFarmerId === "F-BETA"));

// ARR-3：取消后离线执行，两代表合计 10.0，事实入账
assert.equal(m3(arr("ARR-3").derived.usedMilli), 10.0, "ARR-3 两代计量合计 10.0");
assert.equal(arr("ARR-3").derived.executedAfterTerminal, true);
assert.equal(m3(arr("ARR-3").derived.releasedMilli), 6.0);
const m3Account = s.meterAccounts["M-03"];
assert.equal(m3Account.generations.length, 2, "M-03 应有两个计量代际");
assert.equal(m3(m3Account.generations[0].totalMilli), 6.0);
// gen-2 表计总量含会话内 2+2=4.0 与夜间会话外脉冲 0.8（该 0.8 进表计账户与未确认，不进 ARR-3 已用）
assert.equal(m3(m3Account.generations[1].totalMilli), 4.8, "gen-2 表计总量含夜间脉冲 4.8");

// 夜间 0.8 脉冲进入无法确认，归属 P-03 / ENT-B-P3
const late = s.unconfirmedAttributions.find((u) => u.factId === "MSG:story-m03-late-pulse");
assert.ok(late && late.code === "FLOW_OUTSIDE_SESSION" && late.milli === 800);
assert.equal(late.entitlementId, "ENT-B-P3");

// 冲突：V-01(18)+V-03(18)=36 > 28，来源两条，已缓解但保留
const conflict = Object.values(s.conflicts)[0];
assert.ok(conflict, "应检测到泵站超能力冲突");
assert.equal(m3(conflict.peakLoadMilliPerHour), 36);
assert.equal(m3(conflict.capacityMilliPerHour), 28);
assert.equal(conflict.sources.length, 2);
assert.equal(conflict.status, "mitigated");
assert.ok(conflict.mitigation?.note);

// 转交后 P-02 当前持有人 beta，新额度 ARR-4 用新额度结算 8.0
assert.equal(s.plots["P-02"].holderFarmerId, "F-BETA");
assert.equal(m3(arr("ARR-4").derived.usedMilli), 8.0);
assert.equal(arr("ARR-4").entitlementId, "ENT-B-P2");
const entA2 = s.entitlements["ENT-A-P2"];
const entB2 = s.entitlements["ENT-B-P2"];
assert.ok(entA2.closedAtTransfer);
assert.equal(m3(entA2.ledger.usedMilli), 0, "原农户 P-02 额度下 ARR-2 零用水");
assert.equal(m3(entA2.ledger.releasedMilli), 6.0);
assert.equal(m3(entB2.ledger.usedMilli), 8.0, "新农户额度只承担 ARR-4");
assert.equal(m3(entB2.ledger.availableMilli), 16.0);

// 待确认清单包含缺水量消息与夜间脉冲
const pendingCodes = Object.values(s.pendingItems).filter((p) => p.status === "open").map((p) => p.code);
assert.ok(pendingCodes.includes("MISSING_FLOW_AMOUNT"), `待确认应含缺水量消息：${pendingCodes.join(",")}`);
assert.ok(pendingCodes.includes("FLOW_OUTSIDE_SESSION"));

// 阀门最终状态全部与应有状态一致（均关闭）
for (const v of rep.valves) assert.equal(v.alignment, "aligned", `阀门 ${v.valveId} 应一致：${v.alignment}`);

const checks = assertVerified(rt);

console.log("");
console.log(formatReport(rt));

console.log("");
console.log("=".repeat(78));
console.log(`演示断言全部通过；不变量自检 ${checks.length} 项通过；耗时 ${Date.now() - started}ms。`);
console.log("提示：可用 `npm run pack -- fixtures/packs/coop-beishan.json` 运行另一份合作社资料；");
console.log("      可用 `node src/cli.mjs init fixtures/packs/coop-qingxi.json && node src/cli.mjs report` 进入交互式办理。");
