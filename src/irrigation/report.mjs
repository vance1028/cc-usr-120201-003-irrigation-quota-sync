import { parseTime, fmtM3, fmtRate, fmtTime, qnonneg } from "./units.mjs";
import {
  evaluateValveState,
  latestObservationForPlot,
  activeEstopForValve,
  stationRestriction,
  effectiveCapacityMilli,
} from "./reconcile.mjs";

/**
 * 最终查询视图：
 *   1) 每个地块为何可灌 / 被暂停（逐条理由，引用事实与额度）；
 *   2) 额度如何占用与释放（四态水量）；
 *   3) 阀门当前应处状态与设备最后事实是否一致；
 *   4) 哪些事实仍等待现场确认。
 */

export function evaluatePlot(state, plotId, asOfMs = parseTime(state.clockIso)) {
  const plot = state.plots[plotId];
  if (!plot) return null;
  const checks = [];
  const block = (code, message, refs = {}) => checks.push({ level: "block", code, message, refs });
  const warn = (code, message, refs = {}) => checks.push({ level: "warn", code, message, refs });
  const info = (code, message, refs = {}) => checks.push({ level: "info", code, message, refs });

  const holderId = plot.holderFarmerId;
  const holder = state.farmers[holderId];
  if (!holderId) {
    block("NO_HOLDER", "地块没有当前持有人");
  } else {
    info("HOLDER", `当前农户：${holder?.name ?? holderId}（${holderId}）；转交历史 ${state.transfers.filter((t) => t.plotId === plotId).length} 次`);
  }

  // 额度（按灌季+地块+时间生效）
  const ent = Object.values(state.entitlements ?? {}).find(
    (e) => e.farmerId === holderId && e.plotId === plotId &&
      (!state.season?.id || !e.seasonId || e.seasonId === state.season.id) &&
      (parseTime(e.validFrom) === null || asOfMs >= parseTime(e.validFrom)) &&
      (parseTime(e.validTo) === null || asOfMs <= parseTime(e.validTo)),
  ) ?? null;

  if (holderId && !ent) {
    block("NO_ENTITLEMENT", `当前农户 ${holderId} 在灌季 ${state.season?.id ?? "?"} 对本地块没有生效额度；地块转交后原农户额度不随地块转移，须为新农户授予独立额度`);
  } else if (ent) {
    const L = ent.ledger;
    if (L.availableMilli <= 0) {
      block("QUOTA_EXHAUSTED", `额度 ${ent.id} 已无可用水量：配额 ${fmtM3(L.quotaMilli)}，已用 ${fmtM3(L.usedMilli)}，在预留 ${fmtM3(L.reservedMilli)}`);
    } else {
      info("QUOTA_OK", `额度 ${ent.id}：配额 ${fmtM3(L.quotaMilli)}，已实际使用 ${fmtM3(L.usedMilli)}，在预留 ${fmtM3(L.reservedMilli)}，累计释放 ${fmtM3(L.releasedMilli)}，待确认 ${fmtM3(L.unconfirmedMilli)}，可用 ${fmtM3(L.availableMilli)}`);
    }
    if (ent.closedAtTransfer) {
      warn("ENTITLEMENT_CLOSED", `该额度已于 ${fmtTime(ent.closedAtTransfer)} 随转交关闭，未用余量不转移`);
    }
  }

  // 墒情
  const obs = latestObservationForPlot(state, plotId, asOfMs);
  const threshold = Number(state.config?.moisturePausePct ?? 72);
  const freshHours = Number(state.config?.moistureFreshHours ?? 36);
  if (!obs) {
    warn("NO_MOISTURE", "没有土壤含水观测记录，无法按墒情调整未开始安排");
  } else {
    const ageH = (asOfMs - (parseTime(obs.at) ?? asOfMs)) / 3_600_000;
    if (Number(obs.moisturePct) >= threshold) {
      block("MOISTURE_HIGH", `最新土壤含水 ${obs.moisturePct}%（${fmtTime(obs.at)}，来源 ${obs.source ?? "field"}）≥ 暂停阈值 ${threshold}%：未开始安排应改期/调减，不得新开`);
    } else {
      info("MOISTURE_OK", `最新土壤含水 ${obs.moisturePct}%（${fmtTime(obs.at)}）< 暂停阈值 ${threshold}%，墒情允许灌溉`);
    }
    if (ageH > freshHours) warn("MOISTURE_STALE", `墒情观测已 ${ageH.toFixed(1)} 小时，超过新鲜期 ${freshHours} 小时，建议补测`);
  }

  // 阀门 / 网关 / 泵站
  const valves = Object.values(state.valves ?? {}).filter((v) => v.plotId === plotId);
  const stationIds = new Set();
  const valveViews = [];
  for (const v of valves) {
    const gw = state.gateways[v.gatewayId];
    const sid = v.pumpStationId ?? gw?.pumpStationId ?? null;
    if (sid) stationIds.add(sid);
    const vv = evaluateValveState(state, v.id, asOfMs);
    valveViews.push(vv);
    const estop = activeEstopForValve(state, v, asOfMs);
    if (estop) {
      block("ESTOP_ACTIVE", `阀门 ${v.id} 处于急停边界 ${estop.id}（${estop.source}，${estop.reason}），本地已判定关阀`);
    }
    if (vv.alignment === "open_but_should_closed") {
      block("VALVE_MISMATCH", `阀门 ${v.id} 最后上报开启（${fmtTime(vv.observedAt)}，消息 ${vv.observedMessageId}），但当前应关闭：${vv.expectedReason}`);
    } else if (vv.alignment === "closed_but_should_open") {
      warn("VALVE_MISMATCH", `阀门 ${v.id} 在应灌溉窗口内最后状态为关闭：${vv.expectedReason}`);
    }
    if (gw && gw.online === false) {
      warn("GATEWAY_OFFLINE", `网关 ${gw.id} 离线：断连前下发的日程可本地执行，新安排需待重连下发`);
    }
  }
  if (valves.length === 0) block("NO_VALVE", "地块未配置阀门");

  for (const sid of stationIds) {
    const station = state.stations[sid];
    const restriction = stationRestriction(state, sid);
    const cap = effectiveCapacityMilli(state, sid, asOfMs);
    if (restriction.restricted) {
      block("PUMP_CONFLICT_RESTRICTION", `共享泵站 ${station?.name ?? sid} 存在未缓解超能力冲突 ${restriction.conflicts.join("、")}：保留冲突来源并限制后续安排`);
    } else {
      info("PUMP_OK", `泵站 ${station?.name ?? sid} 当前能力上限 ${fmtRate(cap)}；历史冲突 ${Object.values(state.conflicts ?? {}).filter((c) => c.stationId === sid).length} 起（均已缓解或无）`);
    }
  }

  // 与本地块相关的待确认事实
  const pendingForPlot = Object.values(state.pendingItems ?? {}).filter(
    (p) => p.status === "open" && (p.refs?.plotId === plotId || valveViews.some((v) => v.valveId === p.refs?.valveId)),
  );
  if (pendingForPlot.length) {
    warn("PENDING_FACTS", `${pendingForPlot.length} 项事实等待现场确认：${pendingForPlot.map((p) => p.code).join("、")}`);
  }

  const blockers = checks.filter((c) => c.level === "block");
  return {
    plotId,
    plotName: plot.name,
    areaMu: plot.areaMu ?? null,
    crop: plot.crop ?? null,
    holderId,
    holderName: holder?.name ?? null,
    irrigable: blockers.length === 0,
    verdict: blockers.length === 0 ? "可灌" : "暂停",
    checks,
    blockers,
    warnings: checks.filter((c) => c.level === "warn"),
    entitlement: ent ? {
      id: ent.id,
      quotaM3: ent.quotaM3,
      ledger: ent.ledger,
    } : null,
    moisture: obs ? { at: obs.at, moisturePct: obs.moisturePct, source: obs.source } : null,
    valves: valveViews,
    stationIds: [...stationIds],
    pendingCount: pendingForPlot.length,
    pending: pendingForPlot.map((p) => ({ id: p.id, code: p.code, question: p.question, severity: p.severity })),
  };
}

export function buildReport(rt) {
  const state = rt.state;
  const asOfMs = parseTime(state.clockIso) ?? Date.now();
  const plots = Object.keys(state.plots ?? {}).map((id) => evaluatePlot(state, id, asOfMs));
  const entitlements = Object.values(state.entitlements ?? {}).map((e) => ({
    ...e,
    ledger: e.ledger ?? null,
    farmerName: state.farmers[e.farmerId]?.name ?? e.farmerId,
    plotName: state.plots[e.plotId]?.name ?? e.plotId,
  }));
  const arrangements = Object.values(state.arrangements ?? {}).map((a) => ({
    ...a,
    farmerName: state.farmers[a.farmerId]?.name ?? a.farmerId,
    plotName: state.plots[a.plotId]?.name ?? a.plotId,
    valveId: a.valveId,
    derived: a.derived ?? null,
  }));
  const valves = Object.values(state.valves ?? {}).map((v) => evaluateValveState(state, v.id, asOfMs));
  const gateways = Object.values(state.gateways ?? {}).map((g) => ({
    ...g,
    stationName: state.stations[g.pumpStationId]?.name ?? null,
    valves: Object.values(state.valves).filter((v) => v.gatewayId === g.id).map((v) => v.id),
  }));
  const stations = Object.values(state.stations ?? {}).map((s) => ({
    ...s,
    effectiveCapacityMilliPerHour: effectiveCapacityMilli(state, s.id, asOfMs),
    restriction: stationRestriction(state, s.id),
    conflicts: Object.values(state.conflicts ?? {}).filter((c) => c.stationId === s.id),
  }));
  const conflicts = Object.values(state.conflicts ?? {});
  const estops = Object.values(state.estops ?? {});
  const pending = Object.values(state.pendingItems ?? {});
  const issues = state.derivedIssues ?? [];

  const totals = entitlements.reduce(
    (acc, e) => {
      const L = e.ledger;
      if (!L) return acc;
      acc.quota += L.quotaMilli;
      acc.used += L.usedMilli;
      acc.reserved += L.reservedMilli;
      acc.released += L.releasedMilli;
      acc.unconfirmed += L.unconfirmedMilli;
      return acc;
    },
    { quota: 0, used: 0, reserved: 0, released: 0, unconfirmed: 0 },
  );

  return {
    scenarioId: state.scenarioId,
    title: state.title,
    description: state.description,
    asOfIso: state.clockIso,
    coop: state.coop,
    season: state.season,
    summary: {
      plotsTotal: plots.length,
      plotsIrrigable: plots.filter((p) => p.irrigable).length,
      plotsSuspended: plots.filter((p) => !p.irrigable).length,
      gatewaysOnline: gateways.filter((g) => g.online).length,
      gatewaysOffline: gateways.filter((g) => !g.online).length,
      conflictsOpen: conflicts.filter((c) => c.status === "open").length,
      conflictsMitigated: conflicts.filter((c) => c.status === "mitigated").length,
      pendingOpen: pending.filter((p) => p.status === "open").length,
      issues: issues.length,
      water: {
        quotaMilli: totals.quota,
        usedMilli: totals.used,
        reservedMilli: totals.reserved,
        releasedMilli: totals.released,
        unconfirmedMilli: totals.unconfirmed,
        unattributedUnconfirmedMilli: state.unattributedUnconfirmedMilli ?? 0,
      },
    },
    plots,
    entitlements,
    arrangements,
    valves,
    gateways,
    stations,
    conflicts,
    estops,
    transfers: state.transfers,
    observations: state.observations,
    pending,
    issues,
    quarantine: state.quarantine,
    auditTail: (state.audit ?? []).slice(-12),
  };
}

function line(char = "─", n = 72) {
  return char.repeat(n);
}

function fmtCheck(c) {
  const icon = c.level === "block" ? "✗ 阻断" : c.level === "warn" ? "! 提示" : "· 事实";
  return `    [${icon}] ${c.message}`;
}

export function formatReport(rt) {
  const r = buildReport(rt);
  const out = [];
  const w = r.summary.water;
  out.push("=".repeat(78));
  out.push(`联合灌区用水办理与对账报告  ${r.title ?? r.scenarioId}`);
  out.push(`场景：${r.scenarioId}    截至：${fmtTime(r.asOfIso)}`);
  if (r.coop) out.push(`合作社：${r.coop.name}（${r.coop.id}）    灌季：${r.season?.name ?? r.season?.id ?? "-"}`);
  out.push("=".repeat(78));
  out.push(
    `总览：地块 ${r.summary.plotsIrrigable}/${r.summary.plotsTotal} 可灌、${r.summary.plotsSuspended} 暂停；` +
    `网关在线 ${r.summary.gatewaysOnline}/离线 ${r.summary.gatewaysOffline}；` +
    `泵站冲突未解除 ${r.summary.conflictsOpen}（已缓解 ${r.summary.conflictsMitigated}）；` +
    `待现场确认 ${r.summary.pendingOpen} 项。`,
  );
  out.push(
    `水量四态（全部额度合计）：配额 ${fmtM3(w.quotaMilli)} ｜ 已实际使用 ${fmtM3(w.usedMilli)} ｜ ` +
    `已预留 ${fmtM3(w.reservedMilli)} ｜ 已释放 ${fmtM3(w.releasedMilli)} ｜ 无法确认 ${fmtM3(w.unconfirmedMilli + w.unattributedUnconfirmedMilli)}`,
  );

  out.push("");
  out.push("一、地块可灌性结论（为何可灌 / 被暂停）");
  out.push(line());
  for (const p of r.plots) {
    out.push("");
    out.push(`■ ${p.plotId} ${p.plotName}${p.crop ? `（${p.crop}${p.areaMu ? `，${p.areaMu} 亩` : ""}）` : ""} —— 【${p.verdict}】`);
    out.push(`  当前持有人：${p.holderName ?? p.holderId ?? "无"}（${p.holderId ?? "-"}）`);
    for (const c of p.checks) out.push(fmtCheck(c));
    if (p.pending.length) {
      out.push(`    待确认：${p.pending.map((x) => `${x.id} ${x.code}`).join("；")}`);
    }
  }

  out.push("");
  out.push("二、额度占用与释放（按灌季+地块+农户）");
  out.push(line());
  for (const e of r.entitlements) {
    const L = e.ledger;
    out.push(
      `· ${e.id}  ${e.farmerName} → ${e.plotName}  配额 ${Number(e.quotaM3).toFixed(2)} m³` +
      (e.closedAtTransfer ? `  [已于 ${fmtTime(e.closedAtTransfer)} 转交关闭，余量不转移]` : ""),
    );
    if (L) {
      out.push(
        `    已用 ${fmtM3(L.usedMilli)} ｜ 在预留 ${fmtM3(L.reservedMilli)} ｜ 累计释放 ${fmtM3(L.releasedMilli)} ｜ ` +
        `待确认 ${fmtM3(L.unconfirmedMilli)} ｜ 可用 ${fmtM3(L.availableMilli)}` +
        (L.overbookedMilli > 0 ? ` ｜ ⚠ 超占 ${fmtM3(L.overbookedMilli)}` : ""),
      );
      out.push(`    关联安排：${L.arrangementIds.join("、") || "（无）"}`);
    }
    out.push(`    有效期：${fmtTime(e.validFrom)} ~ ${fmtTime(e.validTo)}`);
  }

  out.push("");
  out.push("三、安排办理状态与水量结算");
  out.push(line());
  for (const a of r.arrangements) {
    const d = a.derived ?? {};
    out.push(
      `· ${a.id}  ${a.farmerName} / ${a.plotName} / 阀门 ${a.valveId} / 网关 ${a.gatewayId}  后台状态=${a.status}  对账阶段=${d.phase ?? "-"}`,
    );
    out.push(
      `    计划 ${Number(a.plannedM3).toFixed(2)} m³（最低完成 ${Number(a.minCompletionM3).toFixed(2)} m³）` +
      ` 窗口 ${fmtTime(a.windowStart)} ~ ${fmtTime(a.windowEnd)}`,
    );
    if (d.startedAtIso) out.push(`    开始事实：${fmtTime(d.startedAtIso)}；结束事实：${d.endedAtIso ? fmtTime(d.endedAtIso) : "未见关闭"}`);
    out.push(
      `    结算：已实际使用 ${fmtM3(d.usedMilli ?? 0)} ｜ 仍预留 ${fmtM3(d.reservedMilli ?? 0)} ｜ ` +
      `已释放 ${fmtM3(d.releasedMilli ?? 0)}` +
      (d.started && d.protectedRemainingMilli ? ` ｜ 已开始保护余量 ${fmtM3(d.protectedRemainingMilli)}` : "") +
      (d.executedAfterTerminal ? " ｜ ⚠ 后台已终止但设备实际执行（事实据实入账）" : "") +
      (d.skippedByEstop ? " ｜ 本地急停边界阻止了执行" : ""),
    );
    if (a.revokeDelivery) out.push(`    撤销/转交指令投递：${a.revokeDelivery}${a.revokeDelivery === "pending" ? "（重连后需核对）" : ""}`);
    if (d.receipts?.length) {
      out.push(`    回执/日程证据：${d.receipts.map((x) => `${x.type}${x.result ? `:${x.result}` : ""}@${fmtTime(x.atIso)}`).join("；")}`);
    }
  }

  out.push("");
  out.push("四、阀门当前应有状态 vs 设备最后事实");
  out.push(line());
  for (const v of r.valves) {
    const map = {
      aligned: "一致 ✓",
      open_but_should_closed: "不一致：上报开启但应关闭 ✗",
      closed_but_should_open: "不一致：应开启但上报关闭 !",
      unknown_observation: "无有效阀位事实 ?",
    };
    out.push(
      `· ${v.valveId}（地块 ${v.plotId}，网关 ${v.gatewayId}）：应处【${v.expectedState === "open" ? "开启" : "关闭"}】` +
      `（${v.expectedReason}）；设备最后上报【${v.observedState === "unknown" ? "未知" : v.observedState === "open" ? "开启" : "关闭"}】` +
      `${v.observedAt ? ` @${fmtTime(v.observedAt)}（${v.observedMessageId}）` : ""} → ${map[v.alignment] ?? v.alignment}`,
    );
  }

  out.push("");
  out.push("五、共享泵站与能力冲突（来源保留，流量不回改）");
  out.push(line());
  for (const s of r.stations) {
    out.push(`· ${s.id} ${s.name}：配置能力 ${fmtRate(qn(s.capacityM3PerHour))}，当前生效 ${fmtRate(s.effectiveCapacityMilliPerHour)}；网关 ${(s.gatewayIds ?? []).join("、")}`);
    if (s.restriction.restricted) out.push(`    ⚠ 后续安排受限：${s.restriction.conflicts.join("、")}`);
  }
  if (r.conflicts.length === 0) out.push("  无超能力冲突。");
  for (const c of r.conflicts) {
    out.push(
      `· ${c.id} [${c.status === "open" ? "未缓解-限制后续" : "已缓解"}] 泵站 ${c.stationId} ` +
      `${fmtTime(c.startAt)} ~ ${fmtTime(c.endAt)}：峰值 ${fmtRate(c.peakLoadMilliPerHour)} > 能力 ${fmtRate(c.capacityMilliPerHour)}` +
      `（超出 ${fmtRate(c.excessMilliPerHour)}）`,
    );
    for (const src of c.sources) {
      out.push(
        `    来源：安排 ${src.arrangementId ?? "?"}（农户 ${src.farmerId ?? "?"}，地块 ${src.plotId ?? "?"}）` +
        ` 网关 ${src.gatewayId} 阀门 ${src.valveId} 速率 ${fmtRate(src.rateMilliPerHour)}` +
        ` 会话 ${src.openAt} ~ ${src.closeAt ?? "未关闭"} 消息 ${src.openFactMessageId}`,
      );
    }
    if (c.mitigation) out.push(`    缓解：${fmtTime(c.mitigation.at)} ${c.mitigation.by}：${c.mitigation.note}`);
  }

  out.push("");
  out.push("六、急停边界与地块转交");
  out.push(line());
  if (r.estops.length === 0) out.push("  无急停记录。");
  for (const e of r.estops) {
    out.push(`· ${e.id} [${e.status === "active" ? "生效中" : "已复位"}] 来源 ${e.source} 边界 ${e.scope.kind}:${e.scope.targetId}：${e.reason}（${fmtTime(e.effectiveAt)}）${e.liftedAt ? `；复位 @${fmtTime(e.liftedAt)}（${e.liftNote ?? ""}）` : ""}`);
  }
  for (const t of r.transfers) {
    out.push(`· ${t.id}：地块 ${t.plotId} ${t.fromFarmerName} → ${t.toFarmerName} @${fmtTime(t.at)}；新额度 ${t.entitlementId ?? "无（待授予）"}；原因 ${t.reason}`);
  }
  for (const q of r.quarantine) {
    out.push(`  隔离命令 ${q.id}：${q.arrangementId}（命令 ${q.commandId}）原属 ${q.oldFarmerId}，不得落入 ${q.newFarmerId}；投递状态 ${q.delivery}`);
  }

  out.push("");
  out.push("七、仍等待现场确认的事实");
  out.push(line());
  const openPending = r.pending.filter((p) => p.status === "open");
  if (openPending.length === 0) out.push("  无。");
  for (const p of openPending) {
    out.push(`· [${p.severity}] ${p.id} ${p.code} @${fmtTime(p.atIso)}`);
    out.push(`    ${p.question}`);
    if (p.volumeMilli) out.push(`    涉及未确认水量：${fmtM3(p.volumeMilli)}（未计入已用额度）`);
  }
  const resolved = r.pending.filter((p) => p.status === "resolved");
  for (const p of resolved) {
    out.push(`· [已确认] ${p.id}：${p.resolution?.note ?? ""}（${p.resolution?.by ?? "?"} @${fmtTime(p.resolution?.at)}）`);
  }

  out.push("");
  out.push("八、诊断问题（留痕，不回改事实）");
  out.push(line());
  if (r.issues.length === 0) out.push("  无。");
  for (const i of r.issues.slice(0, 30)) {
    out.push(`· [${i.severity}] ${i.code} @${fmtTime(i.atIso)}：${i.title}`);
    if (i.detail) out.push(`    ${i.detail}`);
  }

  out.push("=".repeat(78));
  return out.join("\n");
}

function qn(v) {
  return qnonneg(Math.round(Number(v) * 1000));
}
