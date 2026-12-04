import { fileURLToPath } from "node:url";
import { Runtime } from "./engine.mjs";
import { loadPackFile } from "./pack-schema.mjs";
import { summarizeRawContract } from "./ingest.mjs";
import { readFixture } from "../fixture-validator.mjs";
import { DomainError } from "./units.mjs";

/**
 * 案例 A 的完整办理脚本（青山? 青溪合作社资料包 + 已验证的消息契约场景）。
 * 被 scripts/demo.mjs 与 test/case-a.test.mjs 共用，保证演示与测试走同一条真实办理路径：
 * 创建安排 -> 断连 -> 离线执行（重复/乱序/跨日/换表）-> 墒情更新 -> 取消未达 ->
 * 本地急停边界 -> 重连 -> 转交隔离 -> 冲突保留与缓解 -> 新农户安排 -> 跨日迟到事实对账。
 */

const PACK_PATH = fileURLToPath(new URL("../../fixtures/packs/coop-qingxi.json", import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL("../../fixtures/scenario.json", import.meta.url));

function raw(eventId, messageId, deviceId, type, sequence, observedAt, payload, receivedAt) {
  const obsMs = Date.parse(observedAt);
  return {
    eventId,
    messageId,
    deviceId,
    type,
    sequence,
    observedAt,
    receivedAt: receivedAt ?? new Date((Number.isNaN(obsMs) ? Date.now() : obsMs) + 2000).toISOString(),
    payload,
  };
}

export function buildCaseARuntime() {
  const pack = loadPackFile(PACK_PATH);
  const contract = readFixture(CONTRACT_PATH);
  const rt = Runtime.fromPack(pack);
  rt.setClock("2026-11-30T08:00:00.000Z");

  const steps = [];
  const say = (at, title, detail = "") => {
    rt.setClock(at);
    steps.push({ at, title, detail });
  };
  const emit = (records) => rt.ingest(records);
  const expectReject = (fn, code) => {
    try {
      fn();
      return { rejected: false, code: null };
    } catch (err) {
      return { rejected: true, code: err instanceof DomainError ? err.code : String(err), message: err.message };
    }
  };

  const DEV1 = "irrigation-quota-sync-dev-01";
  const DEV2 = "irrigation-quota-sync-dev-02";
  const cEvents = Object.fromEntries(contract.events.map((e) => [e.eventId, e]));

  // 08:00 接入已验证资料包中的策略（额度 policy-a / 08:30 限流 v2 / 08:45 急停）
  rt.ingestPolicyRecords(contract.policies);
  say("2026-11-30T08:00:00.000Z", "资料加载与策略接入",
    `合作社 ${pack.coop.name}；${pack.farmers.length} 农户、${pack.plots.length} 地块、${pack.pumpStations.length} 泵站、${pack.gateways.length} 网关；` +
    `契约场景 ${contract.events.length} 条接收记录、${contract.policies.length} 条策略已进入接入层。`);

  // 08:05 为 P-01/alpha 创建 ARR-1（旧能力上限 40，峰值 18 可过）
  const arr1 = rt.createArrangement({
    id: "ARR-1", farmerId: "F-ALPHA", plotId: "P-01", valveId: "V-01", entitlementId: "ENT-A-P1",
    plannedM3: 18, minCompletionM3: 10,
    windowStart: "2026-11-30T08:10:00.000Z", windowEnd: "2026-11-30T08:50:00.000Z",
    at: "2026-11-30T08:05:00.000Z", actor: "调度员-米拉",
  });
  say("2026-11-30T08:05:00.000Z", "创建安排 ARR-1（河东一号地 / 阿力木）",
    `预留 18 m³（最低完成 10 m³）于额度 ENT-A-P1（配额 40）；阀门 V-01 速率 18 m³/h；网关在线，日程已下发为 ${arr1.status}。注意：预留不是用水。`);

  // 08:10 网关回报 schedule_reserved（契约 evt-001，actor=alpha，policyVersion=v1）
  emit([cEvents["evt-001"]]);
  say("2026-11-30T08:10:00.000Z", "网关本地登记日程（evt-001）",
    "dev-01 回报 schedule_reserved，引用 policyVersion v1（限流前的旧策略）；后台记录设备侧登记事实。");

  // 08:12 为 P-02/alpha 创建 ARR-2（稍后窗口 08:50）
  const arr2 = rt.createArrangement({
    id: "ARR-2", farmerId: "F-ALPHA", plotId: "P-02", valveId: "V-02", entitlementId: "ENT-A-P2",
    plannedM3: 6, minCompletionM3: 4,
    windowStart: "2026-11-30T08:50:00.000Z", windowEnd: "2026-11-30T09:20:00.000Z",
    at: "2026-11-30T08:12:00.000Z", actor: "调度员-米拉",
  });
  say("2026-11-30T08:12:00.000Z", "创建安排 ARR-2（河东二号地 / 阿力木）",
    `预留 6 m³（最低 4）于 ENT-A-P2（配额 20）；与 ARR-1 窗口错峰，投影峰值 30 ≤ 当时泵站能力 40。状态 ${arr2.status}。`);

  // 08:15 山区断网：GW-01 离线
  rt.setConnection("GW-01", false, { at: "2026-11-30T08:15:00.000Z" });
  say("2026-11-30T08:15:00.000Z", "模拟断连：GW-01 离线",
    "断连前 ARR-1/ARR-2 的本地日程包（含授权、额度引用、阀门速率与泵站边界）已送达；网关将按本地日程执行，后台不再能实时干预。");

  // 08:18 为 P-03/beta 创建 ARR-3（GW-02 尚在线）
  const arr3 = rt.createArrangement({
    id: "ARR-3", farmerId: "F-BETA", plotId: "P-03", valveId: "V-03", entitlementId: "ENT-B-P3",
    plannedM3: 16, minCompletionM3: 8,
    windowStart: "2026-11-30T08:35:00.000Z", windowEnd: "2026-11-30T09:05:00.000Z",
    at: "2026-11-30T08:18:00.000Z", actor: "调度员-米拉",
  });
  say("2026-11-30T08:18:00.000Z", "创建安排 ARR-3（河西三号地 / 古丽）",
    `预留 16 m³（最低 8）于 ENT-B-P3（配额 30）；V-03 速率 18；三安排窗口投影在旧能力 40 下通过。状态 ${arr3.status}。`);

  // 08:20 GW-02 也离线；GW-01 上 V-01 开阀（契约 evt-002 + 重复转发 evt-004）
  rt.setConnection("GW-02", false, { at: "2026-11-30T08:20:00.000Z" });
  emit([cEvents["evt-002"], cEvents["evt-004"]]);
  say("2026-11-30T08:20:00.000Z", "离线执行：V-01 开阀（msg-002，含一条重复转发）",
    "evt-002 与 evt-004 共用 messageId=msg-002（evt-004 经 relay-b 重复转发）；接入层合并为一条设备消息、保留两条接收凭据。阀门消息未带 valveId，按设备+时间+安排窗口唯一推断为 V-01。");

  // 08:25 现场补报 P-03 墒情 77%（高）
  const obs3 = rt.addObservation({
    plotId: "P-03", moisturePct: 77, at: "2026-11-30T08:25:00.000Z", source: "农户电话+探针复核",
  });
  say("2026-11-30T08:25:00.000Z", "现场观测更新：P-03 土壤含水 77%",
    `最新观测 ${obs3.id}：77% ≥ 暂停阈值 72%；ARR-3 尚未开始，按规则应调整/取消。但 GW-02 离线，取消指令只能排队。`);

  // 08:28 调度员取消 ARR-3（撤销指令待投递）
  const cancel3 = rt.cancelArrangement("ARR-3", {
    reason: "soil-moisture-77pct-before-start", at: "2026-11-30T08:28:00.000Z", actor: "调度员-米拉",
  });
  say("2026-11-30T08:28:00.000Z", "取消 ARR-3（墒情充足）",
    `后台状态=${cancel3.status}，撤销投递=${cancel3.revokeDelivery}（网关离线 → 待重连投递）。本地旧日程仍保留 ARR-3；后续设备事实将据实对账，不抹除已发生用水。`);

  // 08:33 已开始的 ARR-1 收到累计读数（乱序批次）；尝试压低/取消均被保护规则拒绝
  emit([
    raw("story-e-m01-r35", "story-m01-r-03", DEV1, "flow_increment", 13, "2026-11-30T08:35:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 4.5 }),
    raw("story-e-m01-r25", "story-m01-r-01", DEV1, "flow_increment", 11, "2026-11-30T08:25:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 1.5 }, "2026-11-30T08:25:04.000Z"),
    raw("story-e-m01-r30", "story-m01-r-02", DEV1, "flow_increment", 12, "2026-11-30T08:30:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 3.0 }, "2026-11-30T08:30:03.000Z"),
  ]);
  const adjustReject = expectReject(
    () => rt.adjustArrangement("ARR-1", { plannedM3: 6, at: "2026-11-30T08:33:00.000Z", reason: "试图腾出额度" }),
    "MIN_COMPLETION_PROTECTED",
  );
  const cancelReject = expectReject(
    () => rt.cancelArrangement("ARR-1", { at: "2026-11-30T08:33:30.000Z", reason: "调度员尝试取消已开始灌溉" }),
    "STARTED_IRRIGATION_PROTECTED",
  );
  say("2026-11-30T08:33:00.000Z", "最低完成水量保护生效",
    `ARR-1 已有开阀与计量事实（累计读数乱序到达，按 observedAt+sequence 重排）。把计划压到 6 m³（低于最低 10）被拒绝：${adjustReject.code}；取消已开始安排被拒绝：${cancelReject.code}。`);

  // 08:30 限流策略 v2 已在策略资料中（08:30 发布，目标 group-a -> PS-01 上限 28）
  say("2026-11-30T08:30:00.000Z", "泵站限流策略 v2 发布（policy-b）",
    "pump_capacity v2 将 group-a 对应泵站 PS-01 能力从 40 降到 28 m³/h；策略发布不等于设备已应用，离线网关收不到，实际能力以重连后事实与冲突核算为准。");

  // 08:35 GW-02 旧日程执行 ARR-3：V-03 开阀 + 契约 evt-003（无水量字段的流量消息）
  emit([
    raw("story-e-v03-open", "story-m-v03-open", DEV2, "valve_opened", 10, "2026-11-30T08:35:00.000Z",
      { valveId: "V-03", arrangementId: "ARR-3", state: "open", flowRateM3h: 18 }),
    cEvents["evt-003"],
  ]);
  say("2026-11-30T08:35:00.000Z", "旧日程在离线网关继续开阀：V-03（ARR-3）",
    "V-03 于 08:35 开启（速率 18），与 V-01（18）在同一泵站 PS-01 重叠；evt-003 是一条未带水量的 flow_increment，将进入“无法确认”清单而非直接计水。");

  // 08:45 前补齐 M-01 累计读数与 M-03 第一代增量
  emit([
    raw("story-e-m01-r40", "story-m01-r-04", DEV1, "flow_increment", 14, "2026-11-30T08:40:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 6.0 }),
    raw("story-e-m01-r45", "story-m01-r-05", DEV1, "flow_increment", 15, "2026-11-30T08:45:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 7.8 }),
    raw("story-e-m03-g1-1", "story-m03-g1-1", DEV2, "flow_increment", 11, "2026-11-30T08:38:00.000Z",
      { meterId: "M-03", valveId: "V-03", deltaM3: 2.0 }),
    raw("story-e-m03-g1-2", "story-m03-g1-2", DEV2, "flow_increment", 12, "2026-11-30T08:43:00.000Z",
      { meterId: "M-03", valveId: "V-03", deltaM3: 2.0 }),
    raw("story-e-m03-g1-3", "story-m03-g1-3", DEV2, "flow_increment", 13, "2026-11-30T08:48:00.000Z",
      { meterId: "M-03", valveId: "V-03", deltaM3: 2.0 }),
  ]);
  say("2026-11-30T08:45:00.000Z", "流量事实持续到达",
    "M-01 累计读数 7.8 m³（按代际内差分结算）；M-03 第一计量代际累计 6.0 m³。此时 V-01+V-03 叠加需求 36 m³/h 已超 v2 限值 28。");

  // 08:45 后台急停策略 policy-c（目标 device-01 = GW-01），但网关离线
  say("2026-11-30T08:45:00.000Z", "后台紧急停泵策略 policy-c 发布（边界=device-01/GW-01）",
    "该急停策略的本地边界是 GW-01 下属阀门；因断连无法送达。真正立即生效的是阀井本地急停按钮。");

  // 08:46:05 本地急停（本地可判定边界）：GW-01 立即闭合 V-01
  const estop = rt.triggerLocalEstop({
    gatewayId: "GW-01", at: "2026-11-30T08:46:05.000Z",
    reason: "山区阀井本地急停按钮被按下（合成演练）", id: "EST-LOCAL-GW01",
  });
  say("2026-11-30T08:46:05.000Z", "本地急停在断网下生效：GW-01 边界内 V-01 立即关阀",
    `生成 emergency_stop 事实与 V-01 valve_closed（source=local-button），闭合会话 ${estop.closedSessions.join("、")}；` +
    "该边界只覆盖 GW-01 下属阀门，GW-02 的 V-03 不在边界内，继续执行——冲突来源因此完整保留。");

  // 08:50 换表（契约 evt-005）+ ARR-2 被急停锁存阻止（跳过回执）
  emit([
    cEvents["evt-005"],
    raw("story-e-arr2-skip", "story-m-arr2-skip", DEV1, "execution_receipt", 8, "2026-11-30T08:50:00.000Z",
      { arrangementId: "ARR-2", commandId: "CMD-ARR-2", result: "skipped", reason: "local-emergency-stop-active" }),
  ]);
  say("2026-11-30T08:50:00.000Z", "M-03 计量表更换（evt-005）；ARR-2 因急停锁存未开阀",
    "meter_replaced 使 M-03 从 gen-1 切换到 gen-2，新代际计数从零开始，两代流量分别结算后相加；ARR-2 收到 skipped 回执，未产生用水。");

  // 09:00–09:05 GW-02 侧第二代流量与 V-03 正常关阀
  emit([
    raw("story-e-m03-g2-1", "story-m03-g2-1", DEV2, "flow_increment", 14, "2026-11-30T08:55:00.000Z",
      { meterId: "M-03", valveId: "V-03", meterGeneration: "gen-2", deltaM3: 2.0 }),
    raw("story-e-m03-g2-2", "story-m03-g2-2", DEV2, "flow_increment", 15, "2026-11-30T09:00:00.000Z",
      { meterId: "M-03", valveId: "V-03", meterGeneration: "gen-2", deltaM3: 2.0 }),
    raw("story-e-v03-close", "story-m-v03-close", DEV2, "valve_closed", 16, "2026-11-30T09:05:00.000Z",
      { valveId: "V-03", arrangementId: "ARR-3", state: "closed", reason: "schedule-end" }),
  ]);
  say("2026-11-30T09:05:00.000Z", "V-03 日程结束关阀；ARR-3 两代计量合计 10.0 m³",
    "尽管后台 08:28 已取消 ARR-3（撤销未达），设备事实证明其实际用水 10.0 m³；对账以可核对事实结清，取消意图与执行事实分别留痕。");

  // 09:10 GW-01 重连（动作 + 契约 evt-006）
  rt.setConnection("GW-01", true, { at: "2026-11-30T09:10:00.000Z" });
  emit([cEvents["evt-006"]]);
  say("2026-11-30T09:10:00.000Z", "GW-01 恢复连接（evt-006）",
    "重连同步：排队/待投递指令与策略状态核对；evt-006 是设备声明的重连事实（observed 09:00，received 09:10）。");

  // 09:12 GW-02 重连，ARR-3 的撤销获得迟到回执
  rt.setConnection("GW-02", true, { at: "2026-11-30T09:12:00.000Z" });
  emit([
    raw("story-e-arr3-ack", "story-m-arr3-revoke-ack", DEV2, "command_receipt", 18, "2026-11-30T09:12:00.000Z",
      { arrangementId: "ARR-3", commandId: "CMD-ARR-3", result: "revoke-acknowledged", note: "离线取消在重连后送达" }),
  ]);
  say("2026-11-30T09:12:00.000Z", "GW-02 恢复连接；ARR-3 撤销指令送达并获回执",
    "撤销晚于执行：系统不回改 10.0 m³ 已发生流量，只把“后台已取消但设备执行”登记为高优先问题与冲突/差异来源。");

  // 09:14 为新农户 beta 在 P-02 上授予独立额度
  const entB2 = rt.grantEntitlement({
    id: "ENT-B-P2", farmerId: "F-BETA", plotId: "P-02", quotaM3: 24,
    validFrom: "2026-11-29T00:00:00.000Z", validTo: "2026-12-31T23:59:59.000Z",
    sourcePolicyId: null, note: "地块转交后为新持有人建立的灌季额度",
  });
  say("2026-11-30T09:14:00.000Z", "为转入农户古丽授予 P-02 新额度 ENT-B-P2（24 m³）",
    "额度按灌季+地块+农户独立生效；原 alpha 的 ENT-A-P2 余量不会转移。");

  // 09:15 地块 P-02 转交 alpha -> beta：ARR-2 未开始（急停跳过），撤销并隔离命令
  const transfer = rt.transferPlot({
    plotId: "P-02", toFarmerId: "F-BETA", entitlementId: "ENT-B-P2",
    at: "2026-11-30T09:15:00.000Z", reason: "农户换地：P-02 由阿力木转交古丽（合成演练）",
  });
  say("2026-11-30T09:15:00.000Z", "地块转交 P-02：原农户未用授权与命令隔离",
    `转交 ${transfer.transfer.id}；撤销未开始安排 ${transfer.revoked.join("、")} 并生成隔离记录（命令 CMD-ARR-2 不得落到新农户名下）；` +
    `已开始/已执行安排保护在原农户名下（本次无）；ENT-A-P2 关闭，其 20 m³ 未用额度（含 ARR-2 释放的 6 m³）全部留在原农户额度记录中，不转移给古丽。`);

  // 09:25 调度员核对冲突来源后缓解冲突（保留记录，解除后续限制）
  const conflictId = Object.keys(rt.state.conflicts)[0];
  const conflictBefore = rt.state.conflicts[conflictId];
  rt.resolveConflict(conflictId, {
    note: "已核对冲突来源：ARR-1(V-01,18) 与 ARR-3(V-03,18) 在 08:35-08:46 叠加峰值 36>28；历史流量据实保留。后续安排按 28 限值错峰，V-02 新日程安排在 10:20 且单阀 12。",
    by: "调度员-米拉", at: "2026-11-30T09:25:00.000Z", action: "reschedule-future",
  });
  say("2026-11-30T09:25:00.000Z", "冲突来源确认并缓解，后续安排限制解除",
    `冲突 ${conflictId}：峰值 ${(conflictBefore.peakLoadMilliPerHour / 1000).toFixed(1)} m³/h > 能力 ${(conflictBefore.capacityMilliPerHour / 1000).toFixed(1)}；` +
    `${conflictBefore.sources.length} 个来源全部保留；缓解只约束未来安排，不修改已发生流量。`);

  // 09:40 现场确认后复位两个急停边界
  rt.liftEstop("EST-LOCAL-GW01", { at: "2026-11-30T09:40:00.000Z", by: "现场运维-别克", note: "阀井与泵路检查正常，复位本地急停" });
  rt.liftEstop(`EST-POL-${contract.policies[2].policyId}`, { at: "2026-11-30T09:40:00.000Z", by: "调度员-米拉", note: "收到本地复位与网关重连事实，解除后台急停策略" });
  say("2026-11-30T09:40:00.000Z", "急停复位",
    "本地急停与后台急停策略均在核对设备事实后复位；阀门应有状态改由安排窗口与最后阀位共同判定。");

  // 09:45 以新农户身份为 P-02 创建 ARR-4（转交后的新办理）
  const arr4 = rt.createArrangement({
    id: "ARR-4", farmerId: "F-BETA", plotId: "P-02", valveId: "V-02", entitlementId: "ENT-B-P2",
    plannedM3: 8, minCompletionM3: 4,
    windowStart: "2026-11-30T10:20:00.000Z", windowEnd: "2026-11-30T11:00:00.000Z",
    at: "2026-11-30T09:45:00.000Z", actor: "调度员-米拉",
  });
  say("2026-11-30T09:45:00.000Z", "新农户安排 ARR-4（P-02 / 古丽 / ENT-B-P2）",
    `转交后第一次办理：使用新农户自己的额度；泵站投影 12 ≤ 28，墒情 40% 正常，急停已复位，冲突已缓解 → 创建成功，状态 ${arr4.status}。`);

  // 10:20–11:00 正常执行 ARR-4：开阀 + 8 个 1 m³ 增量 + 关阀
  const arr4Events = [
    raw("story-e-v02-open", "story-m-v02-arr4-open", DEV1, "valve_opened", 20, "2026-11-30T10:20:00.000Z",
      { valveId: "V-02", arrangementId: "ARR-4", state: "open" }),
  ];
  for (let i = 1; i <= 8; i += 1) {
    // 10:25、10:30 … 11:00 各一个 1 m³ 增量
    const totalMinute = 20 + i * 5;
    const hour = 10 + Math.floor(totalMinute / 60);
    const minute = totalMinute % 60;
    const hh = String(hour).padStart(2, "0");
    const mm = String(minute).padStart(2, "0");
    const at = `2026-11-30T${hh}:${mm}:00.000Z`;
    arr4Events.push(raw(`story-e-v02-flow-${i}`, `story-m-v02-flow-${i}`, DEV1, "flow_increment", 20 + i, at,
      { meterId: "M-02", valveId: "V-02", arrangementId: "ARR-4", deltaM3: 1.0 },
      `2026-11-30T${hh}:${mm}:02.000Z`));
  }
  arr4Events.push(raw("story-e-v02-close", "story-m-v02-arr4-close", DEV1, "valve_closed", 29, "2026-11-30T11:00:00.000Z",
    { valveId: "V-02", arrangementId: "ARR-4", state: "closed", reason: "schedule-end" }));
  emit(arr4Events);
  say("2026-11-30T11:00:00.000Z", "ARR-4 正常完成：V-02 计量 8.0 m³",
    "8 个增量各 1.0 m³ 全部匹配 ARR-4 会话；计划 8 与实际 8 结清，无释放差额。");

  // 跨日迟到事实 + 重复转发（次日早上才收到）
  emit([
    raw("story-e-m03-late", "story-m03-late-pulse", DEV2, "flow_increment", 30, "2026-11-30T23:40:00.000Z",
      { meterId: "M-03", valveId: "V-03", deltaM3: 0.8, note: "夜间迟到脉冲" }, "2026-12-01T07:55:00.000Z"),
    raw("story-e-m01-r05-dup", "story-m01-r-05", DEV1, "flow_increment", 15, "2026-11-30T08:45:00.000Z",
      { meterId: "M-01", valveId: "V-01", readingM3: 7.8, forwardedBy: "relay-c" }, "2026-12-01T07:50:00.000Z"),
    raw("story-e-v02-close-dup", "story-m-v02-arr4-close", DEV1, "valve_closed", 29, "2026-11-30T11:00:00.000Z",
      { valveId: "V-02", arrangementId: "ARR-4", state: "closed", reason: "schedule-end", forwardedBy: "relay-c" },
      "2026-12-01T07:52:00.000Z"),
  ]);
  rt.setClock("2026-12-01T08:00:00.000Z");
  rt.reconcile();
  say("2026-12-01T08:00:00.000Z", "跨日迟到与重复转发结清",
    "23:40 的 0.8 m³ 脉冲落在 V-03 所有会话之外 → 计入“无法确认”并归属 P-03/古丽额度待现场核对；两条次日重复转发按 messageId 合并，已用水量不变。");

  return {
    rt,
    steps,
    contract,
    contractStats: summarizeRawContract(contract.events),
    rejected: { adjust: adjustReject, cancel: cancelReject },
  };
}
