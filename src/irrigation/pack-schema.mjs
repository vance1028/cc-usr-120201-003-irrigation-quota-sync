import fs from "node:fs";
import { parseTime } from "./units.mjs";

/**
 * 运营资料包（irrigation-pack/v1）的加载与结构校验。
 * 资料包描述：合作社、农户、地块、阀门/网关、泵站、额度、墒情、
 * 转交记录、安排、策略与设备事件。调度员可用任意一份同构资料运行同一项目。
 */

export const PACK_FORMAT = "irrigation-pack/v1";

export function readPackFile(path) {
  const text = fs.readFileSync(path, "utf8");
  return JSON.parse(text);
}

export function loadPackFile(path) {
  const pack = readPackFile(path);
  const errors = validatePack(pack);
  if (errors.length) {
    const err = new Error(`资料包结构校验失败：${path}\n - ${errors.join("\n - ")}`);
    err.validationErrors = errors;
    throw err;
  }
  return pack;
}

function requireArray(errors, value, label) {
  if (!Array.isArray(value)) errors.push(`${label} 必须是数组`);
}

function requireTime(errors, value, label) {
  if (value !== undefined && parseTime(value) === null) {
    errors.push(`${label} 时间无效：${String(value)}`);
  }
}

export function validatePack(pack) {
  const errors = [];
  if (!pack || typeof pack !== "object") {
    return ["资料包必须是 JSON 对象"];
  }
  for (const key of ["format", "scenarioId", "coop", "season", "farmers", "plots", "gateways", "pumpStations", "entitlements"]) {
    if (!(key in pack)) errors.push(`缺少顶层字段：${key}`);
  }
  if (pack.format && pack.format !== PACK_FORMAT) {
    errors.push(`format 必须是 ${PACK_FORMAT}（收到 ${pack.format}）`);
  }

  if (pack.coop && (!pack.coop.id || !pack.coop.name)) errors.push("coop 必须包含 id 和 name");
  if (pack.season && (!pack.season.id || !pack.season.name)) errors.push("season 必须包含 id 和 name");

  const farmerIds = new Set();
  requireArray(errors, pack.farmers, "farmers");
  for (const f of pack.farmers ?? []) {
    if (!f.id || !f.name) errors.push("farmers 每项必须包含 id 和 name");
    if (farmerIds.has(f.id)) errors.push(`农户 id 重复：${f.id}`);
    farmerIds.add(f.id);
  }

  const plotIds = new Set();
  const valveIds = new Set();
  const meterIds = new Set();
  requireArray(errors, pack.plots, "plots");
  for (const p of pack.plots ?? []) {
    if (!p.id || !p.name) errors.push("plots 每项必须包含 id 和 name");
    if (plotIds.has(p.id)) errors.push(`地块 id 重复：${p.id}`);
    plotIds.add(p.id);
    if (p.farmerId && !farmerIds.has(p.farmerId)) {
      errors.push(`地块 ${p.id} 引用未知农户：${p.farmerId}`);
    }
    for (const v of p.valves ?? []) {
      if (!v.id) errors.push(`地块 ${p.id} 的阀门缺少 id`);
      if (valveIds.has(v.id)) errors.push(`阀门 id 重复：${v.id}`);
      valveIds.add(v.id);
      if (v.meterId) meterIds.add(v.meterId);
      if (v.flowRateM3h !== undefined && !(Number.isFinite(Number(v.flowRateM3h)) && Number(v.flowRateM3h) > 0)) {
        errors.push(`阀门 ${v.id} 的 flowRateM3h 必须是正数`);
      }
    }
  }

  const gatewayIds = new Set();
  requireArray(errors, pack.gateways, "gateways");
  for (const g of pack.gateways ?? []) {
    if (!g.id) errors.push("gateways 每项必须包含 id");
    if (gatewayIds.has(g.id)) errors.push(`网关 id 重复：${g.id}`);
    gatewayIds.add(g.id);
    if (g.deviceId) gatewayIds.add(`device:${g.deviceId}`);
  }
  // 阀门引用的网关必须存在
  for (const p of pack.plots ?? []) {
    for (const v of p.valves ?? []) {
      if (v.gatewayId && !gatewayIds.has(v.gatewayId)) {
        errors.push(`阀门 ${v.id} 引用未知网关：${v.gatewayId}`);
      }
    }
  }

  const stationIds = new Set();
  requireArray(errors, pack.pumpStations, "pumpStations");
  for (const s of pack.pumpStations ?? []) {
    if (!s.id) errors.push("pumpStations 每项必须包含 id");
    if (stationIds.has(s.id)) errors.push(`泵站 id 重复：${s.id}`);
    stationIds.add(s.id);
    if (!(Number(s.capacityM3PerHour) > 0)) errors.push(`泵站 ${s.id} 的 capacityM3PerHour 必须是正数`);
    for (const gid of s.gatewayIds ?? []) {
      if (!gatewayIds.has(gid)) errors.push(`泵站 ${s.id} 引用未知网关：${gid}`);
    }
  }
  for (const p of pack.plots ?? []) {
    for (const v of p.valves ?? []) {
      const g = (pack.gateways ?? []).find((x) => x.id === v.gatewayId);
      if (g && g.pumpStationId && !stationIds.has(g.pumpStationId)) {
        errors.push(`阀门 ${v.id} 所属网关引用未知泵站：${g.pumpStationId}`);
      }
    }
  }

  const entIds = new Set();
  requireArray(errors, pack.entitlements, "entitlements");
  for (const e of pack.entitlements ?? []) {
    if (!e.id) errors.push("entitlements 每项必须包含 id");
    if (entIds.has(e.id)) errors.push(`额度 id 重复：${e.id}`);
    entIds.add(e.id);
    if (!farmerIds.has(e.farmerId)) errors.push(`额度 ${e.id} 引用未知农户：${e.farmerId}`);
    if (!plotIds.has(e.plotId)) errors.push(`额度 ${e.id} 引用未知地块：${e.plotId}`);
    if (!(Number(e.quotaM3) >= 0)) errors.push(`额度 ${e.id} 的 quotaM3 必须是非负数`);
    requireTime(errors, e.validFrom, `额度 ${e.id} validFrom`);
    requireTime(errors, e.validTo, `额度 ${e.id} validTo`);
  }

  for (const key of ["soilObservations", "transfers", "arrangements", "policies", "events", "groups"]) {
    if (key in pack) requireArray(errors, pack[key], key);
  }

  for (const o of pack.soilObservations ?? []) {
    if (!plotIds.has(o.plotId)) errors.push(`墒情观测引用未知地块：${o.plotId}`);
    if (!Number.isFinite(Number(o.moisturePct))) errors.push(`墒情观测 ${o.id ?? ""} 缺少 moisturePct`);
    requireTime(errors, o.at, `墒情观测 ${o.id ?? o.plotId}`);
  }

  for (const t of pack.transfers ?? []) {
    if (!plotIds.has(t.plotId)) errors.push(`转交记录引用未知地块：${t.plotId}`);
    if (!farmerIds.has(t.fromFarmerId) || !farmerIds.has(t.toFarmerId)) {
      errors.push(`转交记录 ${t.id ?? ""} 的转出/转入农户未知`);
    }
    requireTime(errors, t.at, `转交记录 ${t.id ?? t.plotId}`);
  }

  for (const a of pack.arrangements ?? []) {
    if (!a.id) errors.push("arrangements 每项必须包含 id");
    if (!farmerIds.has(a.farmerId)) errors.push(`安排 ${a.id} 引用未知农户：${a.farmerId}`);
    if (!plotIds.has(a.plotId)) errors.push(`安排 ${a.id} 引用未知地块：${a.plotId}`);
    if (a.valveId && !valveIds.has(a.valveId)) errors.push(`安排 ${a.id} 引用未知阀门：${a.valveId}`);
    if (a.entitlementId && !entIds.has(a.entitlementId)) errors.push(`安排 ${a.id} 引用未知额度：${a.entitlementId}`);
    if (!(Number(a.plannedM3) > 0)) errors.push(`安排 ${a.id} 的 plannedM3 必须为正数`);
    requireTime(errors, a.windowStart, `安排 ${a.id} windowStart`);
    requireTime(errors, a.windowEnd, `安排 ${a.id} windowEnd`);
  }

  for (const p of pack.policies ?? []) {
    if (!p.policyId || !p.version || !p.kind) errors.push("策略必须包含 policyId、version、kind");
    requireTime(errors, p.issuedAt, `策略 ${p.policyId ?? "?"} issuedAt`);
  }

  const eventIds = new Set();
  for (const e of pack.events ?? []) {
    if (!e.eventId || !e.deviceId || !e.type || !e.observedAt) {
      errors.push(`事件字段不完整：${e.eventId ?? JSON.stringify(e).slice(0, 60)}`);
      continue;
    }
    if (eventIds.has(e.eventId)) errors.push(`eventId 重复：${e.eventId}`);
    eventIds.add(e.eventId);
    const knownDevice = gatewayIds.has(e.deviceId) || gatewayIds.has(`device:${e.deviceId}`);
    if (!knownDevice) errors.push(`事件 ${e.eventId} 引用未知网关/设备：${e.deviceId}`);
    requireTime(errors, e.observedAt, `事件 ${e.eventId} observedAt`);
    if (e.receivedAt !== undefined) requireTime(errors, e.receivedAt, `事件 ${e.eventId} receivedAt`);
    if (typeof e.payload !== "object" || e.payload === null || Array.isArray(e.payload)) {
      errors.push(`事件 ${e.eventId} payload 必须是对象`);
    }
  }

  return errors;
}
