import fs from "node:fs";

export function readFixture(path) {
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

export function validateFixture(value) {
  const errors = [];
  for (const key of ["scenarioId", "capturedAt", "devices", "policies", "events"]) {
    if (!(key in value)) errors.push(`缺少顶层字段：${key}`);
  }
  if (!Array.isArray(value.devices)) errors.push("devices 必须是数组");
  if (!Array.isArray(value.policies)) errors.push("policies 必须是数组");
  if (!Array.isArray(value.events)) errors.push("events 必须是数组");
  if (errors.length) return errors;

  const ids = new Set();
  for (const device of value.devices) {
    if (!device.id || !device.kind) errors.push("设备必须包含 id 和 kind");
    if (ids.has(device.id)) errors.push(`设备 id 重复：${device.id}`);
    ids.add(device.id);
  }
  for (const policy of value.policies) {
    if (!policy.policyId || !policy.version || !policy.kind) errors.push("策略必须包含 policyId、version 和 kind");
    if (!Date.parse(policy.issuedAt)) errors.push(`策略时间无效：${policy.policyId ?? "unknown"}`);
  }
  const eventIds = new Set();
  for (const event of value.events) {
    if (!event.eventId || !event.deviceId || !event.type || !event.observedAt) errors.push("事件字段不完整");
    if (eventIds.has(event.eventId)) errors.push(`eventId 重复：${event.eventId}`);
    eventIds.add(event.eventId);
    if (!ids.has(event.deviceId)) errors.push(`事件引用未知设备：${event.deviceId}`);
    if (!Date.parse(event.observedAt) || !Date.parse(event.receivedAt)) errors.push(`事件时间无效：${event.eventId ?? "unknown"}`);
    if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) errors.push(`事件 payload 必须是对象：${event.eventId ?? "unknown"}`);
  }
  return errors;
}
