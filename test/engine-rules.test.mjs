import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Runtime } from "../src/irrigation/engine.mjs";
import { loadPackFile } from "../src/irrigation/pack-schema.mjs";
import { buildReport } from "../src/irrigation/report.mjs";
import { DomainError } from "../src/irrigation/units.mjs";

const PACK_A = fileURLToPath(new URL("../fixtures/packs/coop-qingxi.json", import.meta.url));

function freshA(clock = "2026-11-30T08:00:00.000Z") {
  const rt = Runtime.fromPack(loadPackFile(PACK_A));
  rt.setClock(clock);
  return rt;
}

function expectCode(fn, code) {
  try {
    fn();
    assert.fail(`应当抛出 ${code}`);
  } catch (err) {
    assert.ok(err instanceof DomainError, `应为 DomainError，实际 ${err}`);
    assert.equal(err.code, code);
  }
}

test("核心防重账：创建安排只形成预留，命令/下发不算已用水", () => {
  const rt = freshA();
  const arr = rt.createArrangement({
    id: "R-1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1",
    plannedM3: 12, minCompletionM3: 6,
    windowStart: "2026-11-30T09:00:00Z", windowEnd: "2026-11-30T10:00:00Z",
    at: "2026-11-30T08:30:00Z",
  });
  const L = rt.state.entitlements["ENT-A-P1"].ledger;
  assert.equal(arr.status, "dispatched");
  assert.equal(L.usedMilli, 0, "没有任何流量事实前已用必须为 0");
  assert.equal(L.reservedMilli, 12000, "预留 12 m³");
  assert.equal(L.availableMilli, 28000);
  // 设备回报 schedule_reserved（命令已发送/已登记）仍然不是用水
  rt.ingest([{
    eventId: "t-e1", messageId: "t-m1", deviceId: "irrigation-quota-sync-dev-01",
    type: "schedule_reserved", sequence: 1, observedAt: "2026-11-30T08:31:00Z",
    receivedAt: "2026-11-30T08:31:02Z", payload: { arrangementId: "R-1", actor: "alpha" },
  }]);
  assert.equal(rt.state.entitlements["ENT-A-P1"].ledger.usedMilli, 0);
});

test("规划校验：高墒情观测阻断新开安排（未开始可调整的规则入口）", () => {
  const rt = freshA();
  rt.addObservation({ plotId: "P-02", moisturePct: 88, at: "2026-11-30T08:40:00Z", source: "probe" });
  expectCode(() => rt.createArrangement({
    id: "R-MOIST", farmerId: "F-ALPHA", plotId: "P-02", valveId: "V-02", entitlementId: "ENT-A-P2",
    plannedM3: 5, windowStart: "2026-11-30T09:00:00Z", windowEnd: "2026-11-30T09:30:00Z",
    at: "2026-11-30T08:45:00Z",
  }), "MOISTURE_PAUSE");
});

test("规划校验：共享泵站窗口投影超能力被拒绝并列出竞争来源", () => {
  const rt = freshA();
  const base = { at: "2026-11-30T08:30:00Z", windowStart: "2026-11-30T10:00:00Z", windowEnd: "2026-11-30T10:30:00Z" };
  rt.createArrangement({ id: "C1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1", plannedM3: 4, ...base });
  rt.createArrangement({ id: "C2", farmerId: "F-ALPHA", plotId: "P-02", valveId: "V-02", entitlementId: "ENT-A-P2", plannedM3: 4, ...base });
  // 18+12=30 ≤ 40；再加 V-03 的 18 → 48 > 40
  expectCode(() => rt.createArrangement({
    id: "C3", farmerId: "F-BETA", plotId: "P-03", valveId: "V-03", entitlementId: "ENT-B-P3", plannedM3: 4, ...base,
  }), "PUMP_CAPACITY_EXCEEDED");
});

test("规划校验：额度不足与农户-地块持有不一致被拒绝", () => {
  const rt = freshA();
  expectCode(() => rt.createArrangement({
    id: "Q1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1",
    plannedM3: 41, windowStart: "2026-11-30T09:00:00Z", windowEnd: "2026-11-30T10:00:00Z", at: "2026-11-30T08:30:00Z",
  }), "QUOTA_INSUFFICIENT");
  expectCode(() => rt.createArrangement({
    id: "H1", farmerId: "F-BETA", plotId: "P-01", valveId: "V-01",
    plannedM3: 2, windowStart: "2026-11-30T09:00:00Z", windowEnd: "2026-11-30T09:30:00Z", at: "2026-11-30T08:30:00Z",
  }), "PLOT_HOLDER_MISMATCH");
});

test("转交：无新农户额度时地块进入暂停，旧额度关闭且命令撤销隔离", () => {
  const rt = freshA();
  rt.createArrangement({
    id: "T1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1",
    plannedM3: 5, windowStart: "2026-11-30T14:00:00Z", windowEnd: "2026-11-30T14:30:00Z", at: "2026-11-30T09:00:00Z",
  });
  const result = rt.transferPlot({ plotId: "P-01", toFarmerId: "F-BETA", at: "2026-11-30T09:30:00Z", reason: "换地" });
  assert.equal(result.entitlement, null);
  assert.deepEqual(result.revoked, ["T1"]);
  assert.equal(rt.state.arrangements["T1"].status, "revoked");
  assert.equal(rt.state.quarantine[0].newFarmerId, "F-BETA");
  rt.setClock("2026-11-30T10:00:00Z");
  const report = buildReport(rt);
  const p1 = report.plots.find((p) => p.plotId === "P-01");
  assert.equal(p1.irrigable, false);
  assert.ok(p1.blockers.some((c) => c.code === "NO_ENTITLEMENT"));
  assert.ok(rt.state.entitlements["ENT-A-P1"].closedAtTransfer);
});

test("本地急停边界只闭合本网关会话；累计读数回退登记异常且水量不臆造", () => {
  const rt = freshA();
  rt.createArrangement({
    id: "E1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1",
    plannedM3: 10, minCompletionM3: 5, windowStart: "2026-11-30T09:00:00Z", windowEnd: "2026-11-30T10:00:00Z",
    at: "2026-11-30T08:50:00Z",
  });
  rt.ingest([
    { eventId: "e-o1", messageId: "m-o1", deviceId: "irrigation-quota-sync-dev-01", type: "valve_opened", sequence: 1, observedAt: "2026-11-30T09:00:00Z", receivedAt: "2026-11-30T09:00:01Z", payload: { valveId: "V-01", arrangementId: "E1" } },
    { eventId: "e-r1", messageId: "m-r1", deviceId: "irrigation-quota-sync-dev-01", type: "flow_increment", sequence: 2, observedAt: "2026-11-30T09:10:00Z", receivedAt: "2026-11-30T09:10:02Z", payload: { meterId: "M-01", readingM3: 10 } },
    { eventId: "e-r2", messageId: "m-r2", deviceId: "irrigation-quota-sync-dev-01", type: "flow_increment", sequence: 3, observedAt: "2026-11-30T09:20:00Z", receivedAt: "2026-11-30T09:20:02Z", payload: { meterId: "M-01", readingM3: 5 } },
  ]);
  const est = rt.triggerLocalEstop({ gatewayId: "GW-01", at: "2026-11-30T09:25:00Z", id: "EST-T" });
  assert.ok(est.closedSessions.length >= 1);
  const anomalies = rt.state.meterAccounts["M-01"].anomalies.map((a) => a.code);
  assert.ok(anomalies.includes("COUNTER_REGRESSION"));
  const pendingCodes = Object.values(rt.state.pendingItems).map((p) => p.code);
  assert.ok(pendingCodes.includes("COUNTER_REGRESSION") || pendingCodes.includes("MISSING_FLOW_AMOUNT"));
  // GW-02 没有任何会话被该急停影响
  const gw2Sessions = Object.values(rt.state.sessions).filter((s) => s.gatewayId === "GW-02");
  assert.equal(gw2Sessions.length, 0);
});

test("未开始安排可因墒情自由调减/取消并释放预留", () => {
  const rt = freshA();
  rt.createArrangement({
    id: "U1", farmerId: "F-ALPHA", plotId: "P-02", valveId: "V-02", entitlementId: "ENT-A-P2",
    plannedM3: 8, minCompletionM3: 4, windowStart: "2026-11-30T15:00:00Z", windowEnd: "2026-11-30T16:00:00Z",
    at: "2026-11-30T09:00:00Z",
  });
  rt.adjustArrangement("U1", { plannedM3: 3, at: "2026-11-30T09:10:00Z", reason: "泵站限流+墒情" });
  assert.equal(rt.state.arrangements["U1"].plannedM3, 3, "未开始安排可直接调减计划");
  rt.cancelArrangement("U1", { at: "2026-11-30T09:12:00Z", reason: "moisture" });
  const d = rt.state.arrangements["U1"].derived;
  assert.equal(d.phase, "canceled");
  assert.equal(Number((d.releasedMilli / 1000).toFixed(3)), 3);
  assert.equal(rt.state.entitlements["ENT-A-P2"].ledger.reservedMilli, 0);
});
