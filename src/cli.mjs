#!/usr/bin/env node
// 联合灌区用水办理 CLI：
//   init/run/report/plots/quota/valves/pending/conflicts
//   arrange create|list|cancel|adjust|complete
//   connect|disconnect|observe|grant|transfer|estop|policy
//   resolve-conflict|resolve-pending|event ingest|device valve|device flow|reconcile
// 所有变更命令把运行时状态原子写入 --state（默认 .irrigation/state.json）。
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { loadPackFile } from "./irrigation/pack-schema.mjs";
import { Runtime, saveState, loadState } from "./irrigation/engine.mjs";
import { formatReport, buildReport } from "./irrigation/report.mjs";
import { DomainError, fmtM3, fmtRate, fmtTime } from "./irrigation/units.mjs";

/* ---------------- 参数解析 ---------------- */

function parseArgs(argv) {
  const positional = [];
  const flags = new Map();
  const boolFlags = new Set(["json", "local", "force", "help", "h"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (boolFlags.has(key)) {
        flags.set(key, true);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags.set(key, argv[i + 1]);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const key = arg.slice(1);
      if (boolFlags.has(key)) flags.set(key, true);
      else if (i + 1 < argv.length) {
        flags.set(key, argv[i + 1]);
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const statePath = () => path.resolve(process.cwd(), String(flags.get("state-file") ?? ".irrigation/state.json"));

function loadRuntime() {
  const p = statePath();
  if (!fs.existsSync(p)) {
    throw new DomainError("NO_STATE", `状态文件不存在：${p}。请先运行：node src/cli.mjs init <资料包.json> [--state-file ${p}]`);
  }
  return Runtime.fromState(loadState(p));
}

/** 只读查询可用 --at 指定对账截止时刻（不写回状态）。 */
function clockForQuery(rt) {
  if (flags.get("at")) rt.setClock(String(flags.get("at")));
  return rt;
}

function persist(rt) {
  const p = statePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  saveState(rt.state, p);
}

function outJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function printMaybeJson(text, value) {
  if (flags.get("json")) outJson(value);
  else console.log(text);
}

function requireFlag(name) {
  const v = flags.get(name);
  if (v === undefined || v === true) {
    throw new DomainError("MISSING_FLAG", `缺少必需参数 --${name}`);
  }
  return String(v);
}

/* ---------------- 命令实现 ---------------- */

const commands = {
  async init() {
    const packPath = positional[1];
    if (!packPath) throw new DomainError("USAGE", "用法：init <资料包.json> [--state-file 路径]");
    const pack = loadPackFile(path.resolve(process.cwd(), packPath));
    const rt = Runtime.fromPack(pack);
    persist(rt);
    const r = buildReport(rt);
    console.log(`已初始化运行时：${pack.scenarioId}（${pack.title ?? ""}）`);
    console.log(`状态文件：${statePath()}`);
    console.log(`农户 ${Object.keys(rt.state.farmers).length} 户、地块 ${r.summary.plotsTotal} 块、网关 ${r.summary.gatewaysOnline + r.summary.gatewaysOffline} 台、冲突 ${r.summary.conflictsOpen} 起未解除、待确认 ${r.summary.pendingOpen} 项。`);
    console.log("下一步：node src/cli.mjs report 查看完整查询；或 node src/cli.mjs arrange create ... 办理安排。");
  },

  async run() {
    const packPath = positional[1];
    if (!packPath) throw new DomainError("USAGE", "用法：run <资料包.json> [--json]");
    const pack = loadPackFile(path.resolve(process.cwd(), packPath));
    const rt = Runtime.fromPack(pack);
    if (flags.get("json")) outJson(buildReport(rt));
    else console.log(formatReport(rt));
  },

  async report() {
    const rt = clockForQuery(loadRuntime());
    if (flags.get("json")) outJson(buildReport(rt));
    else console.log(formatReport(rt));
  },

  async clock() {
    const isoAt = positional[1] ?? flags.get("at");
    if (!isoAt) {
      const rt = loadRuntime();
      console.log(`当前模拟时钟：${rt.clockIso}`);
      return;
    }
    const rt = loadRuntime();
    const value = rt.setClock(String(isoAt));
    persist(rt);
    console.log(`模拟时钟已设置为 ${value}`);
  },

  async plots() {
    const rt = clockForQuery(loadRuntime());
    const r = buildReport(rt);
    const only = flags.get("plot") ? String(flags.get("plot")) : null;
    const plots = only ? r.plots.filter((p) => p.plotId === only) : r.plots;
    if (only && plots.length === 0) throw new DomainError("PLOT_NOT_FOUND", `未知地块：${only}`);
    if (flags.get("json")) {
      outJson(plots);
      return;
    }
    for (const p of plots) {
      console.log(`\n■ ${p.plotId} ${p.plotName} —— 【${p.verdict}】（持有人 ${p.holderName ?? p.holderId}）`);
      for (const c of p.checks) console.log(`  [${c.level === "block" ? "阻断" : c.level === "warn" ? "提示" : "事实"}] ${c.message}`);
      for (const pend of p.pending) console.log(`  待确认 ${pend.id} ${pend.code}: ${pend.question}`);
    }
  },

  async quota() {
    const rt = loadRuntime();
    const r = buildReport(rt);
    if (flags.get("json")) return outJson(r.entitlements);
    console.log("额度台账（四态水量，单位 m³）");
    for (const e of r.entitlements) {
      const L = e.ledger;
      console.log(
        `· ${e.id} ${e.farmerName}→${e.plotName} 配额 ${Number(e.quotaM3)}` +
        (e.closedAtTransfer ? " [转交关闭]" : ""),
      );
      if (L) {
        console.log(`    已用 ${fmtM3(L.usedMilli)} 预留 ${fmtM3(L.reservedMilli)} 释放 ${fmtM3(L.releasedMilli)} 无法确认 ${fmtM3(L.unconfirmedMilli)} 可用 ${fmtM3(L.availableMilli)}`);
      }
    }
  },

  async valves() {
    const rt = clockForQuery(loadRuntime());
    const r = buildReport(rt);
    if (flags.get("json")) return outJson(r.valves);
    const map = { aligned: "一致", open_but_should_closed: "上报开启但应关闭✗", closed_but_should_open: "应开启但关闭!", unknown_observation: "无事实?" };
    for (const v of r.valves) {
      console.log(`· ${v.valveId}（${v.plotId}/${v.gatewayId}）应【${v.expectedState === "open" ? "开" : "关"}】(${v.expectedReason})；最后上报【${v.observedState}】${v.observedAt ? `@${fmtTime(v.observedAt)}` : ""} → ${map[v.alignment] ?? v.alignment}`);
    }
  },

  async pending() {
    const rt = clockForQuery(loadRuntime());
    const r = buildReport(rt);
    const items = r.pending;
    if (flags.get("json")) return outJson(items);
    for (const p of items) {
      console.log(`· [${p.status === "open" ? p.severity : "已确认"}] ${p.id} ${p.code} @${fmtTime(p.atIso)}`);
      console.log(`    ${p.question}`);
      if (p.volumeMilli) console.log(`    水量：${fmtM3(p.volumeMilli)}`);
      if (p.resolution) console.log(`    结论：${p.resolution.note}（${p.resolution.by}）`);
    }
  },

  async conflicts() {
    const rt = clockForQuery(loadRuntime());
    const r = buildReport(rt);
    if (flags.get("json")) return outJson(r.conflicts);
    if (r.conflicts.length === 0) return console.log("无泵站能力冲突。");
    for (const c of r.conflicts) {
      console.log(`· ${c.id} [${c.status}] ${c.stationId} ${fmtTime(c.startAt)}~${fmtTime(c.endAt)} 峰值 ${fmtRate(c.peakLoadMilliPerHour)} > 能力 ${fmtRate(c.capacityMilliPerHour)}`);
      for (const src of c.sources) {
        console.log(`    来源 ${src.arrangementId ?? "?"} 农户 ${src.farmerId ?? "?"} 地块 ${src.plotId ?? "?"} 网关 ${src.gatewayId} 阀门 ${src.valveId} ${fmtRate(src.rateMilliPerHour)}`);
      }
      if (c.mitigation) console.log(`    缓解：${c.mitigation.note}`);
    }
  },

  async arrange() {
    const rt = loadRuntime();
    const sub = positional[1];
    if (sub === "list" || !sub) {
      const r = buildReport(rt);
      if (flags.get("json")) return outJson(r.arrangements);
      for (const a of r.arrangements) {
        const d = a.derived ?? {};
        console.log(`· ${a.id} [${a.status}/${d.phase ?? "-"}] ${a.farmerId} ${a.plotId} ${a.valveId} 计划 ${a.plannedM3} 窗口 ${a.windowStart}~${a.windowEnd} 已用 ${fmtM3(d.usedMilli ?? 0)} 释放 ${fmtM3(d.releasedMilli ?? 0)}`);
      }
      return;
    }
    if (sub === "create") {
      const arr = rt.createArrangement({
        id: flags.get("id") ? String(flags.get("id")) : undefined,
        plotId: requireFlag("plot"),
        farmerId: flags.get("farmer") ? String(flags.get("farmer")) : undefined,
        entitlementId: flags.get("entitlement") ? String(flags.get("entitlement")) : undefined,
        valveId: flags.get("valve") ? String(flags.get("valve")) : undefined,
        plannedM3: Number(requireFlag("planned")),
        minCompletionM3: flags.get("min") ? Number(flags.get("min")) : undefined,
        windowStart: requireFlag("start"),
        windowEnd: requireFlag("end"),
        at: flags.get("at") ? String(flags.get("at")) : undefined,
        actor: flags.get("actor") ? String(flags.get("actor")) : "cli-dispatcher",
        note: flags.get("note") ? String(flags.get("note")) : undefined,
      });
      persist(rt);
      console.log(`安排已创建：${arr.id} 状态=${arr.status}；预留 ${arr.plannedM3} m³（最低完成 ${arr.minCompletionM3}）。`);
      return;
    }
    const id = positional[2];
    if (!id) throw new DomainError("USAGE", `arrange ${sub} 需要 <安排id>`);
    if (sub === "cancel") {
      const arr = rt.cancelArrangement(id, {
        reason: flags.get("reason") ? String(flags.get("reason")) : "cli-cancel",
        at: flags.get("at") ? String(flags.get("at")) : undefined,
      });
      persist(rt);
      console.log(`安排 ${id} 已取消，撤销投递=${arr.revokeDelivery}`);
    } else if (sub === "adjust") {
      const arr = rt.adjustArrangement(id, {
        plannedM3: Number(requireFlag("planned")),
        minCompletionM3: flags.get("min") ? Number(flags.get("min")) : undefined,
        at: flags.get("at") ? String(flags.get("at")) : undefined,
        reason: flags.get("reason") ? String(flags.get("reason")) : "cli-adjust",
      });
      persist(rt);
      console.log(`安排 ${id} 已调整为计划 ${arr.plannedM3} m³（最低 ${arr.minCompletionM3}）。`);
    } else if (sub === "complete") {
      rt.completeArrangement(id, { at: flags.get("at") ? String(flags.get("at")) : undefined, note: flags.get("note") ? String(flags.get("note")) : "cli-complete" });
      persist(rt);
      console.log(`安排 ${id} 已标记完成。`);
    } else {
      throw new DomainError("USAGE", `未知 arrange 子命令：${sub}（create|list|cancel|adjust|complete）`);
    }
  },

  async connect() {
    // 位置参数形式：connect <gateway> [--at ISO]
    const gatewayId = positional[1] ?? positional[0];
    if (!gatewayId || gatewayId === "connect") throw new DomainError("USAGE", "用法：connect <gatewayId> [--at ISO]");
    const rt = loadRuntime();
    const g = rt.setConnection(gatewayId, true, { at: flags.get("at") ? String(flags.get("at")) : undefined });
    persist(rt);
    console.log(`网关 ${gatewayId} 已恢复连接（online=${g.online}），排队指令已同步。`);
  },

  async disconnect() {
    const gatewayId = positional[1] ?? positional[0];
    if (!gatewayId || gatewayId === "disconnect") throw new DomainError("USAGE", "用法：disconnect <gatewayId> [--at ISO]");
    const rt = loadRuntime();
    const g = rt.setConnection(gatewayId, false, { at: flags.get("at") ? String(flags.get("at")) : undefined });
    persist(rt);
    console.log(`网关 ${gatewayId} 已模拟断连（online=${g.online}）；本地日程继续执行。`);
  },

  async observe() {
    const rt = loadRuntime();
    const obs = rt.addObservation({
      plotId: requireFlag("plot"),
      moisturePct: Number(requireFlag("moisture")),
      at: flags.get("at") ? String(flags.get("at")) : undefined,
      source: flags.get("source") ? String(flags.get("source")) : "cli-field",
    });
    persist(rt);
    console.log(`墒情观测已录入：${obs.id} 地块 ${obs.plotId} 含水 ${obs.moisturePct}% @${obs.at}`);
  },

  async grant() {
    const rt = loadRuntime();
    const ent = rt.grantEntitlement({
      id: flags.get("id") ? String(flags.get("id")) : undefined,
      farmerId: requireFlag("farmer"),
      plotId: requireFlag("plot"),
      quotaM3: Number(requireFlag("quota")),
      seasonId: flags.get("season") ? String(flags.get("season")) : undefined,
      validFrom: flags.get("from") ? String(flags.get("from")) : undefined,
      validTo: flags.get("to") ? String(flags.get("to")) : undefined,
    });
    persist(rt);
    console.log(`额度已授予：${ent.id} ${ent.farmerId}→${ent.plotId} 配额 ${ent.quotaM3} m³`);
  },

  async transfer() {
    const rt = loadRuntime();
    const result = rt.transferPlot({
      plotId: requireFlag("plot"),
      toFarmerId: requireFlag("to"),
      fromFarmerId: flags.get("from") ? String(flags.get("from")) : undefined,
      entitlementId: flags.get("entitlement") ? String(flags.get("entitlement")) : undefined,
      at: flags.get("at") ? String(flags.get("at")) : undefined,
      reason: flags.get("reason") ? String(flags.get("reason")) : "cli-transfer",
    });
    persist(rt);
    console.log(`转交 ${result.transfer.id} 完成：${result.transfer.fromFarmerId}→${result.transfer.toFarmerId}`);
    console.log(`  撤销并隔离未开始命令：${result.revoked.join("、") || "无"}；已开始保护：${result.protectedStarted.join("、") || "无"}`);
    console.log(`  新额度：${result.entitlement?.id ?? "无（地块将因缺少新农户额度被暂停）"}`);
  },

  async estop() {
    const rt = loadRuntime();
    if (positional[1] === "lift") {
      const id = positional[2];
      if (!id) throw new DomainError("USAGE", "用法：estop lift <estopId> [--note ...]");
      const e = rt.liftEstop(id, {
        at: flags.get("at") ? String(flags.get("at")) : undefined,
        note: flags.get("note") ? String(flags.get("note")) : "cli-reset",
        by: flags.get("by") ? String(flags.get("by")) : "cli-dispatcher",
      });
      persist(rt);
      console.log(`急停 ${id} 已复位（${e.liftedAt}）。`);
      return;
    }
    const gatewayId = requireFlag("gateway");
    const result = rt.triggerLocalEstop({
      gatewayId,
      at: flags.get("at") ? String(flags.get("at")) : undefined,
      reason: flags.get("reason") ? String(flags.get("reason")) : "CLI 模拟本地急停",
      id: flags.get("id") ? String(flags.get("id")) : undefined,
    });
    persist(rt);
    console.log(`本地急停 ${result.estop.id} 已在网关 ${gatewayId} 边界生效；立即闭合会话 ${result.closedSessions.join("、") || "（当时无开启会话）"}；接入事件 ${result.stats.newMessages} 条新消息。`);
  },

  async policy() {
    const rt = loadRuntime();
    const sub = positional[1] === "add" ? "add" : positional[1];
    if (sub !== "add") throw new DomainError("USAGE", "用法：policy add --kind pump_capacity|emergency_stop|water_entitlement --target <id> ...");
    const kind = requireFlag("kind");
    const target = requireFlag("target");
    const at = flags.get("at") ? String(flags.get("at")) : new Date().toISOString();
    const policyId = flags.get("id") ? String(flags.get("id")) : `CLI-POL-${Date.now()}`;
    const version = flags.get("version") ? String(flags.get("version")) : "v1";
    let payload = {};
    if (flags.get("payload-json")) payload = JSON.parse(String(flags.get("payload-json")));
    if (kind === "pump_capacity" && flags.get("limit")) {
      payload = { mode: flags.get("mode") ? String(flags.get("mode")) : "restricted", limit: Number(flags.get("limit")), unit: "m3/h" };
    }
    if (kind === "emergency_stop" && flags.get("reason")) payload = { reason: String(flags.get("reason")) };
    rt.issuePolicy({ policyId, version, kind, issuedAt: at, target, payload });
    persist(rt);
    console.log(`策略已接入：${policyId}@${version} ${kind} target=${target}`);
  },

  async resolve_conflict() {
    const id = positional[1];
    if (!id) throw new DomainError("USAGE", "用法：resolve-conflict <conflictId> --note <处置说明>");
    const rt = loadRuntime();
    const c = rt.resolveConflict(id, {
      note: requireFlag("note"),
      action: flags.get("action") ? String(flags.get("action")) : "mitigated",
      at: flags.get("at") ? String(flags.get("at")) : undefined,
      by: flags.get("by") ? String(flags.get("by")) : "cli-dispatcher",
    });
    persist(rt);
    console.log(`冲突 ${id} 已标记缓解（${c.status}）；来源记录保留，后续安排限制解除。`);
  },

  async resolve_pending() {
    const id = positional[1];
    if (!id) throw new DomainError("USAGE", "用法：resolve-pending <pendingId> --note <现场核对结论>");
    const rt = loadRuntime();
    const item = rt.resolvePending(id, {
      note: requireFlag("note"),
      at: flags.get("at") ? String(flags.get("at")) : undefined,
      by: flags.get("by") ? String(flags.get("by")) : "cli-dispatcher",
    });
    persist(rt);
    console.log(`待确认项 ${id} 已记录结论：${item?.status ?? "resolved"}`);
  },

  async event() {
    const rt = loadRuntime();
    if (positional[1] !== "ingest") throw new DomainError("USAGE", "用法：event ingest <events.json>");
    const file = positional[2];
    if (!file) throw new DomainError("USAGE", "需要事件文件路径");
    const data = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), "utf8"));
    const events = Array.isArray(data) ? data : data.events;
    if (!Array.isArray(events)) throw new DomainError("BAD_EVENTS", "事件文件必须是数组或 {events: [...]}");
    const stats = rt.ingest(events);
    persist(rt);
    console.log(`事件接入完成：接收 ${stats.receivedRecords}，重放忽略 ${stats.replayRecords}，重复转发合并 ${stats.mergedForwardReceipts}，新消息 ${stats.newMessages}。`);
  },

  async device() {
    const rt = loadRuntime();
    const sub = positional[1];
    const at = flags.get("at") ? String(flags.get("at")) : new Date().toISOString();
    if (sub === "valve") {
      const gatewayId = requireFlag("gateway");
      const valveId = requireFlag("valve");
      const state2 = String(requireFlag("state"));
      if (!["open", "closed"].includes(state2)) throw new DomainError("BAD_STATE", "--state 只能是 open|closed");
      const gw = rt.state.gateways[gatewayId];
      if (!gw) throw new DomainError("GATEWAY_NOT_FOUND", `未知网关：${gatewayId}`);
      const rec = rt.makeEvent({
        messageId: `cli-valve-${valveId}-${Date.now()}`,
        deviceId: gw.deviceId ?? gatewayId,
        type: state2 === "open" ? "valve_opened" : "valve_closed",
        observedAt: at,
        payload: {
          valveId,
          state: state2,
          arrangementId: flags.get("arrangement") ? String(flags.get("arrangement")) : undefined,
          reason: flags.get("reason") ? String(flags.get("reason")) : null,
          source: "cli-simulator",
        },
      });
      const stats = rt.ingest([rec]);
      persist(rt);
      const vv = rt.state.valves[valveId];
      console.log(`阀门 ${valveId} 上报 ${state2}（消息 ${rec.messageId}）；接入新消息 ${stats.newMessages}。`);
      if (vv) {
        const view = buildReport(rt).valves.find((x) => x.valveId === valveId);
        console.log(`对账阀位：应【${view?.expectedState === "open" ? "开" : "关"}】/ 最后上报【${view?.observedState}】→ ${view?.alignment}`);
      }
    } else if (sub === "flow") {
      const meterId = requireFlag("meter");
      const gatewayId = flags.get("gateway") ? String(flags.get("gateway")) : null;
      let deviceId = gatewayId ? (rt.state.gateways[gatewayId]?.deviceId ?? gatewayId) : null;
      if (!deviceId) {
        const valve = Object.values(rt.state.valves).find((v) => v.meterId === meterId);
        deviceId = valve ? (rt.state.gateways[valve.gatewayId]?.deviceId ?? valve.gatewayId) : meterId;
      }
      const payload = { meterId };
      if (flags.get("valve")) payload.valveId = String(flags.get("valve"));
      if (flags.get("arrangement")) payload.arrangementId = String(flags.get("arrangement"));
      if (flags.get("generation")) payload.meterGeneration = String(flags.get("generation"));
      if (flags.get("delta")) payload.deltaM3 = Number(flags.get("delta"));
      if (flags.get("reading")) payload.readingM3 = Number(flags.get("reading"));
      if (payload.deltaM3 === undefined && payload.readingM3 === undefined) {
        throw new DomainError("BAD_FLOW", "flow 需要 --delta <m3> 或 --reading <累计m3>");
      }
      const rec = rt.makeEvent({
        messageId: `cli-flow-${meterId}-${Date.now()}`,
        deviceId,
        type: "flow_increment",
        observedAt: at,
        payload,
      });
      const stats = rt.ingest([rec]);
      persist(rt);
      console.log(`流量事实已接入：表 ${meterId} ${payload.deltaM3 !== undefined ? `增量 ${payload.deltaM3} m³` : `累计读数 ${payload.readingM3} m³`}；新消息 ${stats.newMessages}。`);
    } else {
      throw new DomainError("USAGE", "用法：device valve|flow ...");
    }
  },

  async reconcile() {
    const rt = loadRuntime();
    const summary = rt.reconcile();
    persist(rt);
    console.log(`对账完成：事实 ${summary.facts}，会话 ${summary.sessions}，冲突 ${summary.conflicts}，待确认开放 ${summary.pending}。`);
  },

  async help() {
    console.log(`联合灌区用水办理 CLI

用法：node src/cli.mjs [--state-file .irrigation/state.json] <命令> [参数]
（device valve 的 --state open|closed 是阀位参数，与状态文件选项无关）

资料与运行：
  init <pack.json>                 用资料包初始化持久化运行时
  run <pack.json> [--json]         不写状态，直接运行资料包并输出报告
  report [--json]                  最终查询：地块可灌性/额度四态/阀门状态/待确认
  plots [--plot ID] [--json]       每个地块为何可灌或暂停
  quota [--json]                   额度占用与释放台账
  valves [--json]                  阀门应有状态 vs 设备事实
  pending [--json]                 等待现场确认的事实
  conflicts [--json]                泵站能力冲突与来源

办理操作：
  arrange create --plot P --planned 18 --min 10 --start ISO --end ISO
                 [--farmer F] [--entitlement E] [--valve V] [--at ISO]
  arrange list [--json]
  arrange cancel <id> [--reason ...] [--at ISO]
  arrange adjust <id> --planned n [--min n] [--reason ...]
  arrange complete <id>
  connect <gateway> [--at ISO]     模拟重连并同步排队指令
  disconnect <gateway> [--at ISO] 模拟断连（本地日程继续）
  observe --plot P --moisture 77 [--at ISO] [--source s]
  grant --farmer F --plot P --quota 24 [--season S] [--from ISO] [--to ISO]
  transfer --plot P --to F [--from F] [--entitlement E] [--at ISO] [--reason ...]
  estop --gateway G [--local] [--at ISO] [--reason ...] [--id ID]
  estop lift <estopId> [--note ...]
  policy add --kind pump_capacity|emergency_stop|water_entitlement --target T
             [--limit 28] [--mode restricted] [--reason ...] [--at ISO]
  resolve-conflict <id> --note "处置说明"
  resolve-pending <id> --note "现场核对结论"
  event ingest <events.json>       接入契约形状的原始事件数组
  device valve --gateway G --valve V --state open|closed [--arrangement A] [--at ISO]
  device flow --meter M (--delta n | --reading n) [--valve V] [--generation g]
             [--arrangement A] [--at ISO]
  reconcile                        手动重算
  clock [ISO时间]                  查看/设置模拟时钟（查询命令也可用 --at ISO 临时指定）
`);
  },
};

const commandName = positional[0] === "-h" || positional[0] === "--help" ? "help" : positional[0];
const handler = commands[commandName] ?? commands[String(commandName ?? "").replace(/-/g, "_")];
if (!handler) {
  console.error(`未知命令：${commandName ?? "(空)"}。运行 node src/cli.mjs help 查看用法。`);
  process.exit(2);
}

handler().catch((err) => {
  if (err instanceof DomainError) {
    console.error(`错误 [${err.code}] ${err.message}`);
    if (flags.get("json")) outJson({ error: err.code, message: err.message, details: err.details ?? {} });
    process.exit(1);
  }
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
