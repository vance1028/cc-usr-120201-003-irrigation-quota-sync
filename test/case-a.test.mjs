import test from "node:test";
import assert from "node:assert/strict";
import { buildCaseARuntime } from "../src/irrigation/case-a-story.mjs";
import { buildReport, formatReport } from "../src/irrigation/report.mjs";
import { assertVerified } from "../src/irrigation/verify.mjs";

const m3 = (milli) => Number((milli / 1000).toFixed(3));

function build() {
  const built = buildCaseARuntime();
  assertVerified(built.rt);
  return built;
}

test("案例 A：重复消息按 messageId 合并、eventId 重放整单忽略", () => {
  const { rt, contractStats } = build();
  assert.equal(contractStats.receivedRecords, 6);
  assert.equal(contractStats.uniqueMessages, 5); // msg-002 两条接收记录
  const msg002 = Object.values(rt.state.facts).find((f) => f.messageId === "msg-002");
  assert.ok(msg002);
  assert.equal(msg002.eventIds.length, 2, "evt-002/evt-004 合并为同一设备消息的两条接收凭据");
  const before = m3(rt.state.entitlements["ENT-B-P3"].ledger.usedMilli);
  // 重放一条已入账的接收记录（同 eventId）
  const redeliver = rt.ingest([
    {
      eventId: "evt-002", messageId: "msg-002", deviceId: "irrigation-quota-sync-dev-01",
      type: "valve_opened", sequence: 2, observedAt: "2026-11-30T08:20:00.000Z",
      receivedAt: "2026-11-30T09:05:00.000Z", payload: { value: 18, unit: "synthetic" },
    },
  ]);
  assert.equal(redeliver.replayRecords, 1);
  assert.equal(redeliver.newMessages, 0);
  assert.equal(m3(rt.state.entitlements["ENT-B-P3"].ledger.usedMilli), before);
});

test("案例 A：命令/预留不等于用水，流量按代际结清并释放差额", () => {
  const { rt } = build();
  const a1 = rt.state.arrangements["ARR-1"].derived;
  const a3 = rt.state.arrangements["ARR-3"].derived;
  const a4 = rt.state.arrangements["ARR-4"].derived;

  assert.equal(a1.phase, "stopped_emergency");
  assert.equal(m3(a1.usedMilli), 7.8, "M-01 累计读数差分合计 7.8");
  assert.equal(m3(a1.releasedMilli), 10.2, "计划 18 - 实际 7.8 释放");

  const m3account = rt.state.meterAccounts["M-03"];
  assert.equal(m3account.generations.length, 2, "换表后两个计量代际");
  assert.equal(m3(m3account.generations[0].totalMilli), 6.0);
  assert.equal(m3(m3account.generations[1].totalMilli), 4.8, "gen-2 含会话内 4.0 与会话外脉冲 0.8");
  assert.equal(m3(a3.usedMilli), 10.0, "ARR-3 只认会话内核量 6+4=10");
  assert.equal(m3(a3.releasedMilli), 6.0);
  assert.equal(a3.executedAfterTerminal, true, "后台取消但设备执行必须留痕");

  assert.equal(m3(a4.usedMilli), 8.0);
  assert.equal(a4.phase, "completed");
});

test("案例 A：已开始安排的最低完成水量保护拒绝压低/取消", () => {
  const { rejected } = build();
  assert.equal(rejected.adjust.rejected, true);
  assert.equal(rejected.adjust.code, "MIN_COMPLETION_PROTECTED");
  assert.equal(rejected.cancel.rejected, true);
  assert.equal(rejected.cancel.code, "STARTED_IRRIGATION_PROTECTED");
});

test("案例 A：共享泵站冲突保留两来源、峰值 36>28，缓解后才允许新安排", () => {
  const { rt } = build();
  const conflicts = Object.values(rt.state.conflicts);
  assert.equal(conflicts.length, 1);
  const c = conflicts[0];
  assert.equal(m3(c.peakLoadMilliPerHour), 36);
  assert.equal(m3(c.capacityMilliPerHour), 28);
  assert.equal(c.sources.length, 2);
  const ids = c.sources.map((s) => s.arrangementId).sort();
  assert.deepEqual(ids, ["ARR-1", "ARR-3"]);
  assert.equal(c.status, "mitigated");
  assert.ok(c.mitigation.note);

  // 历史流量未被任何处置修改
  assert.equal(m3(rt.state.arrangements["ARR-3"].derived.usedMilli), 10.0);
});

test("案例 A：本地急停在断网边界内立即关 GW-01 阀门，不越界影响 GW-02", () => {
  const { rt } = build();
  const est = rt.state.estops["EST-LOCAL-GW01"];
  assert.ok(est);
  assert.equal(est.source, "local-button");
  assert.equal(est.scope.kind, "gateway");
  assert.equal(est.scope.targetId, "GW-01");
  // V-01 关闭事实来自 local-button；V-03 会话一直持续到 09:05
  const v01 = Object.values(rt.state.sessions).find((s) => s.valveId === "V-01");
  assert.equal(v01.closeSource, "local-button");
  assert.match(v01.closeReason, /emergency-stop/);
  const v03 = Object.values(rt.state.sessions).find((s) => s.valveId === "V-03");
  assert.equal(v03.closeReason, "schedule-end");
});

test("案例 A：地块转交隔离旧命令，原额度关闭且不转移，新农户独立额度结算", () => {
  const { rt } = build();
  assert.equal(rt.state.plots["P-02"].holderFarmerId, "F-BETA");
  const q = rt.state.quarantine.find((x) => x.arrangementId === "ARR-2");
  assert.ok(q);
  assert.equal(q.oldFarmerId, "F-ALPHA");
  assert.equal(q.newFarmerId, "F-BETA");
  const arr2 = rt.state.arrangements["ARR-2"];
  assert.equal(arr2.status, "revoked");
  assert.equal(arr2.farmerId, "F-ALPHA", "撤销命令仍记原农户");
  assert.ok(rt.state.entitlements["ENT-A-P2"].closedAtTransfer);
  assert.equal(rt.state.arrangements["ARR-4"].entitlementId, "ENT-B-P2");
  const a2 = rt.state.entitlements["ENT-A-P2"].ledger;
  const b2 = rt.state.entitlements["ENT-B-P2"].ledger;
  assert.equal(m3(a2.usedMilli), 0);
  assert.equal(m3(a2.releasedMilli), 6);
  assert.equal(m3(b2.usedMilli), 8);
  assert.equal(m3(b2.availableMilli), 16);
});

test("案例 A：无法确认水量单列且不占额度；待确认清单含缺水量与会话外脉冲", () => {
  const { rt } = build();
  const late = rt.state.unconfirmedAttributions.find((u) => u.factId === "MSG:story-m03-late-pulse");
  assert.ok(late);
  assert.equal(late.code, "FLOW_OUTSIDE_SESSION");
  assert.equal(late.milli, 800);
  assert.equal(late.entitlementId, "ENT-B-P3");
  const pending = Object.values(rt.state.pendingItems).filter((p) => p.status === "open");
  const codes = pending.map((p) => p.code);
  assert.ok(codes.includes("MISSING_FLOW_AMOUNT"));
  assert.ok(codes.includes("FLOW_OUTSIDE_SESSION"));
  const ent3 = rt.state.entitlements["ENT-B-P3"].ledger;
  assert.equal(m3(ent3.unconfirmedMilli), 0.8);
  assert.equal(m3(ent3.availableMilli), 20, "0.8 未确认不扣可用额度（30-10）");
});

test("案例 A：最终报告回答四个问题且文本包含关键结论", () => {
  const { rt } = build();
  const report = formatReport(rt);
  assert.ok(report.includes("地块可灌性结论"));
  assert.ok(report.includes("额度占用与释放"));
  assert.ok(report.includes("阀门当前应有状态"));
  assert.ok(report.includes("仍等待现场确认的事实"));
  assert.match(report, /P-03 河西三号地[^\n]*【暂停】/);
  assert.match(report, /P-01 河东一号地[^\n]*【可灌】/);
  assert.ok(report.includes("一致 ✓"));
  const view = buildReport(rt);
  assert.equal(view.summary.plotsSuspended, 1);
  assert.equal(view.summary.pendingOpen, 2);
  for (const v of view.valves) assert.equal(v.alignment, "aligned");
});
