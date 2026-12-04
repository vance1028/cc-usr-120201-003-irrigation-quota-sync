// 基础工具：时间、定点水量（千分之一立方米）、ID 与错误类型。
// 全项目不依赖第三方包，金额/水量一律用整数毫立方（milli-m3）记账，避免浮点误差。

export const Q_SCALE = 1000;

/** 把 m3 数值转成毫立方整数；非法输入返回 null。 */
export function q(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * Q_SCALE);
}

/** 毫立方 -> m3 数值（最多三位小数）。 */
export function mq(milli) {
  if (milli === null || milli === undefined) return 0;
  return milli / Q_SCALE;
}

/** 报表用的水量文本，去掉多余的零。 */
export function fmtM3(milli) {
  const v = mq(milli);
  const s = v.toFixed(3).replace(/\.?0+$/, "");
  return `${s} m³`;
}

export function fmtRate(milliPerHour) {
  const v = mq(milliPerHour);
  const s = v.toFixed(3).replace(/\.?0+$/, "");
  return `${s} m³/h`;
}

export function qadd(...parts) {
  return parts.reduce((acc, p) => acc + (p ?? 0), 0);
}

export function qmax(a, b) {
  return Math.max(a ?? 0, b ?? 0);
}

export function qmin(a, b) {
  return Math.min(a ?? 0, b ?? 0);
}

export function qnonneg(n) {
  return Math.max(0, n ?? 0);
}

/** 解析 ISO 时间为毫秒时间戳；无效返回 null。 */
export function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

/** 紧凑时间戳，用于生成确定性冲突 ID。 */
export function compactIso(ms) {
  return iso(ms).replace(/[-:.:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function fmtTime(value) {
  const ms = parseTime(value);
  if (ms === null) return String(value ?? "");
  return iso(ms).replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export function hoursBetween(aMs, bMs) {
  return (bMs - aMs) / 3_600_000;
}

let seqCounter = 0;
export function nextId(prefix) {
  seqCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${seqCounter}`;
}

/** 可复现的本地序号（故事/测试用），不依赖随机。 */
export function makeSeq(prefix) {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}-${String(n).padStart(3, "0")}`;
  };
}

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 从对象里按多个候选键取第一个非 undefined/null 的值。 */
export function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}
