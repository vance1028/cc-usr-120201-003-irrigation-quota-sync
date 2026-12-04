import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../src/irrigation/engine.mjs";
import { loadPackFile } from "../src/irrigation/pack-schema.mjs";
import { buildReport } from "../src/irrigation/report.mjs";
import { assertVerified } from "../src/irrigation/verify.mjs";

const PACK_PATH = fileURLToPath(new URL("../fixtures/packs/coop-beishan.json", import.meta.url));
const m3 = (milli) => Number((milli / 1000).toFixed(3));

function loadB() {
  const pack = loadPackFile(PACK_PATH);
  const rt = Runtime.fromPack(pack);
  assertVerified(rt);
  return { pack, rt, report: buildReport(rt) };
}

test("案例 B：另一份合作社资料完整运行，59 项不变量通过", () => {
  const { pack, report } = loadB();
  assert.equal(pack.scenarioId, "coop-beishan-case-b");
  assert.equal(report.coop.id, "coop-beishan");
  assert.equal(report.summary.plotsTotal, 3);
  assert.equal(report.summary.plotsSuspended, 3, "冲突+墒情使三块地均暂停");
});

test("案例 B：三方叠加冲突峰值 46>24 且三个来源全部保留，冲突未缓解限制后续", () => {
  const { rt, report } = loadB();
  const c = Object.values(rt.state.conflicts)[0];
  assert.ok(c);
  assert.equal(c.status, "open");
  assert.equal(m3(c.peakLoadMilliPerHour), 46);
  assert.equal(m3(c.capacityMilliPerHour), 24);
  assert.deepEqual(
    c.sources.map((s) => s.arrangementId).sort(),
    ["B-ARR1", "B-ARR2", "B-ARR3"],
  );
  // 泵站受限 -> 为该泵站新建安排必须被拒绝
  assert.throws(
    () => rt.createArrangement({
      id: "B-NEW", farmerId: "B-F01", plotId: "B-P1", valveId: "B-V1", entitlementId: "B-ENT1",
      plannedM3: 2, windowStart: "2027-03-16T10:00:00Z", windowEnd: "2027-03-16T10:20:00Z",
      at: "2027-03-16T09:00:00Z",
    }),
    (err) => err.code === "PUMP_CONFLICT_RESTRICTION",
  );
  // 缓解后同样的请求可以通过能力与额度检查（窗口在次日，无竞争）
  rt.resolveConflict(c.id, { note: "已核对三来源，后续按 24 限值错峰", at: "2027-03-16T09:30:00Z" });
  const arr = rt.createArrangement({
    id: "B-NEW", farmerId: "B-F01", plotId: "B-P1", valveId: "B-V1", entitlementId: "B-ENT1",
    plannedM3: 2, windowStart: "2027-03-16T10:00:00Z", windowEnd: "2027-03-16T10:20:00Z",
    at: "2027-03-16T09:31:00Z",
  });
  assert.equal(arr.status, "dispatched");
});

test("案例 B：换表代际、重复转发、乱序与跨日不改变结算", () => {
  const { rt } = loadB();
  const m3acc = rt.state.meterAccounts["B-M1"];
  // 累计读数 2.6/5.2/7.8/10.6（其中 7.8 有一条次日重复转发）
  assert.equal(m3(m3acc.totalMilli), 10.6);
  const r3 = Object.values(rt.state.facts).find((f) => f.messageId === "B-MSG-M1-R3");
  assert.equal(r3.eventIds.length, 2, "B-EV-104 与隔夜 B-EV-105 同消息合并");
  const m3acc3 = rt.state.meterAccounts["B-M3"];
  assert.equal(m3acc3.generations.length, 2);
  assert.equal(m3(m3acc3.generations[0].totalMilli), 6.0);
  // gen-2 的 1.5 脉冲有隔夜重复转发（B-EV-401 同 messageId），只计一次
  assert.equal(m3(m3acc3.generations[1].totalMilli), 1.5);
  const g2 = Object.values(rt.state.facts).find((f) => f.messageId === "B-MSG-M3-G2-1");
  assert.equal(g2.eventIds.length, 2);
  // B-V2 关闭也有跨日重复
  const v2close = Object.values(rt.state.facts).find((f) => f.messageId === "B-MSG-V2-CLOSE");
  assert.equal(v2close.eventIds.length, 2);
});

test("案例 B：会话外脉冲与未知表计进入无法确认，不进安排已用", () => {
  const { rt, report } = loadB();
  const arr3 = rt.state.arrangements["B-ARR3"].derived;
  assert.equal(m3(arr3.usedMilli), 6.0, "只有 gen1 三个会话内增量被确认");
  const codes = rt.state.unconfirmedAttributions.map((u) => u.code).sort();
  assert.ok(codes.includes("FLOW_OUTSIDE_SESSION"));
  assert.ok(codes.includes("METER_WITHOUT_VALVE"));
  const ent3 = report.entitlements.find((e) => e.id === "B-ENT3");
  assert.equal(m3(ent3.ledger.unconfirmedMilli), 1.5);
  assert.equal(m3(report.summary.water.unattributedUnconfirmedMilli), 3.0);
  // 撤销回执把 pending 投递状态结清，不再产生 REVOKE_DELIVERY_PENDING
  assert.equal(rt.state.arrangements["B-ARR3"].revokeDelivery, "delivered");
  assert.ok(!Object.values(rt.state.pendingItems).some((p) => p.code === "REVOKE_DELIVERY_PENDING" && p.status === "open"));
});

test("案例 B：转交撤销未来安排并隔离命令，旧农户已执行水量保留", () => {
  const { rt } = loadB();
  assert.equal(rt.state.plots["B-P2"].holderFarmerId, "B-F02");
  const arr5 = rt.state.arrangements["B-ARR5"];
  assert.equal(arr5.status, "revoked");
  assert.equal(arr5.farmerId, "B-F01");
  const q = rt.state.quarantine.find((x) => x.arrangementId === "B-ARR5");
  assert.equal(q.oldFarmerId, "B-F01");
  assert.equal(q.newFarmerId, "B-F02");
  // B-ARR2 在转交前已完成，5 m³ 记在马秀莲名下
  assert.equal(m3(rt.state.arrangements["B-ARR2"].derived.usedMilli), 5.0);
  assert.equal(m3(rt.state.entitlements["B-ENT2"].ledger.usedMilli), 5.0);
  assert.ok(rt.state.entitlements["B-ENT2"].closedAtTransfer);
  assert.equal(rt.state.entitlements["B-ENT4"].farmerId, "B-F02");
});

test("案例 B：事件数组乱序重放得到相同结算指纹", () => {
  const pack = JSON.parse(fs.readFileSync(PACK_PATH, "utf8"));
  const canonical = Runtime.fromPack(JSON.parse(JSON.stringify(pack)));
  const fp1 = buildReport(canonical).summary.water;
  const shuffled = { ...pack, events: [...pack.events].reverse() };
  const rt2 = Runtime.fromPack(shuffled);
  const fp2 = buildReport(rt2).summary.water;
  assert.deepEqual(fp2, fp1);
  assert.deepEqual(
    Object.values(rt2.state.conflicts).map((c) => [c.id, c.peakLoadMilliPerHour, c.sources.length]),
    Object.values(canonical.state.conflicts).map((c) => [c.id, c.peakLoadMilliPerHour, c.sources.length]),
  );
});
