import {
  parseTime,
  q,
  qnonneg,
  qmax,
  compactIso,
  DomainError,
} from "./units.mjs";

/**
 * 对账核心：从去重后的设备事实出发，确定性地重建：
 *   - 计量代际（meter generation）与增量结算；
 *   - 阀门开合会话；
 *   - 流量 -> 会话 -> 安排/额度 的匹配；
 *   - 安排的四种水量状态（预留/已用/无法确认/已释放）；
 *   - 泵站共享能力冲突（保留全部冲突来源，绝不改写历史流量）；
 *   - 待现场确认清单与诊断问题。
 *
 * 每次调用都从事实与计划重算派生数据；人工处置（冲突缓解、确认结论、
 * 急停记录、转交、撤销）保存在 state 的动作记录中，重算时合并保留。
 */

export function reconcile(state) {
  const asOfMs = parseTime(state.clockIso) ?? Date.now();
  state.reconciledAt = new Date().toISOString();

  const facts = Object.values(state.facts ?? {}).sort(compareFacts);

  applyConnectionFacts(state, facts);
  materializeEstops(state, facts);
  const meterAccounts = buildMeterAccounts(state, facts);
  state.meterAccounts = meterAccounts;
  const sessions = buildValveSessions(state, facts, asOfMs);
  state.sessions = sessions;

  const match = matchFlows(state, facts, meterAccounts, sessions, asOfMs);
  state.unconfirmedAttributions = match.attributions;
  state.flowMatches = match.matches;

  // 流量匹配到安排后，回补会话的安排归属（例如开启消息本身未带 arrangementId，
  // 但计量事实经窗口/表计链可核对到唯一安排）。
  for (const m of match.matches) {
    if (m.sessionId && m.arrangementId) {
      const sess = sessions[m.sessionId];
      if (sess && !sess.arrangementId) sess.arrangementId = m.arrangementId;
    }
  }

  settleArrangements(state, sessions, match.matches, asOfMs);
  syncRevokeAcks(state, facts);
  settleEntitlements(state);
  rebuildConflicts(state, sessions, asOfMs);
  const pendingItems = buildPending(state, facts, match, sessions, asOfMs);
  state.pendingItems = pendingItems;
  state.derivedIssues = buildIssues(state, facts, match, sessions, asOfMs);

  return {
    facts: facts.length,
    sessions: Object.keys(sessions).length,
    conflicts: Object.keys(state.conflicts).length,
    pending: Object.values(pendingItems).filter((p) => p.status === "open").length,
  };
}

function compareFacts(a, b) {
  const ta = a.observedMs ?? Number.MAX_SAFE_INTEGER;
  const tb = b.observedMs ?? Number.MAX_SAFE_INTEGER;
  if (ta !== tb) return ta - tb;
  const sa = a.sequence ?? Number.MAX_SAFE_INTEGER;
  const sb = b.sequence ?? Number.MAX_SAFE_INTEGER;
  if (sa !== sb) return sa - sb;
  return a.factId.localeCompare(b.factId);
}

/* ---------------- 索引与解析辅助 ---------------- */

export function valveById(state, valveId) {
  return state.valves?.[valveId] ?? null;
}

export function gatewayOfValve(state, valve) {
  if (!valve) return null;
  return state.gateways?.[valve.gatewayId] ?? null;
}

export function stationOfValve(state, valve) {
  const gw = gatewayOfValve(state, valve);
  const stationId = valve.pumpStationId ?? gw?.pumpStationId;
  return state.stations?.[stationId] ?? null;
}

export function resolveDeviceGateway(state, deviceId) {
  if (!deviceId) return null;
  if (state.gateways?.[deviceId]) return state.gateways[deviceId];
  for (const gw of Object.values(state.gateways ?? {})) {
    if (gw.deviceId === deviceId) return gw;
    if (Array.isArray(gw.policyTargets) && gw.policyTargets.includes(deviceId)) return gw;
    if (gw.aliases?.includes(deviceId)) return gw;
  }
  return null;
}

/** 把策略/事件里的目标（泵站 id、网关 id、deviceId、group）解析成作用域。 */
export function resolveScopeTarget(state, target) {
  if (!target) return { kind: "unknown", targetId: target };
  if (target.startsWith("station:")) return { kind: "station", targetId: target.slice(8) };
  if (target.startsWith("gateway:")) return { kind: "gateway", targetId: target.slice(8) };
  if (target.startsWith("valve:")) return { kind: "valve", targetId: target.slice(6) };
  if (state.stations?.[target]) return { kind: "station", targetId: target };
  if (state.gateways?.[target]) return { kind: "gateway", targetId: target };
  const gw = resolveDeviceGateway(state, target);
  if (gw) return { kind: "gateway", targetId: gw.id };
  const group = (state.groups ?? []).find((g) => g.id === target);
  if (group) return { kind: "group", targetId: target };
  return { kind: "unknown", targetId: target };
}

export function holderAt(state, plotId, atMs) {
  const plot = state.plots?.[plotId];
  if (!plot) return null;
  const transfers = [...(state.transfers ?? [])].sort(
    (a, b) => (parseTime(a.at) ?? 0) - (parseTime(b.at) ?? 0),
  );
  let holder = plot.farmerId ?? plot.holderFarmerId ?? null;
  for (const t of transfers) {
    const tMs = parseTime(t.at);
    if (tMs !== null && tMs <= atMs && t.plotId === plotId) holder = t.toFarmerId;
  }
  return holder;
}

export function entitlementFor(state, farmerId, plotId, atMs) {
  const seasonId = state.season?.id;
  return Object.values(state.entitlements ?? {}).find((e) => {
    if (e.farmerId !== farmerId || e.plotId !== plotId) return false;
    if (seasonId && e.seasonId && e.seasonId !== seasonId) return false;
    const from = parseTime(e.validFrom);
    const to = parseTime(e.validTo);
    if (from !== null && atMs < from) return false;
    if (to !== null && atMs > to) return false;
    return true;
  }) ?? null;
}

/** 某时刻泵站生效的能力上限（milli m3/h）：取已发布的最新 pump_capacity 策略，回退配置值。 */
export function effectiveCapacityMilli(state, stationId, atMs) {
  const station = state.stations?.[stationId];
  let cap = station ? q(station.capacityM3PerHour) : null;
  const policies = (state.policies ?? [])
    .filter((p) => p.kind === "pump_capacity")
    .map((p) => ({ p, ms: parseTime(p.issuedAt) ?? 0 }))
    .filter(({ ms }) => ms <= atMs)
    .sort((a, b) => a.ms - b.ms);
  for (const { p } of policies) {
    const scope = resolveScopeTarget(state, p.target);
    const matches =
      scope.kind === "station" && scope.targetId === stationId ||
      scope.kind === "group" && (state.groups ?? []).some(
        (g) => g.id === scope.targetId && (g.stationIds ?? []).includes(stationId),
      );
    if (matches) {
      const limit = q(p.payload?.limit ?? p.payload?.capacity ?? p.payload?.capacityM3PerHour);
      if (limit !== null) cap = limit;
    }
  }
  return cap ?? 0;
}

/* ---------------- 连接事实 ---------------- */

function applyConnectionFacts(state, facts) {
  for (const f of facts) {
    if (f.kind !== "connection") continue;
    const gw = resolveDeviceGateway(state, f.deviceId);
    if (!gw) continue;
    if (f.type === "gateway_disconnected" || f.state === "disconnected") {
      gw.online = false;
      gw.disconnectedAt = f.observedIso;
    } else {
      gw.online = true;
      gw.lastSeenAt = f.observedIso;
      gw.reconnectedAt = f.observedIso;
    }
  }
}

/* ---------------- 急停边界 ---------------- */

function materializeEstops(state, facts) {
  if (!state.estops) state.estops = {};
  // 策略中的 emergency_stop -> 确定性记录（后台发布，未必送达离线网关）
  for (const p of state.policies ?? []) {
    if (p.kind !== "emergency_stop") continue;
    const id = `EST-POL-${p.policyId}`;
    if (state.estops[id]) continue;
    const scope = resolveScopeTarget(state, p.target);
    state.estops[id] = {
      id,
      source: "backend-policy",
      policyId: p.policyId,
      scope,
      issuedAt: p.issuedAt,
      effectiveAt: p.issuedAt,
      reason: p.payload?.reason ?? "emergency_stop",
      status: "active",
      deliveredAt: null,
      liftedAt: null,
      liftNote: null,
    };
  }
  // 设备/现场急停事实 -> 记录或更新
  for (const f of facts) {
    if (f.kind !== "estop") continue;
    const atMs = f.observedMs ?? 0;
    if (f.type === "estop_lifted" || f.type === "estop_reset" || f.result === "lifted") {
      const id = f.estopId || `EST-FACT-${f.factId}`;
      const est = state.estops[id];
      if (est) {
        est.status = "lifted";
        est.liftedAt = f.observedIso;
        est.liftNote = f.reason ?? "现场复位";
      }
      continue;
    }
    const id = f.estopId || `EST-FACT-${f.factId}`;
    if (!state.estops[id]) {
      const gw = resolveDeviceGateway(state, f.deviceId);
      const scope = f.payload?.scope
        ? parseScopeString(f.payload.scope)
        : gw
          ? { kind: "gateway", targetId: gw.id }
          : { kind: "unknown", targetId: f.deviceId };
      state.estops[id] = {
        id,
        source: f.source === "local-button" ? "local-button" : "device-fact",
        factId: f.factId,
        scope,
        issuedAt: f.observedIso,
        effectiveAt: f.observedIso,
        reason: f.reason ?? "现场紧急停泵",
        status: "active",
        deliveredAt: null,
        liftedAt: null,
        liftNote: null,
      };
    }
  }
}

function parseScopeString(s) {
  if (typeof s !== "string") return { kind: "unknown", targetId: String(s) };
  const [kind, ...rest] = s.split(":");
  return { kind: ["station", "gateway", "valve", "group"].includes(kind) ? kind : "unknown", targetId: rest.join(":") || s };
}

export function estopCoversValve(state, estop, valve, atMs) {
  if (!estop || estop.status === "lifted") return false;
  const eff = parseTime(estop.effectiveAt) ?? 0;
  if (atMs !== null && atMs !== undefined && eff > atMs) return false;
  const s = estop.scope ?? { kind: "unknown" };
  const station = stationOfValve(state, valve);
  if (s.kind === "valve") return s.targetId === valve.id;
  if (s.kind === "gateway") return s.targetId === valve.gatewayId;
  if (s.kind === "station") return station && s.targetId === station.id;
  if (s.kind === "group") {
    return (state.groups ?? []).some((g) => g.id === s.targetId && (g.stationIds ?? []).includes(station?.id));
  }
  return false;
}

export function activeEstopForValve(state, valve, atMs) {
  return Object.values(state.estops ?? {}).find((e) => estopCoversValve(state, e, valve, atMs)) ?? null;
}

/* ---------------- 计量代际 ---------------- */

function metersForDevice(state, deviceId) {
  const gw = resolveDeviceGateway(state, deviceId);
  if (!gw) return [];
  const meterIds = new Set();
  for (const v of Object.values(state.valves ?? {})) {
    if (v.gatewayId === gw.id && v.meterId) meterIds.add(v.meterId);
  }
  return [...meterIds].map((id) => state.meters?.[id] ?? { id }).filter(Boolean);
}

function ensureMeter(state, meterId) {
  if (!state.meters) state.meters = {};
  if (!state.meters[meterId]) {
    const valve = Object.values(state.valves ?? {}).find((v) => v.meterId === meterId);
    state.meters[meterId] = {
      id: meterId,
      gatewayId: valve?.gatewayId ?? null,
      valveId: valve?.id ?? null,
      known: Boolean(valve),
      baselineReadingMilli: valve?.baselineReadingM3 ? q(valve.baselineReadingM3) : 0,
    };
  }
  return state.meters[meterId];
}

function buildMeterAccounts(state, facts) {
  const accounts = {};
  // 先登记配置中已知的表
  for (const valve of Object.values(state.valves ?? {})) {
    if (valve.meterId) ensureMeter(state, valve.meterId);
  }

  const replacementFacts = facts.filter((f) => f.kind === "meter_replaced");
  const flowFacts = facts.filter((f) => f.kind === "flow");

  // 表 -> 更换事件（按观察时间）
  const replacementsByMeter = new Map();
  for (const rf of replacementFacts) {
    let meterId = rf.meterId;
    if (!meterId) {
      const candidates = metersForDevice(state, rf.deviceId);
      if (candidates.length === 1) meterId = candidates[0].id;
      else if (candidates.length > 1) {
        rf.inferred.meterAmbiguous = true;
      }
    }
    if (!meterId) {
      // 无法归属的更换事实仍保留为待确认
      rf.inferred.meterUnresolved = true;
      continue;
    }
    ensureMeter(state, meterId);
    if (!replacementsByMeter.has(meterId)) replacementsByMeter.set(meterId, []);
    replacementsByMeter.get(meterId).push(rf);
  }

  const meterIds = new Set([
    ...Object.keys(state.meters ?? {}),
    ...flowFacts.map((f) => f.meterId).filter(Boolean),
    ...replacementsByMeter.keys(),
  ]);

  for (const meterId of meterIds) {
    const meter = ensureMeter(state, meterId);
    const reps = (replacementsByMeter.get(meterId) ?? []).sort(compareFacts);
    const gens = {};
    // 代际标签：gen-1 起步；每次更换开启新代际
    let currentLabel = "gen-1";
    gens[currentLabel] = {
      label: currentLabel,
      index: 0,
      startedAt: null,
      replacedAt: null,
      replacementFactId: null,
      replacementReason: null,
      facts: [],
      totalMilli: 0,
      anomalies: [],
    };
    // 按更换顺序确定新代际标签（若设备明确给出 newGeneration 则沿用）
    reps.forEach((r, i) => {
      const explicit = r.generationLabel && typeof r.generationLabel === "string" && r.generationLabel !== "gen-1"
        ? r.generationLabel
        : null;
      r.inferred.newGenerationLabel = explicit ?? `gen-${i + 2}`;
    });

    const flows = flowFacts.filter((f) => {
      if (f.meterId === meterId) return true;
      // 流量事实未带 meterId：若该设备只有一块表则归属
      if (!f.meterId) {
        const candidates = metersForDevice(state, f.deviceId);
        return candidates.length === 1 && candidates[0].id === meterId;
      }
      return false;
    });

    for (const f of flows) {
      const tMs = f.observedMs ?? 0;
      // 显式代际标签优先
      let label = f.generationLabel;
      if (!label || !gens[label]) {
        // 时间归属：处于第几次更换之后
        let idx = 0;
        for (const r of reps) {
          if ((r.observedMs ?? 0) <= tMs) idx += 1;
        }
        label = `gen-${idx + 1}`;
      }
      if (!gens[label]) {
        gens[label] = {
          label,
          index: Number(label.match(/\d+/)?.[0] ?? 1) - 1,
          startedAt: null,
          replacedAt: null,
          replacementFactId: null,
          replacementReason: null,
          facts: [],
          totalMilli: 0,
          anomalies: [],
        };
      }
      f.inferred.meterId = meterId;
      f.inferred.generation = label;
      gens[label].facts.push(f.factId);
    }

    // 填充代际边界元数据
    reps.forEach((r, i) => {
      const oldLabel = `gen-${i + 1}`;
      const newLabel = r.inferred.newGenerationLabel;
      if (gens[oldLabel]) {
        gens[oldLabel].replacedAt = r.observedIso;
        gens[oldLabel].replacementFactId = r.factId;
        gens[oldLabel].replacementReason = r.reason;
      }
      if (gens[newLabel]) {
        gens[newLabel].startedAt = r.observedIso;
        gens[newLabel].replacementFactId = r.factId;
      }
    });

    // 每代内按观察时间/序号结算增量
    for (const gen of Object.values(gens)) {
      const genFacts = gen.facts
        .map((id) => state.facts[id])
        .filter(Boolean)
        .sort(compareFacts);
      let prevReading = meter.baselineReadingMilli ?? 0;
      let havePrevReading = meter.baselineReadingMilli ? true : false;
      for (const f of genFacts) {
        let delta = null;
        if (f.hasAmount && f.amountMilli !== null) {
          delta = f.amountMilli;
          // 若同时给了累计读数，做一次交叉核对（不改变以增量为准的结算）
          if (f.readingMilli !== null && havePrevReading) {
            const computed = f.readingMilli - prevReading;
            if (computed >= 0 && Math.abs(computed - delta) > 1) {
              gen.anomalies.push({
                factId: f.factId,
                code: "DELTA_READING_MISMATCH",
                message: `增量 ${delta / 1000} 与累计差 ${computed / 1000} 不一致`,
              });
            }
          }
        } else if (f.readingMilli !== null) {
          if (havePrevReading) {
            delta = f.readingMilli - prevReading;
            if (delta < 0) {
              gen.anomalies.push({
                factId: f.factId,
                code: "COUNTER_REGRESSION",
                message: `累计读数回退：${prevReading / 1000} -> ${f.readingMilli / 1000}`,
              });
              delta = null;
            }
          } else {
            // 新代际/无基线的首个累计读数：视为该代起始增量（换表后计数从新代际开始）
            delta = f.readingMilli;
          }
          prevReading = f.readingMilli;
          havePrevReading = true;
        } else {
          gen.anomalies.push({
            factId: f.factId,
            code: "MISSING_FLOW_AMOUNT",
            message: "流量增量消息未携带可结算水量",
          });
        }
        f.settledDeltaMilli = delta;
        if (delta !== null) gen.totalMilli += delta;
      }
    }

    accounts[meterId] = {
      id: meterId,
      known: meter.known,
      gatewayId: meter.gatewayId,
      valveId: meter.valveId,
      generations: Object.values(gens).sort((a, b) => a.index - b.index),
      totalMilli: Object.values(gens).reduce((s, g) => s + g.totalMilli, 0),
      anomalies: Object.values(gens).flatMap((g) => g.anomalies),
    };
  }

  return accounts;
}

/* ---------------- 阀门会话 ---------------- */

function resolveValveForFact(state, f) {
  if (f.valveId && state.valves?.[f.valveId]) return state.valves[f.valveId];
  if (f.valveId && !state.valves?.[f.valveId]) {
    f.inferred.unknownValve = f.valveId;
    return null;
  }
  const gw = resolveDeviceGateway(state, f.deviceId);
  if (!gw) return null;
  const valves = Object.values(state.valves ?? {}).filter((v) => v.gatewayId === gw.id);
  if (valves.length === 1) {
    f.inferred.valveId = valves[0].id;
    return valves[0];
  }
  // 多阀门：用观察时间落在哪个安排窗口内推断
  const t = f.observedMs ?? 0;
  const candidates = valves.filter((v) =>
    Object.values(state.arrangements ?? {}).some((a) => a.valveId === v.id && windowCovers(a, t)),
  );
  if (candidates.length === 1) {
    f.inferred.valveId = candidates[0].id;
    f.inferred.valveInferredByWindow = true;
    return candidates[0];
  }
  f.inferred.valveAmbiguous = true;
  return null;
}

function windowCovers(arr, ms) {
  const s = parseTime(arr.windowStart);
  const e = parseTime(arr.windowEnd);
  return (s === null || ms >= s) && (e === null || ms <= e);
}

function buildValveSessions(state, facts, asOfMs) {
  const sessions = {};
  const valveFacts = facts.filter((f) => f.kind === "valve");
  const byValve = new Map();
  for (const f of valveFacts) {
    const valve = resolveValveForFact(state, f);
    if (!valve) continue;
    f.resolvedValveId = valve.id;
    if (!byValve.has(valve.id)) byValve.set(valve.id, []);
    byValve.get(valve.id).push(f);
  }

  for (const [valveId, vfs] of byValve) {
    const valve = state.valves[valveId];
    const sorted = [...vfs].sort(compareFacts);
    let openSession = null;
    for (const f of sorted) {
      if (f.state === "open") {
        if (openSession) {
          // 重复/重报的开启：并入同一会话的凭据
          openSession.openReportFactIds.push(f.factId);
          if (f.arrangementId) openSession.arrangementId = f.arrangementId;
          if (f.commandId) openSession.commandId = f.commandId;
          continue;
        }
        openSession = {
          id: `S-${valveId}-${shortId(f.factId)}`,
          valveId,
          gatewayId: valve.gatewayId,
          stationId: valve.pumpStationId ?? state.gateways?.[valve.gatewayId]?.pumpStationId ?? null,
          openFactId: f.factId,
          openAt: f.observedIso,
          openMs: f.observedMs,
          openReportFactIds: [f.factId],
          closeFactId: null,
          closeAt: null,
          closeMs: null,
          closeReason: null,
          closeSource: null,
          arrangementId: f.arrangementId ?? null,
          commandId: f.commandId ?? null,
          rateMilliPerHour: q(valve.flowRateM3h),
          inferredRate: false,
          orphanClose: false,
        };
        sessions[openSession.id] = openSession;
      } else if (f.state === "closed") {
        if (openSession) {
          openSession.closeFactId = f.factId;
          openSession.closeAt = f.observedIso;
          openSession.closeMs = f.observedMs;
          openSession.closeReason = f.reason ?? null;
          openSession.closeSource = f.source ?? "device";
          openSession.closeReportFactIds = [f.factId];
          openSession = null;
        } else {
          // 先收到关闭（开启事实缺失/乱序未达）：建一个闭合孤儿会话，供流量匹配与核对
          const orphan = {
            id: `S-${valveId}-orphan-${shortId(f.factId)}`,
            valveId,
            gatewayId: valve.gatewayId,
            stationId: valve.pumpStationId ?? state.gateways?.[valve.gatewayId]?.pumpStationId ?? null,
            openFactId: null,
            openAt: f.observedIso,
            openMs: f.observedMs,
            openReportFactIds: [],
            closeFactId: f.factId,
            closeAt: f.observedIso,
            closeMs: f.observedMs,
            closeReason: f.reason ?? null,
            closeSource: f.source ?? "device",
            closeReportFactIds: [f.factId],
            arrangementId: f.arrangementId ?? null,
            commandId: f.commandId ?? null,
            rateMilliPerHour: q(valve.flowRateM3h),
            inferredRate: false,
            orphanClose: true,
          };
          sessions[orphan.id] = orphan;
        }
      }
    }
    // 乱序兜底：如果关闭事实的 observedAt 早于已建会话开启时间，交换/合并由排序保证；
    // 仍未关闭的会话保持 open-ended（当前实际状态以最后事实为准）。
  }
  return sessions;
}

function shortId(factId) {
  return String(factId).replace(/[^a-zA-Z0-9]/g, "_").slice(-24);
}

/* ---------------- 流量匹配 ---------------- */

function matchFlows(state, facts, meterAccounts, sessions, asOfMs) {
  const matches = [];
  const attributions = [];
  const sessionList = Object.values(sessions);

  for (const f of facts) {
    if (f.kind !== "flow") continue;
    const meterId = f.inferred.meterId ?? f.meterId;
    const meter = meterId ? state.meters?.[meterId] : null;
    const delta = f.settledDeltaMilli ?? null;

    if (!meterId || !meter) {
      attributions.push({
        id: `UA-${shortId(f.factId)}`,
        factId: f.factId,
        code: "UNKNOWN_METER",
        meterId: meterId ?? null,
        plotId: null,
        farmerId: null,
        entitlementId: null,
        atIso: f.observedIso,
        milli: delta ?? 0,
        measurable: delta !== null,
        reason: "流量来自资料中不存在的计量表，无法核对归属",
      });
      continue;
    }

    const valve = Object.values(state.valves ?? {}).find((v) => v.meterId === meterId)
      ?? (meter.valveId ? state.valves[meter.valveId] : null);

    if (!valve) {
      attributions.push({
        id: `UA-${shortId(f.factId)}`,
        factId: f.factId,
        code: "METER_WITHOUT_VALVE",
        meterId,
        plotId: null,
        farmerId: null,
        entitlementId: null,
        atIso: f.observedIso,
        milli: delta ?? 0,
        measurable: delta !== null,
        reason: `计量表 ${meterId} 未配置阀门/地块`,
      });
      continue;
    }

    const t = f.observedMs ?? 0;
    const covering = sessionList.filter(
      (s) => s.valveId === valve.id && s.openMs !== null && t >= s.openMs && (s.closeMs === null || t <= s.closeMs + 1000),
    );

    let session = null;
    if (covering.length === 1) session = covering[0];
    else if (covering.length > 1) {
      covering.sort((a, b) => Math.abs((a.openMs ?? 0) - t) - Math.abs((b.openMs ?? 0) - t));
      session = covering[0];
      f.inferred.sessionAmbiguous = true;
    }

    // 安排归属：显式链接 -> 会话链接 -> 窗口匹配
    let arrId = f.arrangementId && state.arrangements?.[f.arrangementId] ? f.arrangementId : null;
    let linkSource = arrId ? "flow-payload" : null;
    if (!arrId && session?.arrangementId && state.arrangements?.[session.arrangementId]) {
      arrId = session.arrangementId;
      linkSource = "valve-session";
    }
    if (!arrId && session?.commandId) {
      const byCmd = Object.values(state.arrangements ?? {}).find((a) => a.commandId === session.commandId);
      if (byCmd) {
        arrId = byCmd.id;
        linkSource = "command-id";
      }
    }
    if (!arrId) {
      const candidates = Object.values(state.arrangements ?? {}).filter(
        (a) => a.valveId === valve.id && windowCovers(a, session?.openMs ?? t),
      );
      if (candidates.length === 1) {
        arrId = candidates[0].id;
        linkSource = "window-match";
      } else if (candidates.length > 1) {
        // 取与会话开启最接近的
        candidates.sort((a, b) => Math.abs(parseTime(a.windowStart) - (session?.openMs ?? t)) - Math.abs(parseTime(b.windowStart) - (session?.openMs ?? t)));
        arrId = candidates[0].id;
        linkSource = "window-match-nearest";
      }
    }

    const baseMatch = {
      factId: f.factId,
      messageId: f.messageId,
      meterId,
      generation: f.inferred.generation ?? f.generationLabel ?? null,
      valveId: valve.id,
      plotId: valve.plotId,
      atIso: f.observedIso,
      deltaMilli: delta,
      measurable: delta !== null,
      sessionId: session?.id ?? null,
      arrangementId: arrId,
      linkSource,
    };
    matches.push(baseMatch);

    if (!session) {
      const holder = holderAt(state, valve.plotId, t);
      const ent = holder ? entitlementFor(state, holder, valve.plotId, t) : null;
      attributions.push({
        id: `UA-${shortId(f.factId)}`,
        factId: f.factId,
        code: "FLOW_OUTSIDE_SESSION",
        meterId,
        plotId: valve.plotId,
        farmerId: holder,
        entitlementId: ent?.id ?? null,
        atIso: f.observedIso,
        milli: delta ?? 0,
        measurable: delta !== null,
        reason: `流量发生在阀门 ${valve.id} 任何已核对开合会话之外（可能是迟到脉冲或未记录用水）`,
      });
      continue;
    }

    if (!arrId) {
      const holder = holderAt(state, valve.plotId, t);
      const ent = holder ? entitlementFor(state, holder, valve.plotId, t) : null;
      attributions.push({
        id: `UA-${shortId(f.factId)}`,
        factId: f.factId,
        code: "FLOW_NO_ARRANGEMENT",
        meterId,
        plotId: valve.plotId,
        farmerId: holder,
        entitlementId: ent?.id ?? null,
        atIso: f.observedIso,
        milli: delta ?? 0,
        measurable: delta !== null,
        reason: `阀门会话 ${session.id} 无法链接到任何安排`,
      });
    }
  }
  return { matches, attributions };
}

/* ---------------- 安排结算 ---------------- */

function settleArrangements(state, sessions, matches, asOfMs) {
  const sessionList = Object.values(sessions);
  for (const arr of Object.values(state.arrangements ?? {})) {
    const arrSessions = sessionList.filter((s) => s.arrangementId === arr.id
      || matches.some((m) => m.arrangementId === arr.id && m.sessionId === s.id));
    // 再通过匹配结果收集
    const arrMatches = matches.filter((m) => m.arrangementId === arr.id);
    const sessionIds = new Set(arrSessions.map((s) => s.id));
    for (const m of arrMatches) if (m.sessionId) sessionIds.add(m.sessionId);
    const linkedSessions = [...sessionIds].map((id) => sessions[id]).filter(Boolean);

    // 只有能核对到阀门开合会话的流量才计入“已实际使用”；
    // 仅靠时间窗口猜中安排、但没有会话交叉验证的流量留在“无法确认”。
    const verifiedMatches = arrMatches.filter((m) => m.sessionId);
    const usedMilli = verifiedMatches.reduce((sum, m) => sum + (m.measurable ? m.deltaMilli ?? 0 : 0), 0);
    const unconfirmedLinkedMilli = arrMatches
      .filter((m) => !m.sessionId && m.measurable)
      .reduce((sum, m) => sum + (m.deltaMilli ?? 0), 0);
    const unknownMilli = arrMatches.filter((m) => !m.measurable).length;

    // 执行回执 / 本地日程事实（含“因急停跳过”等设备结论），只作证据不改水量
    const relatedFacts = Object.values(state.facts ?? {}).filter((f) =>
      (f.arrangementId && f.arrangementId === arr.id) ||
      (f.commandId && arr.commandId && f.commandId === arr.commandId),
    );
    const receipts = relatedFacts
      .filter((f) => f.kind === "receipt" || f.kind === "schedule" || f.kind === "estop")
      .map((f) => ({
        factId: f.factId,
        messageId: f.messageId,
        type: f.type,
        kind: f.kind,
        atIso: f.observedIso,
        result: f.result ?? null,
        reason: f.reason ?? null,
        source: f.source ?? "device",
      }));
    const skippedByEstop = receipts.some((r) => /skipped|blocked|not-?executed|跳过|阻止/i.test(`${r.result ?? ""} ${r.reason ?? ""}`));

    const openSessions = linkedSessions.filter((s) => s.closeMs === null);
    const started = linkedSessions.length > 0 || usedMilli > 0;
    const startedAtMs = linkedSessions
      .map((s) => s.openMs)
      .filter((v) => v !== null)
      .sort((a, b) => a - b)[0] ?? null;
    const endedAtMs = linkedSessions
      .map((s) => s.closeMs)
      .filter((v) => v !== null)
      .sort((a, b) => b - a)[0] ?? null;
    const closeReasons = [...new Set(linkedSessions.map((s) => s.closeReason).filter(Boolean))];
    const estopClosed = closeReasons.some((r) => /estop|急停|emergency/i.test(String(r)))
      || linkedSessions.some((s) => s.closeSource === "local-button");

    const planMilli = q(arr.plannedM3) ?? 0;
    const minMilli = q(arr.minCompletionM3) ?? planMilli;

    // 阶段判定
    let phase = arr.status ?? "scheduled";
    if (arr.status === "canceled" || arr.status === "revoked") {
      phase = started ? "executed_after_terminal" : arr.status;
    } else if (started) {
      if (openSessions.length > 0 && (parseTime(arr.windowEnd) ?? Infinity) > asOfMs) {
        phase = "running";
      } else if (estopClosed) {
        phase = "stopped_emergency";
      } else if (arr.status === "completed" || linkedSessions.some((s) => /schedule-end|completed|完成/i.test(String(s.closeReason ?? "")))) {
        phase = "completed";
      } else if (linkedSessions.length > 0 && linkedSessions.every((s) => s.closeMs !== null)) {
        phase = "closed";
      } else {
        phase = "running";
      }
    }

    const terminal = ["canceled", "revoked", "completed", "closed", "stopped_emergency", "executed_after_terminal"].includes(phase);
    // 四种水量状态在安排层面的结算：
    //  reserved  = 仍被占用的计划余量（运行中随实际用水递减）
    //  used      = 已被可核对计量事实确认的水量（事实优先，不因后台撤销而抹掉）
    //  released  = 终态后计划中未使用、已释放回额度的水量
    const reservedMilli = terminal ? 0 : qnonneg(planMilli - usedMilli);
    const releasedMilli = terminal ? qnonneg(planMilli - usedMilli) : 0;
    // 已开始安排必须保留的最低可完成水量（剩余保护额）
    const protectedRemainingMilli = started ? qmax(0, minMilli - usedMilli) : minMilli;

    arr.derived = {
      phase,
      started,
      startedAtIso: startedAtMs === null ? null : new Date(startedAtMs).toISOString(),
      endedAtIso: endedAtMs === null ? null : new Date(endedAtMs).toISOString(),
      usedMilli,
      reservedMilli,
      releasedMilli,
      unconfirmedLinkedMilli,
      unconfirmedFactCount: unknownMilli,
      protectedRemainingMilli,
      minCompletionMilli: minMilli,
      sessionIds: [...sessionIds],
      factIds: arrMatches.map((m) => m.factId),
      receipts,
      skippedByEstop,
      closeReasons,
      estopClosed,
      executedAfterTerminal: (arr.status === "canceled" || arr.status === "revoked") && started,
      overPlanMilli: qmax(0, usedMilli - planMilli),
    };
  }
}

function settleEntitlements(state) {
  const attributions = state.unconfirmedAttributions ?? [];
  for (const ent of Object.values(state.entitlements ?? {})) {
    const arrs = Object.values(state.arrangements ?? {}).filter((a) => a.entitlementId === ent.id);
    const usedMilli = arrs.reduce((s, a) => s + (a.derived?.usedMilli ?? 0), 0);
    const reservedMilli = arrs.reduce((s, a) => s + (a.derived?.reservedMilli ?? 0), 0);
    const releasedMilli = arrs.reduce((s, a) => s + (a.derived?.releasedMilli ?? 0), 0);
    const unconfirmedMilli = attributions
      .filter((u) => u.entitlementId === ent.id && u.measurable)
      .reduce((s, u) => s + u.milli, 0);
    const quotaMilli = q(ent.quotaM3) ?? 0;
    ent.ledger = {
      quotaMilli,
      usedMilli,
      reservedMilli,
      releasedMilli,
      unconfirmedMilli,
      availableMilli: quotaMilli - usedMilli - reservedMilli,
      overbookedMilli: qmax(0, usedMilli + reservedMilli - quotaMilli),
      arrangementIds: arrs.map((a) => a.id),
    };
  }
  // 无法归属到额度的未确认水量合计
  state.unattributedUnconfirmedMilli = attributions
    .filter((u) => !u.entitlementId && u.measurable)
    .reduce((s, u) => s + u.milli, 0);
}

/* ---------------- 泵站能力冲突 ---------------- */

/** 设备回执证明撤销/转交指令已送达时，把 pending 投递状态结清（事实优先）。 */
function syncRevokeAcks(state, facts) {
  for (const f of facts) {
    if (f.kind !== "receipt" || !f.arrangementId) continue;
    if (!/revoke|撤销|取消/i.test(String(f.result ?? "")) && !/revoke|撤销/i.test(String(f.reason ?? ""))) continue;
    const arr = state.arrangements?.[f.arrangementId];
    if (arr && arr.revokeDelivery === "pending") {
      arr.revokeDelivery = "delivered";
      arr.revokeAckAt = f.observedIso;
    }
  }
}

function rebuildConflicts(state, sessions, asOfMs) {
  if (!state.conflicts) state.conflicts = {};
  const previous = state.conflicts;
  const next = {};

  for (const station of Object.values(state.stations ?? {})) {
    const stationSessions = Object.values(sessions).filter((s) => s.stationId === station.id);
    if (stationSessions.length < 1) continue;

    // 端点扫描：每个会话在 [open, close|asOf] 内以阀门配置流量占用泵站能力
    const endpoints = [];
    for (const s of stationSessions) {
      if (s.openMs === null) continue;
      const endMs = s.closeMs ?? asOfMs;
      if (endMs < s.openMs) continue;
      const rate = s.rateMilliPerHour ?? q(
        s.valveId ? state.valves?.[s.valveId]?.flowRateM3h : null,
      ) ?? 0;
      endpoints.push({ ms: s.openMs, delta: +1, session: s });
      endpoints.push({ ms: endMs, delta: -1, session: s });
    }
    endpoints.sort((a, b) => a.ms - b.ms || (a.delta - b.delta)); // 同一时刻先释放后占用

    let active = new Map();
    let load = 0;
    const segments = [];
    let prevMs = null;
    for (const ep of endpoints) {
      if (prevMs !== null && ep.ms > prevMs && active.size > 0) {
        segments.push({ startMs: prevMs, endMs: ep.ms, loadMilli: load, sessions: [...active.values()] });
      }
      if (ep.delta > 0) {
        active.set(ep.session.id, ep.session);
        load += ep.session.rateMilliPerHour ?? 0;
      } else {
        active.delete(ep.session.id);
        load -= ep.session.rateMilliPerHour ?? 0;
      }
      prevMs = ep.ms;
    }

    // 合并连续的超能力时段为冲突事件
    const over = segments.filter((seg) => {
      const cap = effectiveCapacityMilli(state, station.id, seg.startMs);
      return seg.loadMilli > cap + 1;
    });
    let episode = null;
    const episodes = [];
    for (const seg of over) {
      const cap = effectiveCapacityMilli(state, station.id, seg.startMs);
      if (episode && seg.startMs <= episode.endMs + 1000) {
        episode.endMs = seg.endMs;
        episode.segments.push(seg);
        episode.peakLoadMilli = Math.max(episode.peakLoadMilli, seg.loadMilli);
        episode.peakCapMilli = Math.max(episode.peakCapMilli, cap);
        for (const s of seg.sessions) episode.sessionMap.set(s.id, s);
      } else {
        episode = {
          stationId: station.id,
          startMs: seg.startMs,
          endMs: seg.endMs,
          peakLoadMilli: seg.loadMilli,
          peakCapMilli: cap,
          segments: [seg],
          sessionMap: new Map(seg.sessions.map((s) => [s.id, s])),
        };
        episodes.push(episode);
      }
    }

    for (const ep of episodes) {
      const id = `CF-${station.id}-${compactIso(ep.startMs)}`;
      const sources = [...ep.sessionMap.values()].map((s) => {
        const arr = s.arrangementId ? state.arrangements?.[s.arrangementId] : null;
        return {
          arrangementId: s.arrangementId,
          farmerId: arr?.farmerId ?? null,
          plotId: s.valveId ? state.valves?.[s.valveId]?.plotId ?? null : null,
          gatewayId: s.gatewayId,
          valveId: s.valveId,
          sessionId: s.id,
          rateMilliPerHour: s.rateMilliPerHour,
          openAt: s.openAt,
          closeAt: s.closeAt,
          openFactMessageId: state.facts[s.openFactId]?.messageId ?? s.openFactId,
          closeFactMessageId: s.closeFactId ? state.facts[s.closeFactId]?.messageId ?? s.closeFactId : null,
        };
      });
      const old = previous[id];
      next[id] = {
        id,
        stationId: station.id,
        startAt: new Date(ep.startMs).toISOString(),
        endAt: new Date(ep.endMs).toISOString(),
        peakLoadMilliPerHour: ep.peakLoadMilli,
        capacityMilliPerHour: ep.peakCapMilli,
        excessMilliPerHour: qmax(0, ep.peakLoadMilli - ep.peakCapMilli),
        sources,
        status: old?.status ?? "open",
        mitigation: old?.mitigation ?? null,
        firstDetectedAt: old?.firstDetectedAt ?? state.reconciledAt,
        reconciledAt: state.reconciledAt,
      };
    }
  }
  state.conflicts = next;
}

/** 泵站当前是否有未缓解的历史冲突 -> 限制后续安排。 */
export function stationRestriction(state, stationId) {
  const open = Object.values(state.conflicts ?? {}).filter(
    (c) => c.stationId === stationId && c.status === "open",
  );
  return { restricted: open.length > 0, conflicts: open.map((c) => c.id) };
}

/* ---------------- 待确认清单与问题 ---------------- */

function buildPending(state, facts, match, sessions, asOfMs) {
  const items = {};
  const resolutions = state.pendingResolutions ?? {};
  const add = (id, item) => {
    const resolution = resolutions[id];
    items[id] = {
      id,
      status: resolution ? "resolved" : "open",
      resolution: resolution ?? null,
      ...item,
    };
  };

  for (const f of facts) {
    if (f.kind === "flow" && f.settledDeltaMilli === null) {
      const anomaly = state.meterAccounts?.[f.inferred.meterId ?? f.meterId]?.anomalies
        ?.find((a) => a.factId === f.factId);
      const amountMeterId = f.inferred.meterId ?? f.meterId;
      const amountMeter = amountMeterId ? state.meters?.[amountMeterId] : null;
      const amountValve = Object.values(state.valves ?? {}).find((v) => v.meterId === amountMeterId)
        ?? (amountMeter?.valveId ? state.valves[amountMeter.valveId] : null);
      add(`PEND-AMOUNT-${shortId(f.factId)}`, {
        code: anomaly?.code ?? "MISSING_FLOW_AMOUNT",
        severity: "medium",
        atIso: f.observedIso,
        factId: f.factId,
        messageId: f.messageId,
        refs: {
          deviceId: f.deviceId,
          meterId: amountMeterId ?? null,
          plotId: amountValve?.plotId ?? null,
          valveId: amountValve?.id ?? null,
        },
        question: anomaly?.message ?? "该流量增量缺少可结算水量或读数异常，需要现场核对计量表",
      });
    }
    if (f.inferred.valveAmbiguous || f.inferred.unknownValve) {
      add(`PEND-VALVE-${shortId(f.factId)}`, {
        code: "AMBIGUOUS_VALVE_FACT",
        severity: "medium",
        atIso: f.observedIso,
        factId: f.factId,
        messageId: f.messageId,
        refs: { deviceId: f.deviceId, valveId: f.valveId ?? null },
        question: "阀门开合消息无法唯一对应到配置阀门，需要现场确认阀位",
      });
    }
  }

  for (const u of state.unconfirmedAttributions ?? []) {
    add(`PEND-FLOW-${u.id}`, {
      code: u.code,
      severity: u.code === "UNKNOWN_METER" ? "high" : "medium",
      atIso: u.atIso,
      factId: u.factId,
      refs: { meterId: u.meterId, plotId: u.plotId, farmerId: u.farmerId, entitlementId: u.entitlementId },
      volumeMilli: u.milli,
      question: u.reason,
    });
  }

  for (const arr of Object.values(state.arrangements ?? {})) {
    if (arr.revokeDelivery === "pending") {
      add(`PEND-REVOKE-${arr.id}`, {
        code: "REVOKE_DELIVERY_PENDING",
        severity: "high",
        atIso: arr.revokedAt ?? state.clockIso,
        refs: { arrangementId: arr.id, gatewayId: arr.gatewayId, valveId: arr.valveId },
        question: `撤销/转交指令尚未送达网关 ${arr.gatewayId}，重连后需核对本地日程是否已移除`,
      });
    }
  }

  for (const gw of Object.values(state.gateways ?? {})) {
    if (gw.online === false) {
      const localArrs = Object.values(state.arrangements ?? {}).filter(
        (a) => a.gatewayId === gw.id && ["dispatched", "queued", "scheduled"].includes(a.status),
      );
      if (localArrs.length) {
        add(`PEND-GW-OFFLINE-${gw.id}`, {
          code: "GATEWAY_OFFLINE_LOCAL_SCHEDULE",
          severity: "low",
          atIso: state.clockIso,
          refs: { gatewayId: gw.id, arrangementIds: localArrs.map((a) => a.id) },
          question: `网关 ${gw.id} 离线，${localArrs.length} 条已下发日程将按本地计划执行；恢复连接后需对账`,
        });
      }
    }
  }

  // 阀位与应有状态不一致
  for (const valve of Object.values(state.valves ?? {})) {
    const ev = evaluateValveState(state, valve.id, asOfMs);
    if (ev.alignment === "open_but_should_closed") {
      add(`PEND-VALVESTATE-${valve.id}`, {
        code: "VALVE_OPEN_WITHOUT_AUTHORITY",
        severity: "high",
        atIso: state.clockIso,
        refs: { valveId: valve.id, gatewayId: valve.gatewayId, plotId: valve.plotId },
        question: `阀门 ${valve.id} 最后上报开启，但按安排/急停边界当前应为关闭，需现场确认阀位与原因`,
      });
    }
    if (ev.alignment === "closed_but_should_open") {
      add(`PEND-VALVESTATE-${valve.id}`, {
        code: "VALVE_CLOSED_WHILE_SCHEDULED",
        severity: "medium",
        atIso: state.clockIso,
        refs: { valveId: valve.id, plotId: valve.plotId },
        question: `阀门 ${valve.id} 在应灌溉窗口内最后状态为关闭，需确认是否未执行或回执丢失`,
      });
    }
  }

  return items;
}

/* ---------------- 阀门应有状态 ---------------- */

export function evaluateValveState(state, valveId, asOfMs) {
  const valve = state.valves?.[valveId];
  if (!valve) return { valveId, observedState: "unknown", expectedState: "closed", alignment: "unknown_observation" };
  const asOf = asOfMs ?? parseTime(state.clockIso) ?? Date.now();

  const valveFacts = Object.values(state.facts ?? {})
    .filter((f) => f.kind === "valve" && f.resolvedValveId === valveId)
    .sort(compareFacts);
  const last = valveFacts[valveFacts.length - 1] ?? null;
  const observedState = last?.state ?? "unknown";
  const observedAt = last?.observedIso ?? null;
  const observedMessageId = last?.messageId ?? null;

  const estop = activeEstopForValve(state, valve, asOf);

  let expectedState = "closed";
  let expectedReason = "当前没有生效安排";
  let expectedArrangementId = null;

  if (estop) {
    expectedState = "closed";
    expectedReason = `急停边界生效：${estop.id}（${estop.source}，${estop.reason}）`;
  } else {
    const active = Object.values(state.arrangements ?? {})
      .filter((a) => a.valveId === valveId)
      .filter((a) => !["canceled", "revoked"].includes(a.status))
      .filter((a) => {
        const s = parseTime(a.windowStart);
        const e = parseTime(a.windowEnd);
        return (s === null || asOf >= s) && (e === null || asOf <= e);
      });
    const running = Object.values(state.arrangements ?? {}).find(
      (a) => a.valveId === valveId && a.derived?.phase === "running",
    );
    if (active.length > 0) {
      expectedState = "open";
      expectedArrangementId = active[0].id;
      expectedReason = `安排 ${active[0].id} 处于灌溉窗口 ${active[0].windowStart} ~ ${active[0].windowEnd}`;
    } else if (running) {
      expectedState = "open";
      expectedArrangementId = running.id;
      expectedReason = `安排 ${running.id} 已有开启事实且未见关闭`;
    } else {
      // 窗口已过但会话仍 open-ended：以设备事实为准提示
      const openSession = Object.values(state.sessions ?? {}).find(
        (s) => s.valveId === valveId && s.closeMs === null,
      );
      if (openSession) {
        expectedState = "open";
        expectedArrangementId = openSession.arrangementId;
        expectedReason = "存在未关闭的阀门会话（关闭回执缺失）";
      }
    }
  }

  let alignment;
  if (observedState === "unknown") alignment = "unknown_observation";
  else if (observedState === expectedState) alignment = "aligned";
  else if (expectedState === "closed" && observedState === "open") alignment = "open_but_should_closed";
  else alignment = "closed_but_should_open";

  return {
    valveId,
    plotId: valve.plotId,
    gatewayId: valve.gatewayId,
    observedState,
    observedAt,
    observedMessageId,
    expectedState,
    expectedReason,
    expectedArrangementId,
    estopId: estop?.id ?? null,
    alignment,
    factsCount: valveFacts.length,
  };
}

/* ---------------- 诊断问题 ---------------- */

function buildIssues(state, facts, match, sessions, asOfMs) {
  const issues = [];
  const add = (id, code, severity, atIso, title, detail, refs = {}) => {
    issues.push({ id, code, severity, atIso, title, detail, refs });
  };

  for (const c of Object.values(state.conflicts ?? {})) {
    add(`ISSUE-CONFLICT-${c.id}`, "CAPACITY_CONFLICT", "high", c.startAt,
      `泵站 ${c.stationId} 离线/并行执行超出能力 ${(c.peakLoadMilliPerHour / 1000).toFixed(1)} > ${(c.capacityMilliPerHour / 1000).toFixed(1)} m³/h`,
      `冲突时段 ${c.startAt} ~ ${c.endAt}，超 ${(c.excessMilliPerHour / 1000).toFixed(1)} m³/h；来源安排：${c.sources.map((s) => s.arrangementId ?? s.sessionId).join("、")}。历史流量保持不变，后续安排已受限。`,
      { conflictId: c.id, sources: c.sources.map((s) => s.arrangementId).filter(Boolean) });
  }

  for (const arr of Object.values(state.arrangements ?? {})) {
    const d = arr.derived;
    if (!d) continue;
    if (d.executedAfterTerminal) {
      add(`ISSUE-EXEC-AFTER-${arr.id}`, "EXECUTED_AFTER_TERMINAL", "high", d.startedAtIso ?? arr.canceledAt ?? state.clockIso,
        `安排 ${arr.id} 后台已${arr.status === "revoked" ? "撤销（转交）" : "取消"}，但网关仍上报了执行事实`,
        `可核对流量 ${(d.usedMilli / 1000).toFixed(3)} m³ 已按设备事实计入 ${arr.farmerId} 的额度；撤销意图与设备事实分别留痕，不互相覆盖。`,
        { arrangementId: arr.id, usedMilli: d.usedMilli });
    }
    if (d.overPlanMilli > 0) {
      add(`ISSUE-OVERPLAN-${arr.id}`, "ARRANGEMENT_OVER_PLAN", "medium", d.endedAtIso ?? state.clockIso,
        `安排 ${arr.id} 实际用水超出计划 ${(d.overPlanMilli / 1000).toFixed(3)} m³`,
        "超出部分以计量事实为准保留，不修改历史流量；请调度员复核。",
        { arrangementId: arr.id });
    }
    // 高墒情下仍执行旧日程
    if (d.startedAtMs) {
      const obs = latestObservationForPlot(state, arr.plotId, d.startedAtMs);
      const threshold = Number(state.pack?.config?.moisturePausePct ?? 72);
      if (obs && Number(obs.moisturePct) >= threshold) {
        add(`ISSUE-STALE-MOISTURE-${arr.id}`, "STALE_SCHEDULE_MOISTURE", "high", obs.at,
          `地块 ${arr.plotId} 最新墒情 ${obs.moisturePct}% 已达暂停阈值 ${threshold}%，旧日程仍开阀执行`,
          `观测来源 ${obs.source ?? "field"}（${obs.at}）；实际流量已据实结算，后续安排应暂停/调整。`,
          { arrangementId: arr.id, plotId: arr.plotId, observationId: obs.id });
      }
    }
  }

  for (const ent of Object.values(state.entitlements ?? {})) {
    if (ent.ledger?.overbookedMilli > 0) {
      add(`ISSUE-QUOTA-${ent.id}`, "QUOTA_OVERBOOKED", "high", state.clockIso,
        `额度 ${ent.id} 已用+在预留超出配额 ${(ent.ledger.overbookedMilli / 1000).toFixed(3)} m³`,
        "离线共同执行可能导致超占；账面不回改流量，需通过冲突处置与后续限排解决。",
        { entitlementId: ent.id });
    }
  }

  for (const u of state.unconfirmedAttributions ?? []) {
    if (u.code === "UNKNOWN_METER" || u.code === "METER_WITHOUT_VALVE") {
      add(`ISSUE-UNCONFIRMED-${u.id}`, u.code, "high", u.atIso,
        `存在无法核对归属的流量事实（${u.code}）`, u.reason, { factId: u.factId });
    }
  }

  for (const ent of Object.values(state.entitlements ?? {})) {
    if (ent.closedAtTransfer) {
      add(`ISSUE-TRANSFER-CLOSE-${ent.id}`, "ENTITLEMENT_CLOSED_BY_TRANSFER", "info", ent.closedAtTransfer,
        `原农户额度 ${ent.id} 随地块转交关闭，未用余量不转移`,
        `转交记录 ${ent.transferId}；新农户须持有本地块、本灌季的独立额度。`,
        { entitlementId: ent.id, transferId: ent.transferId });
    }
  }

  return issues.sort((a, b) => (parseTime(b.atIso) ?? 0) - (parseTime(a.atIso) ?? 0));
}

export function latestObservationForPlot(state, plotId, atMs) {
  return (state.observations ?? [])
    .filter((o) => o.plotId === plotId)
    .map((o) => ({ o, ms: parseTime(o.at) ?? 0 }))
    .filter(({ ms }) => atMs === null || atMs === undefined || ms <= atMs)
    .sort((a, b) => b.ms - a.ms)[0]?.o ?? null;
}

/** 安排创建/调整前的泵站投影负载（窗口扫描），供规划校验。
 *  只统计与候选窗口相交的安排区间——历史实际叠加由冲突重建基于设备会话处理，
 *  不能用历史窗口峰值阻断未来安排。 */
export function projectStationLoad(state, stationId, candidate, excludeArrangementId = null) {
  const candStart = candidate ? parseTime(candidate.windowStart) : null;
  const candEnd = candidate ? parseTime(candidate.windowEnd) : null;
  const intervals = [];
  for (const a of Object.values(state.arrangements ?? {})) {
    if (a.status === "canceled" || a.status === "revoked") continue;
    if (excludeArrangementId && a.id === excludeArrangementId) continue;
    const valve = state.valves?.[a.valveId];
    const gw = state.gateways?.[a.gatewayId];
    const sid = valve?.pumpStationId ?? gw?.pumpStationId;
    if (sid !== stationId) continue;
    const s = parseTime(a.windowStart);
    const e = parseTime(a.windowEnd);
    if (s === null || e === null) continue;
    if (candidate && candStart !== null && candEnd !== null && (e < candStart || s > candEnd)) continue;
    intervals.push({ startMs: s, endMs: e, rate: q(valve?.flowRateM3h) ?? 0, arrangementId: a.id });
  }
  if (candidate && candStart !== null && candEnd !== null) {
    intervals.push({
      startMs: candStart,
      endMs: candEnd,
      rate: q(candidate.rateM3h) ?? 0,
      arrangementId: candidate.arrangementId ?? "(new)",
    });
  }
  const endpoints = [];
  for (const iv of intervals) {
    endpoints.push({ ms: iv.startMs, delta: +1, iv });
    endpoints.push({ ms: iv.endMs, delta: -1, iv });
  }
  endpoints.sort((a, b) => a.ms - b.ms || (a.delta - b.delta));
  let active = new Map();
  let load = 0;
  let peak = 0;
  let peakAt = null;
  const peakSources = [];
  for (const ep of endpoints) {
    if (ep.delta > 0) {
      active.set(ep.iv.arrangementId, ep.iv);
      load += ep.iv.rate;
      if (load > peak) {
        peak = load;
        peakAt = ep.ms;
        peakSources.length = 0;
        for (const iv of active.values()) peakSources.push({ arrangementId: iv.arrangementId, rateMilliPerHour: iv.rate });
      }
    } else {
      active.delete(ep.iv.arrangementId);
      load -= ep.iv.rate;
    }
  }
  return { peakMilliPerHour: peak, peakAtIso: peakAt ? new Date(peakAt).toISOString() : null, peakSources };
}

// 避免未使用导入在严格环境下的告警（DomainError 供引擎层复用）
export { DomainError };
