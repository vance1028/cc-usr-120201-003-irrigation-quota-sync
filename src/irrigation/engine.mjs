import fs from "node:fs";
import {
  parseTime,
  iso,
  q,
  mq,
  fmtRate,
  DomainError,
  deepClone,
  hoursBetween,
} from "./units.mjs";
import { ingestRecords, ingestPolicies } from "./ingest.mjs";
import {
  reconcile as reconcileState,
  entitlementFor,
  latestObservationForPlot,
  activeEstopForValve,
  stationRestriction,
  effectiveCapacityMilli,
  projectStationLoad,
} from "./reconcile.mjs";

export const RUNTIME_FORMAT = "irrigation-runtime/v1";

/** 由资料包构建初始运行时状态（主数据 + 策略 + 事件 + 预置安排/转交）。 */
export function createStateFromPack(pack, options = {}) {
  const state = {
    format: RUNTIME_FORMAT,
    scenarioId: pack.scenarioId,
    title: pack.title ?? pack.scenarioId,
    description: pack.description ?? "",
    clockIso: options.clockIso ?? pack.clock ?? pack.capturedAt ?? new Date().toISOString(),
    pack: deepClone(pack),
    config: pack.config ?? {},
    coop: deepClone(pack.coop ?? null),
    season: deepClone(pack.season ?? null),
    groups: deepClone(pack.groups ?? []),
    farmers: Object.fromEntries((pack.farmers ?? []).map((f) => [f.id, deepClone(f)])),
    plots: Object.fromEntries(
      (pack.plots ?? []).map((p) => [p.id, { ...deepClone(p), holderFarmerId: p.farmerId }]),
    ),
    gateways: Object.fromEntries(
      (pack.gateways ?? []).map((g) => [g.id, { ...deepClone(g), online: g.online !== false }]),
    ),
    valves: {},
    meters: {},
    stations: Object.fromEntries((pack.pumpStations ?? []).map((s) => [s.id, deepClone(s)])),
    entitlements: Object.fromEntries((pack.entitlements ?? []).map((e) => [e.id, deepClone(e)])),
    policies: [],
    estops: {},
    transfers: [],
    observations: [],
    arrangements: {},
    facts: {},
    factOrder: [],
    receiptEventIds: {},
    conflicts: {},
    pendingResolutions: {},
    quarantine: [],
    audit: [],
    syncLog: [],
    counters: { arrangement: 0, transfer: 0, observation: 0, grant: 0, estop: 0, event: 0 },
  };

  for (const p of pack.plots ?? []) {
    for (const v of p.valves ?? []) {
      state.valves[v.id] = { ...deepClone(v), plotId: p.id };
      if (v.meterId) {
        state.meters[v.meterId] = {
          id: v.meterId,
          gatewayId: v.gatewayId,
          valveId: v.id,
          known: true,
          baselineReadingMilli: q(v.baselineReadingM3) ?? 0,
        };
      }
    }
  }

  for (const o of pack.soilObservations ?? []) state.observations.push(deepClone(o));

  for (const a of pack.arrangements ?? []) {
    state.arrangements[a.id] = {
      ...deepClone(a),
      commandId: a.commandId ?? `CMD-${a.id}`,
      dispatch: a.dispatch ?? {
        state: ["canceled", "revoked", "completed"].includes(a.status) ? a.status : "dispatched",
        at: a.createdAt ?? null,
        deliveredAt: a.createdAt ?? null,
      },
      revokeDelivery: a.revokeDelivery ?? null,
    };
  }

  ingestPolicies(state, pack.policies ?? []);
  if (Array.isArray(pack.events) && pack.events.length) ingestRecords(state, pack.events);

  return state;
}

export function saveState(state, path) {
  const tmp = `${path}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, path);
}

export function loadState(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

export class Runtime {
  constructor(state) {
    if (!state || state.format !== RUNTIME_FORMAT) {
      throw new DomainError("BAD_STATE", "状态文件格式不正确，请先用 init 初始化资料包");
    }
    this.state = state;
  }

  static fromPack(pack, options) {
    const state = createStateFromPack(pack, options);
    const rt = new Runtime(state);
    rt.reconcile();
    // 资料包内声明的转交按同一套办理规则生效（撤销未开始命令、隔离、额度不转移）
    for (const t of pack.transfers ?? []) {
      rt.transferPlot({ ...t, _fromPack: true });
    }
    rt.reconcile();
    return rt;
  }

  static fromState(state) {
    const rt = new Runtime(state);
    rt.reconcile();
    return rt;
  }

  reconcile() {
    return reconcileState(this.state);
  }

  get clockIso() {
    return this.state.clockIso;
  }

  setClock(value) {
    const ms = parseTime(value);
    if (ms === null) throw new DomainError("BAD_TIME", `无法解析时间：${value}`);
    this.state.clockIso = iso(ms);
    return this.state.clockIso;
  }

  nowMs(at) {
    return parseTime(at) ?? parseTime(this.state.clockIso) ?? Date.now();
  }

  log(action, detail = {}, at) {
    this.state.audit.push({
      at: at ?? this.state.clockIso,
      seq: this.state.audit.length + 1,
      action,
      detail,
    });
  }

  /* ---------------- 事件与策略接入 ---------------- */

  ingest(records) {
    if (!Array.isArray(records)) throw new DomainError("BAD_EVENTS", "ingest 需要事件数组");
    const stats = ingestRecords(this.state, records);
    this.state.counters.event += records.length;
    this.log("events.ingest", stats);
    this.reconcile();
    return stats;
  }

  ingestPolicyRecords(policies) {
    const result = ingestPolicies(this.state, policies);
    this.log("policy.ingest", result);
    this.reconcile();
    return result;
  }

  nextSequence(deviceId) {
    let max = 0;
    for (const f of Object.values(this.state.facts)) {
      if (f.deviceId === deviceId && Number.isFinite(f.sequence)) max = Math.max(max, f.sequence);
    }
    return max + 1;
  }

  /** 构造一条符合消息契约的原始事件记录（CLI/故事模拟设备上报用）。 */
  makeEvent({ messageId, deviceId, type, observedAt, payload = {}, sequence, receivedAt }) {
    const obsMs = parseTime(observedAt) ?? Date.now();
    const recvMs = parseTime(receivedAt) ?? obsMs + 2000;
    this.state.counters.event += 1;
    return {
      eventId: `evt-gen-${this.state.counters.event}-${messageId}`,
      messageId,
      deviceId,
      type,
      sequence: sequence ?? this.nextSequence(deviceId),
      observedAt: iso(obsMs),
      receivedAt: iso(recvMs),
      payload,
    };
  }

  /* ---------------- 现场观测 ---------------- */

  addObservation({ plotId, moisturePct, at, source = "field-probe", id }) {
    const plot = this.state.plots[plotId];
    if (!plot) throw new DomainError("PLOT_NOT_FOUND", `未知地块：${plotId}`);
    const pct = Number(moisturePct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new DomainError("BAD_MOISTURE", "moisturePct 必须是 0~100 的数值");
    }
    const atIso = iso(this.nowMs(at));
    this.state.counters.observation += 1;
    const obs = {
      id: id ?? `SO-${String(this.state.counters.observation).padStart(3, "0")}`,
      plotId,
      at: atIso,
      moisturePct: pct,
      source,
    };
    this.state.observations.push(obs);
    this.log("observation.add", { id: obs.id, plotId, moisturePct: pct, source }, atIso);
    this.reconcile();
    return obs;
  }

  /* ---------------- 连接模拟 ---------------- */

  setConnection(gatewayId, online, { at } = {}) {
    const gw = this.state.gateways[gatewayId];
    if (!gw) throw new DomainError("GATEWAY_NOT_FOUND", `未知网关：${gatewayId}`);
    const atIso = iso(this.nowMs(at));
    gw.online = Boolean(online);
    if (online) {
      gw.lastSeenAt = atIso;
      gw.reconnectedAt = atIso;
      const delivered = [];
      for (const arr of Object.values(this.state.arrangements)) {
        if (arr.gatewayId !== gatewayId) continue;
        if (arr.dispatch?.state === "queued") {
          arr.dispatch.state = "dispatched";
          arr.dispatch.deliveredAt = atIso;
          delivered.push(arr.id);
        }
        if (arr.revokeDelivery === "pending") {
          arr.revokeDelivery = "delivered";
          delivered.push(`${arr.id}:revoke`);
        }
      }
      this.state.syncLog.push({ at: atIso, gatewayId, kind: "reconnect-sync", delivered });
      this.log("gateway.connect", { gatewayId, delivered }, atIso);
    } else {
      gw.disconnectedAt = atIso;
      this.log("gateway.disconnect", { gatewayId }, atIso);
    }
    this.reconcile();
    return gw;
  }

  /* ---------------- 额度 ---------------- */

  grantEntitlement({ id, farmerId, plotId, seasonId, quotaM3, validFrom, validTo, sourcePolicyId, note }) {
    const s = this.state;
    if (!s.farmers[farmerId]) throw new DomainError("FARMER_NOT_FOUND", `未知农户：${farmerId}`);
    if (!s.plots[plotId]) throw new DomainError("PLOT_NOT_FOUND", `未知地块：${plotId}`);
    const quota = q(quotaM3);
    if (quota === null || quota < 0) throw new DomainError("BAD_QUOTA", "quotaM3 必须是非负数");
    s.counters.grant += 1;
    const entId = id ?? `ENT-${farmerId}-${plotId}-${String(s.counters.grant).padStart(2, "0")}`;
    if (s.entitlements[entId]) throw new DomainError("ENTITLEMENT_EXISTS", `额度已存在：${entId}`);
    const ent = {
      id: entId,
      farmerId,
      plotId,
      seasonId: seasonId ?? s.season?.id,
      quotaM3: Number(quotaM3),
      validFrom: validFrom ?? s.season?.start ?? s.clockIso,
      validTo: validTo ?? s.season?.end ?? "2099-12-31T23:59:59.000Z",
      sourcePolicyId: sourcePolicyId ?? null,
      note: note ?? null,
    };
    s.entitlements[entId] = ent;
    this.log("entitlement.grant", { id: entId, farmerId, plotId, quotaM3 }, ent.validFrom);
    this.reconcile();
    return ent;
  }

  /* ---------------- 安排办理 ---------------- */

  _resolveValveForPlot(plotId, valveId) {
    if (valveId) {
      const v = this.state.valves[valveId];
      if (!v) throw new DomainError("VALVE_NOT_FOUND", `未知阀门：${valveId}`);
      if (v.plotId !== plotId) throw new DomainError("VALVE_PLOT_MISMATCH", `阀门 ${valveId} 不属于地块 ${plotId}`);
      return v;
    }
    const valves = Object.values(this.state.valves).filter((v) => v.plotId === plotId);
    if (valves.length === 0) throw new DomainError("VALVE_NOT_CONFIGURED", `地块 ${plotId} 未配置阀门`);
    if (valves.length > 1) {
      throw new DomainError("VALVE_AMBIGUOUS", `地块 ${plotId} 有多个阀门，请用 --valve 指定：${valves.map((v) => v.id).join(", ")}`);
    }
    return valves[0];
  }

  createArrangement(input) {
    const s = this.state;
    this.reconcile();
    const atMs = this.nowMs(input.at);
    const atIso = iso(atMs);
    const plot = s.plots[input.plotId];
    if (!plot) throw new DomainError("PLOT_NOT_FOUND", `未知地块：${input.plotId}`);

    const farmerId = input.farmerId ?? plot.holderFarmerId;
    if (!s.farmers[farmerId]) throw new DomainError("FARMER_NOT_FOUND", `未知农户：${farmerId}`);
    if (farmerId !== plot.holderFarmerId) {
      throw new DomainError(
        "PLOT_HOLDER_MISMATCH",
        `地块 ${plot.id} 当前持有人是 ${plot.holderFarmerId}；${farmerId} 的授权与命令不能用于该地块（转交后须以新农户额度办理）`,
        { currentHolder: plot.holderFarmerId, requestedFarmer: farmerId },
      );
    }

    const ent = input.entitlementId
      ? s.entitlements[input.entitlementId]
      : entitlementFor(s, farmerId, plot.id, atMs);
    if (!ent) {
      throw new DomainError(
        "ENTITLEMENT_NOT_FOUND",
        `农户 ${farmerId} 在灌季 ${s.season?.id ?? "?"} 对地块 ${plot.id} 没有生效额度；请先授予额度`,
      );
    }
    if (ent.farmerId !== farmerId || ent.plotId !== plot.id) {
      throw new DomainError("ENTITLEMENT_SCOPE_MISMATCH", `额度 ${ent.id} 不属于 ${farmerId}/${plot.id}`);
    }

    const valve = this._resolveValveForPlot(plot.id, input.valveId);
    const gw = s.gateways[valve.gatewayId];
    if (!gw) throw new DomainError("GATEWAY_NOT_FOUND", `阀门 ${valve.id} 的网关 ${valve.gatewayId} 不存在`);
    const stationId = valve.pumpStationId ?? gw.pumpStationId ?? null;
    const station = stationId ? s.stations[stationId] : null;

    const ws = parseTime(input.windowStart);
    const we = parseTime(input.windowEnd);
    if (ws === null || we === null || we <= ws) {
      throw new DomainError("BAD_WINDOW", "windowStart/windowEnd 必须是有效 ISO 时间且结束晚于开始");
    }
    const planned = q(input.plannedM3);
    if (planned === null || planned <= 0) throw new DomainError("BAD_PLANNED", "plannedM3 必须是正数");
    const minMilli = input.minCompletionM3 !== undefined && input.minCompletionM3 !== null
      ? q(input.minCompletionM3)
      : planned;
    if (minMilli === null || minMilli <= 0 || minMilli > planned) {
      throw new DomainError("BAD_MIN_COMPLETION", "minCompletionM3 必须为正且不大于 plannedM3");
    }

    // 1) 现场含水：未开始安排可因墒情记录调整，新安排在高墒情且观测新鲜时阻断
    const obs = latestObservationForPlot(s, plot.id, atMs);
    const threshold = Number(s.config.moisturePausePct ?? 72);
    const freshHours = Number(s.config.moistureFreshHours ?? 36);
    if (obs && Number(obs.moisturePct) >= threshold) {
      const ageH = hoursBetween(parseTime(obs.at), atMs);
      if (ageH <= freshHours) {
        throw new DomainError(
          "MOISTURE_PAUSE",
          `地块 ${plot.id} 最新墒情 ${obs.moisturePct}%（${obs.at}，来源 ${obs.source ?? "field"}）已达暂停阈值 ${threshold}%，不得新开灌溉安排；可改期或调减既有未开始安排`,
          { observationId: obs.id, moisturePct: obs.moisturePct, threshold },
        );
      }
    }

    // 2) 本地可判定的急停边界
    const estop = activeEstopForValve(s, valve, atMs);
    if (estop) {
      throw new DomainError("EMERGENCY_STOP_ACTIVE", `急停边界 ${estop.id} 生效中（${estop.reason}），禁止为阀门 ${valve.id} 创建安排`, { estopId: estop.id });
    }

    // 3) 共享泵站：未解除冲突 -> 限制后续安排
    if (station) {
      const restriction = stationRestriction(s, station.id);
      if (restriction.restricted) {
        throw new DomainError(
          "PUMP_CONFLICT_RESTRICTION",
          `泵站 ${station.name ?? station.id} 存在未缓解的超能力冲突（${restriction.conflicts.join("、")}）；冲突来源已保留，后续安排被限制，需调度员核对并缓解后再办理`,
          { conflicts: restriction.conflicts },
        );
      }

      // 4) 能力投影：所有已登记安排（含离线已下发）共享同一泵站，后台不把未确认余量当独占
      const rateM3h = Number(input.flowRateM3h ?? valve.flowRateM3h);
      if (!Number.isFinite(rateM3h) || rateM3h <= 0) {
        throw new DomainError("BAD_RATE", `阀门 ${valve.id} 缺少有效 flowRateM3h 配置`);
      }
      const proj = projectStationLoad(s, station.id, {
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        rateM3h,
        arrangementId: input.id ?? "(new)",
      });
      const cap = effectiveCapacityMilli(s, station.id, atMs);
      if (proj.peakMilliPerHour > cap + 1) {
        throw new DomainError(
          "PUMP_CAPACITY_EXCEEDED",
          `安排窗口内泵站峰值需求 ${fmtRate(proj.peakMilliPerHour)} 超过 ${new Date(atMs).toISOString()} 生效能力 ${fmtRate(cap)}；峰值竞争：${proj.peakSources.map((x) => `${x.arrangementId}(${fmtRate(x.rateMilliPerHour)})`).join("、")}`,
          { peakMilliPerHour: proj.peakMilliPerHour, capacityMilliPerHour: cap, sources: proj.peakSources },
        );
      }
    }

    // 5) 额度占用（已用 + 各安排在预留）
    const ledger = ent.ledger;
    const available = ledger.quotaMilli - ledger.usedMilli - ledger.reservedMilli;
    if (available < planned) {
      throw new DomainError(
        "QUOTA_INSUFFICIENT",
        `额度 ${ent.id} 可用 ${(available / 1000).toFixed(3)} m³ 不足本次预留 ${(planned / 1000).toFixed(3)} m³（配额 ${(ledger.quotaMilli / 1000).toFixed(3)}，已用 ${(ledger.usedMilli / 1000).toFixed(3)}，在预留 ${(ledger.reservedMilli / 1000).toFixed(3)}）`,
        { availableMilli: available, requestedMilli: planned, ledger },
      );
    }

    s.counters.arrangement += 1;
    const id = input.id ?? `ARR-${String(s.counters.arrangement).padStart(3, "0")}`;
    if (s.arrangements[id]) throw new DomainError("ARRANGEMENT_EXISTS", `安排 id 已存在：${id}`);

    const online = gw.online !== false;
    const arr = {
      id,
      seasonId: s.season?.id ?? null,
      farmerId,
      plotId: plot.id,
      valveId: valve.id,
      gatewayId: valve.gatewayId,
      pumpStationId: stationId,
      entitlementId: ent.id,
      commandId: `CMD-${id}`,
      plannedM3: input.plannedM3,
      minCompletionM3: input.minCompletionM3 ?? input.plannedM3,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      status: online ? "dispatched" : "queued",
      createdAt: atIso,
      createdBy: input.actor ?? "dispatcher",
      dispatch: { state: online ? "dispatched" : "queued", at: atIso, deliveredAt: online ? atIso : null },
      revokeDelivery: null,
      source: input.source ?? "runtime",
      note: input.note ?? null,
    };
    s.arrangements[id] = arr;
    this.log("arrangement.create", {
      id, farmerId, plotId: plot.id, valveId: valve.id, entitlementId: ent.id,
      plannedM3: input.plannedM3, minCompletionM3: arr.minCompletionM3, status: arr.status,
    }, atIso);
    this.reconcile();
    return arr;
  }

  _mustArrangement(id) {
    const arr = this.state.arrangements[id];
    if (!arr) throw new DomainError("ARRANGEMENT_NOT_FOUND", `未知安排：${id}`);
    return arr;
  }

  cancelArrangement(id, { reason = "dispatcher-cancel", at, actor = "dispatcher" } = {}) {
    const s = this.state;
    this.reconcile();
    const arr = this._mustArrangement(id);
    const d = arr.derived;
    if (d?.started || (d?.usedMilli ?? 0) > 0) {
      throw new DomainError(
        "STARTED_IRRIGATION_PROTECTED",
        `安排 ${id} 已经开始（${d?.startedAtIso ?? "已有执行事实"}）；已开始灌溉须保留最低完成水量，不能直接取消。安全停止请使用紧急停泵边界。`,
        { derived: d },
      );
    }
    const atIso = iso(this.nowMs(at));
    arr.status = "canceled";
    arr.canceledAt = atIso;
    arr.cancelReason = reason;
    const gw = s.gateways[arr.gatewayId];
    arr.revokeDelivery = gw?.online === false ? "pending" : "delivered";
    this.log("arrangement.cancel", { id, reason, revokeDelivery: arr.revokeDelivery, actor }, atIso);
    this.reconcile();
    return arr;
  }

  adjustArrangement(id, { plannedM3, minCompletionM3, at, reason } = {}) {
    const s = this.state;
    this.reconcile();
    const arr = this._mustArrangement(id);
    const d = arr.derived;
    const newPlan = q(plannedM3);
    if (newPlan === null || newPlan <= 0) throw new DomainError("BAD_PLANNED", "plannedM3 必须是正数");
    const currentMin = q(arr.minCompletionM3) ?? newPlan;
    const hasExplicitMin = minCompletionM3 !== undefined && minCompletionM3 !== null;
    const newMin = hasExplicitMin ? q(minCompletionM3) : currentMin;
    if (newMin === null || newMin <= 0) throw new DomainError("BAD_MIN_COMPLETION", "最低完成水量必须为正数");
    if (hasExplicitMin && newMin > newPlan) throw new DomainError("BAD_MIN_COMPLETION", "最低完成水量不能大于计划水量");

    if (d?.started) {
      // 已开始灌溉：调整后计划仍须覆盖最低可完成水量，且不能低于已确认用水（事实不可改写）
      if (newPlan < currentMin) {
        throw new DomainError(
          "MIN_COMPLETION_PROTECTED",
          `安排 ${id} 已开始，调整后计划 ${(newPlan / 1000).toFixed(3)} m³ 低于必须保留的最低完成水量 ${(currentMin / 1000).toFixed(3)} m³，系统拒绝调整`,
          { newPlanMilli: newPlan, minCompletionMilli: currentMin, usedMilli: d.usedMilli },
        );
      }
      if (newPlan < d.usedMilli) {
        throw new DomainError(
          "PLAN_BELOW_USED",
          `安排 ${id} 已确认用水 ${(d.usedMilli / 1000).toFixed(3)} m³，不能把计划调到已用量以下（历史事实不可改写）`,
        );
      }
    }
    // 尚未开始的安排可因泵站能力/墒情自由调整；若新计划低于原最低值，
    // 最低完成水量随新计划收敛（保护规则只对“已经开始”的灌溉强制）。
    const clampMinToPlan = !d?.started && newMin > newPlan;
    const effectiveMin = clampMinToPlan ? newPlan : newMin;

    const ent = s.entitlements[arr.entitlementId];
    if (ent) {
      const otherReserved = Math.max(0, (ent.ledger?.reservedMilli ?? 0) - (d?.reservedMilli ?? 0));
      const available = (ent.ledger?.quotaMilli ?? 0) - (ent.ledger?.usedMilli ?? 0) - otherReserved;
      if (available < newPlan) {
        throw new DomainError("QUOTA_INSUFFICIENT", `调整后额度占用不足：可用 ${(available / 1000).toFixed(3)}，需要 ${(newPlan / 1000).toFixed(3)}`);
      }
    }

    // 能力投影（用新计划/原窗口与速率，排除本安排旧投影）
    const valve = s.valves[arr.valveId];
    const stationId = arr.pumpStationId ?? s.gateways[arr.gatewayId]?.pumpStationId;
    if (stationId && valve) {
      const proj = projectStationLoad(
        s,
        stationId,
        { windowStart: arr.windowStart, windowEnd: arr.windowEnd, rateM3h: Number(valve.flowRateM3h), arrangementId: arr.id },
        arr.id,
      );
      const cap = effectiveCapacityMilli(s, stationId, this.nowMs(at));
      if (proj.peakMilliPerHour > cap + 1) {
        throw new DomainError("PUMP_CAPACITY_EXCEEDED", `调整后窗口峰值 ${fmtRate(proj.peakMilliPerHour)} 超过泵站能力 ${fmtRate(cap)}`);
      }
    }

    const oldPlan = arr.plannedM3;
    const oldMin = arr.minCompletionM3;
    arr.plannedM3 = plannedM3;
    arr.minCompletionM3 = mq(effectiveMin);
    arr.adjustments = arr.adjustments ?? [];
    arr.adjustments.push({
      at: iso(this.nowMs(at)),
      from: oldPlan,
      to: plannedM3,
      minFrom: oldMin,
      minTo: arr.minCompletionM3,
      reason: reason ?? null,
    });
    this.log("arrangement.adjust", { id, from: oldPlan, to: plannedM3, reason, started: Boolean(d?.started) }, iso(this.nowMs(at)));
    this.reconcile();
    return arr;
  }

  completeArrangement(id, { at, note, actor = "dispatcher" } = {}) {
    const arr = this._mustArrangement(id);
    const atIso = iso(this.nowMs(at));
    arr.status = "completed";
    arr.completedAt = atIso;
    arr.completionNote = note ?? null;
    this.log("arrangement.complete", { id, actor, note }, atIso);
    this.reconcile();
    return arr;
  }

  /* ---------------- 地块转交 ---------------- */

  transferPlot(input) {
    const s = this.state;
    this.reconcile();
    const plot = s.plots[input.plotId];
    if (!plot) throw new DomainError("PLOT_NOT_FOUND", `未知地块：${input.plotId}`);
    const toFarmer = s.farmers[input.toFarmerId];
    if (!toFarmer) throw new DomainError("FARMER_NOT_FOUND", `转入农户不存在：${input.toFarmerId}`);
    const atMs = this.nowMs(input.at);
    const atIso = iso(atMs);
    const fromFarmerId = input.fromFarmerId ?? plot.holderFarmerId;
    if (fromFarmerId !== plot.holderFarmerId) {
      throw new DomainError("TRANSFER_HOLDER_MISMATCH", `地块 ${plot.id} 当前持有人为 ${plot.holderFarmerId}，与转出方 ${fromFarmerId} 不一致`);
    }
    if (input.toFarmerId === fromFarmerId) throw new DomainError("TRANSFER_SAME_FARMER", "转出与转入农户不能相同");

    let entitlement = null;
    if (input.entitlementId) {
      entitlement = s.entitlements[input.entitlementId];
      if (!entitlement) throw new DomainError("ENTITLEMENT_NOT_FOUND", `指定额度不存在：${input.entitlementId}`);
      if (entitlement.farmerId !== input.toFarmerId || entitlement.plotId !== plot.id) {
        throw new DomainError("ENTITLEMENT_SCOPE_MISMATCH", "转交所用额度必须属于转入农户且对应当前地块");
      }
    } else {
      entitlement = entitlementFor(s, input.toFarmerId, plot.id, atMs);
    }

    s.counters.transfer += 1;
    const trfId = input.id ?? `TRF-${String(s.counters.transfer).padStart(3, "0")}`;
    if (s.transfers.some((t) => t.id === trfId)) {
      // 资料包重放幂等
      return s.transfers.find((t) => t.id === trfId);
    }
    const transfer = {
      id: trfId,
      plotId: plot.id,
      plotName: plot.name,
      fromFarmerId,
      fromFarmerName: s.farmers[fromFarmerId]?.name ?? fromFarmerId,
      toFarmerId: input.toFarmerId,
      toFarmerName: toFarmer.name,
      at: atIso,
      reason: input.reason ?? "plot-ownership-transfer",
      entitlementId: entitlement?.id ?? null,
      hasNewEntitlement: Boolean(entitlement),
      source: input._fromPack ? "pack" : "dispatcher",
    };
    s.transfers.push(transfer);
    plot.holderFarmerId = input.toFarmerId;
    plot.transferEpoch = (plot.transferEpoch ?? 0) + 1;

    const revoked = [];
    const protectedStarted = [];
    const quarantined = [];
    for (const arr of Object.values(s.arrangements)) {
      if (arr.plotId !== plot.id || arr.farmerId !== fromFarmerId) continue;
      const d = arr.derived ?? {};
      if (d.started || (d.usedMilli ?? 0) > 0) {
        // 已开始的灌溉保留完成事实与最低水量保护，仍记在原农户名下
        arr.transferProtected = true;
        arr.transferId = trfId;
        protectedStarted.push(arr.id);
        this.log("transfer.started-protected", { arrangementId: arr.id, transferId: trfId, usedMilli: d.usedMilli }, atIso);
      } else {
        arr.status = "revoked";
        arr.revokeReason = `plot_transfer:${trfId}`;
        arr.revokedAt = atIso;
        arr.transferId = trfId;
        const gw = s.gateways[arr.gatewayId];
        arr.revokeDelivery = gw?.online === false ? "pending" : "delivered";
        const q = {
          id: `Q-${arr.id}`,
          arrangementId: arr.id,
          commandId: arr.commandId,
          plotId: plot.id,
          valveId: arr.valveId,
          gatewayId: arr.gatewayId,
          oldFarmerId: fromFarmerId,
          newFarmerId: input.toFarmerId,
          transferId: trfId,
          at: atIso,
          delivery: arr.revokeDelivery,
          reason: "plot-ownership-transfer",
        };
        s.quarantine.push(q);
        quarantined.push(q);
        revoked.push(arr.id);
        this.log("transfer.command-revoked", { arrangementId: arr.id, transferId: trfId, delivery: arr.revokeDelivery }, atIso);
      }
    }

    for (const ent of Object.values(s.entitlements)) {
      if (ent.farmerId === fromFarmerId && ent.plotId === plot.id && !ent.closedAtTransfer) {
        ent.closedAtTransfer = atIso;
        ent.transferId = trfId;
      }
    }

    this.log("plot.transfer", {
      transferId: trfId, plotId: plot.id, from: fromFarmerId, to: input.toFarmerId,
      revoked, protectedStarted, entitlementId: entitlement?.id ?? null,
    }, atIso);
    this.reconcile();
    return { transfer, revoked, protectedStarted, quarantined, entitlement };
  }

  /* ---------------- 紧急停泵（本地边界） ---------------- */

  triggerLocalEstop({ gatewayId, at, reason = "现场本地急停按钮", id } = {}) {
    const s = this.state;
    const gw = s.gateways[gatewayId];
    if (!gw) throw new DomainError("GATEWAY_NOT_FOUND", `未知网关：${gatewayId}`);
    const atMs = this.nowMs(at);
    const atIso = iso(atMs);
    s.counters.estop += 1;
    const estopId = id ?? `EST-LOCAL-${gatewayId}`;
    if (!s.estops[estopId]) {
      s.estops[estopId] = {
        id: estopId,
        source: "local-button",
        scope: { kind: "gateway", targetId: gatewayId },
        issuedAt: atIso,
        effectiveAt: atIso,
        reason,
        status: "active",
        factId: null,
        deliveredAt: null,
        liftedAt: null,
        liftNote: null,
      };
      this.log("estop.local-trigger", { id: estopId, gatewayId, reason }, atIso);
    }
    this.reconcile();

    // 本地边界内立即闭合当前开启会话对应的阀门（不依赖网络/后台）
    const openSessions = Object.values(s.sessions ?? {}).filter(
      (sess) => sess.gatewayId === gatewayId && sess.closeMs === null && (sess.openMs ?? 0) <= atMs,
    );
    const records = [
      this.makeEvent({
        messageId: `msg-estop-fact-${estopId}`,
        deviceId: gw.deviceId ?? gatewayId,
        type: "emergency_stop",
        observedAt: atIso,
        receivedAt: atIso,
        payload: { estopId, scope: `gateway:${gatewayId}`, reason, source: "local-button" },
      }),
    ];
    openSessions.forEach((sess, i) => {
      const closeAt = iso(atMs + 1000 * (i + 1));
      records.push(this.makeEvent({
        messageId: `msg-estop-close-${gatewayId}-${sess.valveId}`,
        deviceId: gw.deviceId ?? gatewayId,
        type: "valve_closed",
        observedAt: closeAt,
        receivedAt: closeAt,
        payload: {
          valveId: sess.valveId,
          arrangementId: sess.arrangementId,
          state: "closed",
          reason: "local-emergency-stop",
          source: "local-button",
          estopId,
        },
      }));
    });
    const stats = this.ingest(records);
    return { estop: s.estops[estopId], closedSessions: openSessions.map((x) => x.id), stats };
  }

  liftEstop(estopId, { at, by = "dispatcher", note = "现场确认安全后复位" } = {}) {
    const est = this.state.estops[estopId];
    if (!est) throw new DomainError("ESTOP_NOT_FOUND", `未知急停记录：${estopId}`);
    const atIso = iso(this.nowMs(at));
    est.status = "lifted";
    est.liftedAt = atIso;
    est.liftNote = note;
    this.log("estop.lift", { id: estopId, by, note }, atIso);
    this.reconcile();
    return est;
  }

  issuePolicy(policy) {
    if (!policy?.policyId || !policy?.version || !policy?.kind || !policy.issuedAt) {
      throw new DomainError("BAD_POLICY", "策略必须包含 policyId、version、kind、issuedAt");
    }
    const result = this.ingestPolicyRecords([policy]);
    if (policy.kind === "emergency_stop") this.reconcile();
    return result;
  }

  /* ---------------- 冲突与待确认处置 ---------------- */

  resolveConflict(conflictId, { note, action = "mitigated", by = "dispatcher", at } = {}) {
    const c = this.state.conflicts[conflictId];
    if (!c) throw new DomainError("CONFLICT_NOT_FOUND", `未知冲突：${conflictId}`);
    if (!note) throw new DomainError("NOTE_REQUIRED", "缓解冲突必须填写处置说明（如何限制/改期后续安排）");
    const atIso = iso(this.nowMs(at));
    c.status = "mitigated";
    c.mitigation = { at: atIso, by, action, note };
    this.log("conflict.resolve", { id: conflictId, action, note, by }, atIso);
    this.reconcile();
    return c;
  }

  resolvePending(pendingId, { note, by = "dispatcher", at } = {}) {
    if (!note) throw new DomainError("NOTE_REQUIRED", "确认现场事实必须填写核对结论");
    const atIso = iso(this.nowMs(at));
    this.state.pendingResolutions[pendingId] = { at: atIso, by, note };
    this.log("pending.resolve", { id: pendingId, by, note }, atIso);
    this.reconcile();
    return this.state.pendingItems[pendingId] ?? null;
  }
}
