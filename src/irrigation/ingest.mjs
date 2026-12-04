import { parseTime, pick, q } from "./units.mjs";

/**
 * 设备事件接入层。
 *
 * 输入遵循 docs/message-contract.md：eventId 是接收记录，messageId 是设备原始消息；
 * 同一 messageId 可被不同链路重复转发。这里只做：
 *   1. 接收记录去重（eventId 重放直接忽略）；
 *   2. 原始消息合并（messageId 相同 -> 一条 canonical Fact，保留全部接收凭据）；
 *   3. 字段抽取与时间解析；
 * 业务判定（计量代际、会话、对账）在 reconcile.mjs 中按 observedAt 重算，
 * 因此乱序、迟到、跨日都不会破坏结果。
 */

export const FACT_KINDS = {
  SCHEDULE: "schedule",
  VALVE: "valve",
  FLOW: "flow",
  METER_REPLACED: "meter_replaced",
  CONNECTION: "connection",
  ESTOP: "estop",
  OBSERVATION: "observation",
  TRANSFER: "transfer",
  RECEIPT: "receipt",
  OTHER: "other",
};

function resolveKind(type, payload) {
  switch (type) {
    case "schedule_reserved":
      return FACT_KINDS.SCHEDULE;
    case "valve_opened":
    case "valve_closed":
      return FACT_KINDS.VALVE;
    case "valve_event":
      return FACT_KINDS.VALVE;
    case "flow_increment":
      return FACT_KINDS.FLOW;
    case "meter_replaced":
      return FACT_KINDS.METER_REPLACED;
    case "gateway_reconnected":
    case "gateway_disconnected":
      return FACT_KINDS.CONNECTION;
    case "emergency_stop":
    case "estop_triggered":
    case "estop_lifted":
    case "estop_reset":
      return FACT_KINDS.ESTOP;
    case "soil_observation":
      return FACT_KINDS.OBSERVATION;
    case "plot_transferred":
    case "transfer":
      return FACT_KINDS.TRANSFER;
    case "command_receipt":
    case "execution_receipt":
      return FACT_KINDS.RECEIPT;
    default:
      if (payload && (payload.state === "open" || payload.state === "closed")) return FACT_KINDS.VALVE;
      return FACT_KINDS.OTHER;
  }
}

function valveStateFrom(type, payload) {
  if (type === "valve_opened") return "open";
  if (type === "valve_closed") return "closed";
  if (type === "valve_event") return payload?.state === "open" || payload?.state === "closed" ? payload.state : null;
  if (type === "emergency_stop" || type === "estop_triggered") {
    // 急停事实本身不直接声明某个阀门，但 reconcile 会据此生成/解释关闭。
    return null;
  }
  return payload?.state === "open" || payload?.state === "closed" ? payload.state : null;
}

/**
 * 把一条原始接收记录规范化为 Fact 片段。不做跨记录合并。
 */
export function normalizeRecord(record) {
  const payload = record.payload ?? {};
  const observedMs = parseTime(record.observedAt);
  const receivedMs = parseTime(record.receivedAt);
  const kind = resolveKind(record.type, payload);

  const fact = {
    factId: `MSG:${record.messageId ?? record.eventId}`,
    messageId: record.messageId ?? null,
    eventIds: [record.eventId],
    receipts: [
      {
        eventId: record.eventId,
        receivedAt: record.receivedAt ?? null,
        receivedMs,
        forwardedBy: payload.forwardedBy ?? null,
      },
    ],
    deviceId: record.deviceId,
    type: record.type,
    kind,
    sequence: Number.isFinite(Number(record.sequence)) ? Number(record.sequence) : null,
    observedMs,
    observedIso: observedMs === null ? record.observedAt : new Date(observedMs).toISOString(),
    receivedMs,
    receivedIso: receivedMs === null ? record.receivedAt ?? null : new Date(receivedMs).toISOString(),
    payload,
    // 抽取字段
    valveId: pick(payload, "valveId", "valveRef", "valve"),
    meterId: pick(payload, "meterId", "meterRef", "meter"),
    arrangementId: pick(payload, "arrangementId", "scheduleId", "planId", "arrangement"),
    commandId: pick(payload, "commandId", "cmdId"),
    generationLabel: pick(payload, "meterGeneration", "generation", "newGeneration"),
    state: valveStateFrom(record.type, payload),
    reason: pick(payload, "reason"),
    source: pick(payload, "source") ?? "device",
    result: pick(payload, "result"),
    estopId: pick(payload, "estopId"),
    rawValue: payload.value !== undefined ? payload.value : null,
    unit: payload.unit ?? null,
    amountMilli: null,
    readingMilli: null,
    hasAmount: false,
    inferred: {},
  };

  // 流量数值：优先显式增量；累计读数单独存放。
  if (kind === FACT_KINDS.FLOW) {
    const delta = q(pick(payload, "deltaM3", "amountM3", "delta", "volumeM3", "flowM3"));
    if (delta !== null) {
      fact.amountMilli = delta;
      fact.hasAmount = true;
    }
    const reading = q(pick(payload, "readingM3", "cumulativeM3", "counterM3", "totalM3"));
    if (reading !== null) fact.readingMilli = reading;
    // 契约样例里 valve/flow 可能只给 value+unit=synthetic，不能当真实水量。
    if (!fact.hasAmount && fact.readingMilli === null && payload.unit !== "synthetic") {
      const v = q(payload.value);
      if (v !== null && (payload.unit === "m3" || payload.unit === "m³" || payload.unit === "cubic_meter")) {
        fact.amountMilli = v;
        fact.hasAmount = true;
      }
    }
  }

  return fact;
}

/**
 * 把一批原始记录合并进运行时状态。返回接入统计。
 * 同一 eventId 的重放整条忽略；同一 messageId 的新接收记录合并为同一 Fact。
 */
export function ingestRecords(state, records) {
  const stats = {
    receivedRecords: records.length,
    replayRecords: 0,
    mergedForwardReceipts: 0,
    newMessages: 0,
    factsAfter: Object.keys(state.facts).length,
  };

  if (!state.receiptEventIds) state.receiptEventIds = {};
  if (!state.facts) state.facts = {};
  if (!state.factOrder) state.factOrder = [];

  for (const record of records) {
    if (!record || !record.eventId) continue;
    if (state.receiptEventIds[record.eventId]) {
      stats.replayRecords += 1;
      continue;
    }
    state.receiptEventIds[record.eventId] = true;

    const normalized = normalizeRecord(record);
    const existing = state.facts[normalized.factId];
    if (existing) {
      // 同一设备原始消息的重复转发：保留全部接收凭据，补齐缺失字段。
      existing.eventIds.push(record.eventId);
      existing.receipts.push(...normalized.receipts);
      stats.mergedForwardReceipts += 1;
      mergePayload(existing, normalized);
    } else {
      state.facts[normalized.factId] = normalized;
      state.factOrder.push(normalized.factId);
      stats.newMessages += 1;
    }
  }
  stats.factsAfter = state.factOrder.length;
  return stats;
}

function mergePayload(target, incoming) {
  for (const key of ["valveId", "meterId", "arrangementId", "commandId", "generationLabel", "state", "reason", "result", "estopId"]) {
    if ((target[key] === undefined || target[key] === null) && incoming[key] !== undefined && incoming[key] !== null) {
      target[key] = incoming[key];
    }
  }
  if (!target.hasAmount && incoming.hasAmount) {
    target.amountMilli = incoming.amountMilli;
    target.hasAmount = true;
  }
  if (target.readingMilli === null && incoming.readingMilli !== null) target.readingMilli = incoming.readingMilli;
  if (target.source === "device" && incoming.source !== "device") target.source = incoming.source;
  // 保留信息更丰富的 payload 作为原始字段快照
  if (Object.keys(incoming.payload).length > Object.keys(target.payload ?? {}).length) {
    target.payload = { ...incoming.payload, ...target.payload };
  }
}

/**
 * 策略资料接入。策略以 policyId+version 标识；同版本重复投递幂等。
 */
export function ingestPolicies(state, policies) {
  if (!Array.isArray(policies)) return { added: 0, duplicated: 0 };
  if (!state.policies) state.policies = [];
  const known = new Set(state.policies.map((p) => `${p.policyId}@${p.version}`));
  let added = 0;
  let duplicated = 0;
  for (const p of policies) {
    const key = `${p.policyId}@${p.version}`;
    if (known.has(key)) {
      duplicated += 1;
      continue;
    }
    known.add(key);
    state.policies.push({ ...p, ingestedAt: new Date().toISOString() });
    added += 1;
  }
  state.policies.sort((a, b) => (parseTime(a.issuedAt) ?? 0) - (parseTime(b.issuedAt) ?? 0));
  return { added, duplicated };
}

/** 仅用于资料核对脚本：不进入运行时的去重统计。 */
export function summarizeRawContract(events) {
  const messageIds = new Set();
  const eventIds = new Set();
  let duplicateReceipts = 0;
  for (const e of events) {
    if (eventIds.has(e.eventId)) duplicateReceipts += 1;
    eventIds.add(e.eventId);
    messageIds.add(e.messageId ?? e.eventId);
  }
  return {
    receivedRecords: events.length,
    uniqueEventIds: eventIds.size,
    uniqueMessages: messageIds.size,
    duplicateForwardRecords: events.length - messageIds.size,
    meterReplacements: events.filter((e) => e.type === "meter_replaced").length,
    reconnects: events.filter((e) => e.type === "gateway_reconnected").length,
    flowWithoutAmount: events.filter((e) => e.type === "flow_increment" && (e.payload?.deltaM3 === undefined && e.payload?.amountM3 === undefined && e.payload?.readingM3 === undefined)).length,
  };
}
