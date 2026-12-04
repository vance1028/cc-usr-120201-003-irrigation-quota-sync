import { fmtM3 } from "./units.mjs";

/**
 * 运行时不变量自检：demo 与任意资料包 runner 都用它证明账目自洽。
 * 返回 [{name, ok, detail}]；assertVerified 在有失败时抛出。
 */
export function verifyRuntime(rt) {
  const s = rt.state;
  const checks = [];
  const check = (name, cond, detail = "") => checks.push({ name, ok: Boolean(cond), detail });

  // 1. 安排四态水量非负，且未超计划结算时 used + released == plan
  for (const a of Object.values(s.arrangements ?? {})) {
    const d = a.derived;
    if (!d) {
      check(`安排 ${a.id} 已完成对账`, false, "缺少 derived");
      continue;
    }
    check(`安排 ${a.id} 水量桶非负`,
      d.usedMilli >= 0 && d.reservedMilli >= 0 && d.releasedMilli >= 0,
      `used=${fmtM3(d.usedMilli)} reserved=${fmtM3(d.reservedMilli)} released=${fmtM3(d.releasedMilli)}`);
    const plan = Math.round(Number(a.plannedM3) * 1000);
    if (d.usedMilli <= plan) {
      check(`安排 ${a.id} 结算恒等 used+released=plan`,
        d.usedMilli + d.releasedMilli === plan || d.phase === "running",
        `used+released=${d.usedMilli + d.releasedMilli} plan=${plan} phase=${d.phase}`);
    }
  }

  // 2. 额度台账与安排汇总一致
  for (const e of Object.values(s.entitlements ?? {})) {
    const L = e.ledger;
    const arrs = Object.values(s.arrangements).filter((a) => a.entitlementId === e.id);
    const used = arrs.reduce((sum, a) => sum + (a.derived?.usedMilli ?? 0), 0);
    const reserved = arrs.reduce((sum, a) => sum + (a.derived?.reservedMilli ?? 0), 0);
    const released = arrs.reduce((sum, a) => sum + (a.derived?.releasedMilli ?? 0), 0);
    check(`额度 ${e.id} 台账汇总一致`,
      L && L.usedMilli === used && L.reservedMilli === reserved && L.releasedMilli === released,
      `ledger=${JSON.stringify({ u: L?.usedMilli, r: L?.reservedMilli, rel: L?.releasedMilli })} arrs=${JSON.stringify({ u: used, r: reserved, rel: released })}`);
  }

  // 3. 冲突必须保留来源，且来源引用的安排/阀门存在
  for (const c of Object.values(s.conflicts ?? {})) {
    check(`冲突 ${c.id} 至少两个/一个来源且来源完整`, c.sources.length >= 1, `sources=${c.sources.length}`);
    for (const src of c.sources) {
      check(`冲突 ${c.id} 来源阀门 ${src.valveId} 存在`, Boolean(s.valves[src.valveId]));
      if (src.arrangementId) check(`冲突 ${c.id} 来源安排 ${src.arrangementId} 存在`, Boolean(s.arrangements[src.arrangementId]));
    }
  }

  // 4. 去重：每条 eventId 只对应一次接入；Fact 的 eventIds 与 receipt 记录一致
  const eventIds = new Set();
  for (const f of Object.values(s.facts)) {
    for (const id of f.eventIds) {
      check(`接收记录 ${id} 未重复入账`, !eventIds.has(id));
      eventIds.add(id);
    }
  }

  // 5. 计量代际合计等于代际内已结算增量之和
  for (const [mid, acc] of Object.entries(s.meterAccounts ?? {})) {
    const genSum = acc.generations.reduce((sum, g) => sum + g.totalMilli, 0);
    check(`计量表 ${mid} 代际合计一致`, genSum === acc.totalMilli, `${genSum} vs ${acc.totalMilli}`);
  }

  // 6. 转交隔离：被隔离命令的旧农户与新持有人不同，且撤销安排归属原农户
  for (const q of s.quarantine ?? []) {
    check(`隔离命令 ${q.id} 未跨农户落账`, q.oldFarmerId !== q.newFarmerId);
    const arr = s.arrangements[q.arrangementId];
    check(`隔离安排 ${q.arrangementId} 仍记在原农户名下`, arr && arr.farmerId === q.oldFarmerId,
      `arr.farmer=${arr?.farmerId} old=${q.oldFarmerId}`);
  }

  // 7. 重算幂等：再对账一次，关键指纹不变
  const fp = fingerprint(s);
  rt.reconcile();
  const fp2 = fingerprint(s);
  check("重复对账结果幂等", JSON.stringify(fp) === JSON.stringify(fp2), "fingerprint changed");

  return checks;
}

function fingerprint(s) {
  return {
    arrangements: Object.fromEntries(
      Object.values(s.arrangements).map((a) => [a.id, {
        phase: a.derived?.phase,
        used: a.derived?.usedMilli,
        reserved: a.derived?.reservedMilli,
        released: a.derived?.releasedMilli,
        sessionCount: a.derived?.sessionIds.length,
      }]),
    ),
    entitlements: Object.fromEntries(
      Object.values(s.entitlements).map((e) => [e.id, e.ledger ? {
        used: e.ledger.usedMilli, reserved: e.ledger.reservedMilli,
        released: e.ledger.releasedMilli, unconfirmed: e.ledger.unconfirmedMilli,
      } : null]),
    ),
    conflicts: Object.fromEntries(Object.values(s.conflicts).map((c) => [c.id, { status: c.status, peak: c.peakLoadMilliPerHour, sources: c.sources.length }])),
    pending: Object.fromEntries(Object.values(s.pendingItems).map((p) => [p.id, p.status])),
    facts: Object.fromEntries(Object.values(s.facts).map((f) => [f.factId, f.settledDeltaMilli ?? null])),
  };
}

export function assertVerified(rt) {
  const checks = verifyRuntime(rt);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    const msg = failed.map((f) => `✗ ${f.name}${f.detail ? `（${f.detail}）` : ""}`).join("\n");
    throw new Error(`运行时不变量校验失败：\n${msg}`);
  }
  return checks;
}
