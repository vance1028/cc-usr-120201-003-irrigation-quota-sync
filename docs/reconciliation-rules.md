# 资料包格式与对账办理规则

本文件说明 `irrigation-pack/v1` 资料包（调度员可用另一份同构资料运行同一项目）
与运行时对账规则。字段校验见 `src/irrigation/pack-schema.mjs`，规则实现见
`src/irrigation/reconcile.mjs` 与 `src/irrigation/engine.mjs`。

## 1. 资料包顶层结构

```jsonc
{
  "format": "irrigation-pack/v1",
  "scenarioId": "unique-id",
  "title": "场景标题",
  "clock": "2027-03-16T08:30:00.000Z",   // 运行时模拟时钟/对账截止
  "config": { "moisturePausePct": 70, "moistureFreshHours": 36 },
  "coop": { "id": "...", "name": "..." },
  "season": { "id": "2027-spring", "name": "2027年春灌季", "start": "...", "end": "..." },
  "groups": [ { "id": "g-west", "stationIds": ["B-PS1"], "farmerIds": ["B-F01"] } ],
  "farmers": [ { "id": "B-F01", "name": "马秀莲", "group": "g-west" } ],
  "plots": [ {
    "id": "B-P2", "name": "西坡二号地", "farmerId": "B-F01",
    "areaMu": 7.2, "crop": "春玉米",
    "valves": [ { "id": "B-V2", "gatewayId": "B-GW1", "meterId": "B-M2",
                  "flowRateM3h": 10, "baselineReadingM3": 0 } ]
  } ],
  "gateways": [ { "id": "B-GW1", "deviceId": "beishan-gw-01", "kind": "field_gateway",
                  "hardwareEpoch": "hw-b1", "pumpStationId": "B-PS1",
                  "policyTargets": [], "online": true } ],
  "pumpStations": [ { "id": "B-PS1", "name": "北岭泵站", "capacityM3PerHour": 30,
                      "gatewayIds": ["B-GW1", "B-GW2"] } ],
  "entitlements": [ { "id": "B-ENT4", "farmerId": "B-F02", "plotId": "B-P2",
                      "seasonId": "2027-spring", "quotaM3": 16,
                      "validFrom": "...", "validTo": "..." } ],
  "soilObservations": [ { "id": "...", "plotId": "B-P3", "at": "...", "moisturePct": 79, "source": "..." } ],
  "transfers": [ { "id": "B-TRF-1", "plotId": "B-P2", "fromFarmerId": "B-F01",
                   "toFarmerId": "B-F02", "at": "...", "entitlementId": "B-ENT4", "reason": "..." } ],
  "arrangements": [ { "id": "B-ARR3", "farmerId": "B-F02", "plotId": "B-P3",
                      "valveId": "B-V3", "gatewayId": "B-GW2", "pumpStationId": "B-PS1",
                      "entitlementId": "B-ENT3", "commandId": "CMD-B-ARR3",
                      "plannedM3": 18, "minCompletionM3": 9,
                      "windowStart": "...", "windowEnd": "...",
                      "status": "canceled", "canceledAt": "...", "cancelReason": "...",
                      "revokeDelivery": "pending" } ],
  "policies": [ /* 与 docs/message-contract.md 相同的策略记录形状 */ ],
  "events": [ /* 设备接收记录，形状同 fixtures/scenario.json 的 events */ ],
  "notes": []
}
```

约束要点：

- 所有引用必须存在：阀门→网关/表计，网关→泵站，安排→农户/地块/阀门/额度，
  事件 `deviceId` 必须命中网关 `id` 或 `deviceId`（或 `policyTargets` 别名）。
- 金额/水量字段单位为 m³（内部按千分位整数记账）；`flowRateM3h` 为阀门额定流量，
  用于泵站能力叠加；`capacityM3PerHour` 为泵站配置能力，可被同目标的
  `pump_capacity` 策略按 `issuedAt` 覆盖。
- `events` 允许任意顺序、重复 `messageId`、迟到与跨日；`eventId` 必须唯一
  （重复 `eventId` 视为同一接收记录重放）。

## 2. 设备事件与抽取字段

事件公共字段遵循消息契约：`eventId/messageId/deviceId/type/sequence/observedAt/receivedAt/payload`。
运行时识别的类型与 payload 关键字段：

| type | 含义 | 关键 payload |
| --- | --- | --- |
| `schedule_reserved` | 网关本地登记日程 | `arrangementId/scheduleId`、`actor`、`policyVersion` |
| `valve_opened` / `valve_closed` / `valve_event` | 阀位事实 | `valveId`、`arrangementId/commandId`、`state`、`reason`、`source`（`local-button` 等） |
| `flow_increment` | 流量增量/累计读数 | `meterId`、`valveId`、`arrangementId`、`deltaM3/amountM3` 或 `readingM3/cumulativeM3`、`meterGeneration/generation/newGeneration` |
| `meter_replaced` | 换表/计量代际切换 | `meterId`、`newGeneration`、`reason` |
| `gateway_reconnected` / `gateway_disconnected` | 连接事实 | `state` |
| `emergency_stop` / `estop_triggered` | 急停事实 | `estopId`、`scope`（`station:x`/`gateway:x`/`valve:x`/`group:x`）、`source` |
| `estop_lifted` / `estop_reset` | 急停复位 | `estopId` |
| `command_receipt` / `execution_receipt` | 执行/指令回执 | `arrangementId`、`commandId`、`result`（如 `revoke-acknowledged`、`skipped`） |
| `soil_observation` / `plot_transferred` | 现场观测/转交事实（资料包主数据也可直接给） | 对应业务字段 |

未携带水量且 `unit !== "synthetic"` 的流量消息不会被臆造数值：该事实进入待确认。

## 3. 对账流水线（每次 ingest/动作后确定性重算）

1. **接入去重**：`eventId` 重放忽略；同 `messageId` 合并为一条 Fact，`eventIds/receipts`
   保留全部转发链路与 `receivedAt/forwardedBy`。
2. **连接与急停事实**：连接事实更新网关在线态；策略中的 `emergency_stop` 物化为
   `EST-POL-<policyId>`，现场急停事实/动作物化为 `EST-*`，复位事实把记录置 `lifted`。
3. **计量代际**：以 `meter_replaced` 的观察时间切代（显式 `newGeneration` 优先，否则
   `gen-1/gen-2/...`）；每代按 `(observedAt, sequence)` 排序，增量直接求和，累计读数差分
   （首读数在无基线时视为该代起始量；回退登记 `COUNTER_REGRESSION` 且不结算）。
4. **阀门会话**：按阀位事实重建 open→close 区间；重复开启并入同会话凭据；
   缺阀位时按“设备唯一阀门”或“观察时间落在唯一安排窗口”推断并留 `inferred` 标记；
   无法唯一归属生成待确认。
5. **流量匹配**：表计→阀门→会话（时间相交）→安排（显式链接 > 会话链接 >
   commandId > 窗口唯一匹配）。**只有匹配到会话的可结算增量计入安排 used**；
   会话外/无安排/未知表计/无阀门的流量进入 `unconfirmedAttributions`，
   并按“事件发生时刻的地块持有人 + 当时有效的额度”归属到农户额度的无法确认桶。
6. **安排结算**：推导 `phase`（scheduled/dispatched/queued/running/completed/closed/
   stopped_emergency/executed_after_terminal/canceled/revoked）；
   终态 `released = max(0, plan - used)`，运行态 `reserved = max(0, plan - used)`；
   已开始安排计算 `protectedRemaining = max(0, minCompletion - used)`。
   后台终态与设备执行并存时标记 `executedAfterTerminal`，流量不回改。
7. **额度台账**：按 `entitlementId` 汇总安排四态与归属到该额度的未确认水量；
   `available = quota - used - reserved`，超占记 `overbooked` 与问题。
8. **冲突重建**：对每个泵站，把其下属阀门会话区间按额定速率做端点扫描，
   与该时段生效的 `pump_capacity` 上限比较，合并连续超能力段为冲突，
   确定性 ID 为 `CF-<station>-<compactStart>`；来源为时段内全部会话。
   人工缓解状态按 ID 合并保留。
9. **待确认与问题**：生成稳定 ID 的 pending 项（处置结论存 `pendingResolutions`）
   与分级 issues；阀位应有状态由急停覆盖 + 安排窗口/运行会话推导并与最后阀位比对。

## 4. 办理动作的校验顺序

`createArrangement`：地块存在 → 农户存在且等于当前持有人（否则 `PLOT_HOLDER_MISMATCH`）
→ 额度存在且归属/有效期匹配（`ENTITLEMENT_NOT_FOUND`）→ 阀门配置与归属
→ 窗口/计划/最低水量合法 → 新鲜高墒情阻断（`MOISTURE_PAUSE`）→ 生效急停阻断
（`EMERGENCY_STOP_ACTIVE`）→ 泵站存在未缓解冲突阻断（`PUMP_CONFLICT_RESTRICTION`）
→ 候选窗口能力投影（`PUMP_CAPACITY_EXCEEDED`，附竞争来源）→ 额度可用额
（`QUOTA_INSUFFICIENT`）→ 落安排（在线 `dispatched`，离线 `queued`）并审计。

`cancelArrangement` / `adjustArrangement`：已开始（有会话或已用）时取消被拒
（`STARTED_IRRIGATION_PROTECTED`）；调整后计划低于既有 `minCompletionM3` 被拒
（`MIN_COMPLETION_PROTECTED`），低于已确认用量被拒（`PLAN_BELOW_USED`）；
未开始安排允许自由调减，最低值随新计划收敛；调整同样过额度与窗口能力投影。

`transferPlot`：校验转出方=当前持有人、转入农户存在；可带新额度；
未开始的原农户安排全部撤销+隔离（投递状态看网关在线与否），已开始的加
`transferProtected` 保留原归属；原额度关闭；转交历史供 `holderAt` 回溯。

`triggerLocalEstop`：先落急停记录，再对该网关当前未关闭会话生成关阀事实并接入对账，
保证“本地可判定边界内立即生效、断网可用”。

## 5. 不变量（`src/irrigation/verify.mjs`，demo/runner/测试均执行）

- 每条安排水量桶非负；计划内结算满足 `used + released = plan`（运行中除外）；
- 额度台账与安排汇总逐项一致；
- 冲突来源非空且引用的阀门/安排存在；
- 每条 `eventId` 只进入一条 Fact；
- 计量代际合计等于代际增量之和；
- 隔离命令的新旧农户不同且被隔离安排仍记原农户；
- 连续两次 `reconcile()` 的关键指纹（安排/额度/冲突/待确认/事实结算值）完全一致。
