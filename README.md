# 联合灌区用水资格与流量对账项目（cc-irrigation-quota-sync）

合作社的田间网关按配水计划控制多块地的阀门；山区断网时网关继续执行本地日程。
本项目把 **用水资格（按灌季+地块+农户的额度）、共享水量安排（多网关共享泵站）、
阀门配置与设备事实（开合、流量增量、回执、换表代际）、重连对账与最终查询**
连成一个可离线复现的完整办理过程。零第三方依赖，Node.js ≥ 20（在 Node 20/24 上验证）。

它针对题目中的核心事故链：

- 旧后台把“命令已发送”当成已用水，重连后又按累计流量补账 → 同一水量占两次；
- 墒情变化、泵站限流、农户换地后，旧日程在离线网关上继续开阀；
- 多台离线网关共享泵站，任何一台都不能把后台未确认的剩余额度当独占；
- 换表后计数从新代际开始；重复、跨日、乱序消息需要幂等结清；
- 地块转交后，原农户未用授权与控制命令不能落到新农户名下；
- 离线共同执行超出泵站能力时，要保留冲突来源、限制后续安排，但**不能改写已发生流量**。

## 快速开始

```bash
npm test                 # 28 个 node:test 用例（领域规则 + 两份资料 + CLI/脚本端到端）
npm run demo             # 案例 A：按时间线演示完整办理过程并打印报告与断言
npm run pack -- fixtures/packs/coop-beishan.json   # 用另一份合作社资料运行同一项目
npm run validate         # 校验已验证的消息契约资料 fixtures/scenario.json
npm run validate:pack:a  # 校验案例 A 运营资料包
npm run validate:pack:b  # 校验案例 B 运营资料包
```

也可以直接用 CLI 做交互式办理（状态持久化在 `--state-file`，默认 `.irrigation/state.json`）：

```bash
node src/cli.mjs init fixtures/packs/coop-qingxi.json
node src/cli.mjs arrange create --plot P-01 --planned 18 --min 10 \
  --start 2026-11-30T08:10:00Z --end 2026-11-30T08:50:00Z --at 2026-11-30T08:05:00Z
node src/cli.mjs disconnect GW-01 --at 2026-11-30T08:15:00Z      # 模拟断连
node src/cli.mjs device valve --gateway GW-01 --valve V-01 --state open \
  --arrangement ARR-1 --at 2026-11-30T08:20:00Z                    # 模拟设备执行
node src/cli.mjs device flow --meter M-01 --valve V-01 --delta 7.8 --at 2026-11-30T08:45:00Z
node src/cli.mjs connect GW-01 --at 2026-11-30T09:10:00Z         # 恢复连接并同步
node src/cli.mjs report                                           # 最终查询（中文报告）
node src/cli.mjs help                                             # 全部命令
```

> 注：`device valve --state open|closed` 的 `--state` 是阀位参数；状态文件选项是全局
> `--state-file <path>`，二者不冲突。查询命令还可用 `--at <ISO>` 指定对账截止时刻。

## 两份资料包（同一套代码运行）

| 资料包 | 合作社 | 故事重点 | 运行方式 |
| --- | --- | --- | --- |
| `fixtures/packs/coop-qingxi.json`（案例 A） | 青溪联合灌溉合作社 | 与 `fixtures/scenario.json` 契约事件联动；防双算、最低完成保护、本地急停边界、取消未达仍执行、换表两代、跨日脉冲、转交隔离、冲突缓解后新农户办理 | `npm run demo`（脚本驱动完整时间线） |
| `fixtures/packs/coop-beishan.json`（案例 B） | 北岭联合灌溉合作社 | 完全独立的第二份资料：3 网关? 2 网关/3 地块/1 泵站；三方叠加峰值 46>24 且冲突保持未缓解；高墒情、本地急停+复位、未知表计、隔夜重复 | `npm run pack -- fixtures/packs/coop-beishan.json` |

资料包格式为 `irrigation-pack/v1`，字段见 [`docs/reconciliation-rules.md`](docs/reconciliation-rules.md)
与 `src/irrigation/pack-schema.mjs`。调度员拿到另一份“合作社、地块、泵站和事件资料”
（同构 JSON）后，`node src/cli.mjs init <包>` 或 `node scripts/run-pack.mjs <包>` 即可运行同一项目。

原始消息契约（`eventId` 接收记录 / `messageId` 设备消息 / `observedAt` vs `receivedAt` /
`sequence` 仅在设备当前硬件代际内有意义）仍以 [`docs/message-contract.md`](docs/message-contract.md)
和 `fixtures/scenario.json` 为准；案例 A 的演示会把该契约场景的 6 条记录按时间线接入，
并证明 6 条接收记录只对应 5 条设备消息（`msg-002` 重复转发合并）。

## 核心模型：四种水量状态

系统不把“命令已发送”记成用水。每条额度/安排的水量被区分为：

- **已预留 reserved**：安排创建并通过资格/墒情/急停/泵站能力/额度校验后，对额度的计划占用；
  安排运行中随已确认用水递减。预留只是 hold，不是 consumption。
- **已实际使用 used**：只有同时满足“去重后的流量增量（按计量代际结算）”与
  “可核对的阀门开合会话”（或显式可验证链接）的水量才计入；累计读数按代际差分，
  换表 `meter_replaced` 开启新代际、计数从零开始。
- **无法确认 unconfirmed**：缺水量字段、累计读数回退、流量落在所有阀门会话之外、
  表计/阀门无法归属、会话与安排链接不上等事实；单列待现场确认，**不扣减可用额度**。
- **已经释放 released**：安排取消/撤销/转交/完成后，计划中未被事实确认的余量释放回额度台账；
  转交时原农户额度整体关闭，未用余量（含被撤销安排的释放额）不转移给新农户。

对账是**事件溯源 + 确定性重算**：接入层只做接收记录去重（`eventId` 重放忽略、
同 `messageId` 多链路转发合并并保留全部接收凭据）；`reconcile()` 每次从全部事实按
`observedAt, sequence` 重建代际、会话、匹配、结算、冲突与待确认清单，因此重复、乱序、
迟到、跨日和重复对账都得到同一结果（测试含乱序数组重放指纹比对与幂等校验）。

**不做“后台覆盖网关”或“网关覆盖后台”的二选一**：后台的取消/撤销/转交决定保留为计划状态，
设备事实（开阀、计量、回执）独立结算。若“后台已取消但网关离线执行”，实际流量照常计入
原安排/原农户并登记 `EXECUTED_AFTER_TERMINAL` 高优先问题；差额按事实释放，账目不平的冲动
通过冲突与问题留痕、限制后续安排解决，而不是改历史流量。

## 业务规则落点

- **额度按灌季+地块+农户生效**：`entitlements` 带 `seasonId/validFrom/validTo`；
  创建安排时校验当前持有人、额度归属与有效期、可用额（配额 − 已用 − 在预留）。
- **已开始灌溉的最低完成水量**：安排一旦有开阀/计量事实，`adjust` 把计划压到
  `minCompletionM3` 以下抛 `MIN_COMPLETION_PROTECTED`，`cancel` 抛
  `STARTED_IRRIGATION_PROTECTED`；未开始安排可因墒情/泵站能力自由调减或取消并释放预留。
- **墒情**：最新观测 ≥ `config.moisturePausePct`（A 包 72、B 包 70）且在新鲜期内时，
  阻断新开安排并使地块判定“暂停”；高墒情下仍执行的旧日程登记 `STALE_SCHEDULE_MOISTURE`。
- **共享泵站能力**：创建/调整安排时按候选窗口做速率投影（阀门 `flowRateM3h` 之和 vs
  `pump_capacity` 策略在该时刻生效的 `limit`，策略可按泵站/group 目标解析、按
  `issuedAt` 取最新）。设备会话重建后做端点扫描，发现超能力时段生成
  `CF-<station>-<时间>` 冲突，逐条保留来源（安排/农户/地块/网关/阀门/会话/速率/消息 ID），
  峰值与超额可核。存在 `open` 冲突时该泵站拒绝一切新安排（`PUMP_CONFLICT_RESTRICTION`）；
  调度员 `resolve-conflict --note` 记录处置后解除限制，冲突记录与来源永久保留。
- **紧急停泵的本地边界**：`emergency_stop` 策略与现场 `local-button` 急停都解析为
  `station|gateway|valve|group` 作用域。`estop --gateway G --local` 在运行时立即为该网关
  当前开启会话生成 `valve_closed(source=local-button)` 与急停事实——不依赖网络；
  边界外网关不受影响（案例 A 中 GW-01 急停只关 V-01，共享 PS-01 上 GW-02 的 V-03
  继续执行，冲突来源因此完整）。急停复位需记录结论。
- **地块转交**：`transfer` 记录历史（`holderAt` 按时间回溯，保证跨转交事件归属正确）；
  对原农户在本地块**未开始**的安排置 `revoked`、生成隔离命令记录 `Q-<arr>`
  （含 old/new farmer、投递状态），网关在线则投递撤销、离线则 `pending` 并进入待确认，
  重连同步或设备 `revoke-acknowledged` 回执结清；**已开始**的安排保留在原农户名下完成结算；
  原额度标记 `closedAtTransfer`，新农户必须持有本地块本灌季的独立额度（可用 `grant`
  或转交时 `--entitlement`），否则地块以 `NO_ENTITLEMENT` 暂停。

## 最终查询回答的四个问题

`report` / `plots` / `quota` / `valves` / `pending` / `conflicts` 与
`buildReport(rt)`（JSON）输出：

1. **每个地块为何可灌或被暂停**：持有人与额度、墒情（数值/时间/来源/阈值/新鲜度）、
   急停边界、泵站冲突限制、网关在线状态、阀位一致性、相关待确认项，逐条给出
   `block/warn/info` 理由码；
2. **额度如何占用和释放**：每个额度的配额/已用/在预留/累计释放/无法确认/可用，
   以及关联安排与转交关闭标记；
3. **阀门当前应处于什么状态**：结合生效急停、安排窗口、运行中会话给出
   `expectedState + expectedReason`，与最后一条去重阀位事实比对为
   `aligned / open_but_should_closed / closed_but_should_open / unknown_observation`；
4. **哪些事实仍等待现场确认**：开放的 `pendingItems`（缺水量、异常读数、会话外流量、
   未知表计/阀门、撤销投递、阀位矛盾、离线日程），可由 `resolve-pending` 记录核对结论。

## 目录结构

```
src/
  cli.mjs                     # 调度员 CLI（init/run/report/arrange/connect/...）
  validate-pack.mjs           # 资料包结构校验入口
  fixture-validator.mjs       # 既有消息契约资料校验（保持不变）
  validate-fixture.mjs        # 既有契约校验 CLI
  irrigation/
    units.mjs                 # 时间/定点水量(毫 m³)/DomainError
    pack-schema.mjs           # irrigation-pack/v1 加载与校验
    ingest.mjs                # 接收记录去重、messageId 合并、策略接入
    reconcile.mjs             # 代际/会话/匹配/结算/冲突/待确认/阀位/规划投影
    engine.mjs                # Runtime 与全部办理动作、状态持久化
    report.mjs                # buildReport 结构化视图 + 中文文本报告
    verify.mjs                # 运行时不变量自检（demo/runner/测试共用）
    case-a-story.mjs          # 案例 A 确定性完整时间线（demo 与测试共用）
scripts/
  demo.mjs                    # npm run demo：案例 A 端到端演示 + 断言
  run-pack.mjs                # 任意资料包 runner：报告 + 自检 + JSON 落盘
fixtures/
  scenario.json               # 已验证的消息契约合成场景（原始资料，不改结论）
  packs/coop-qingxi.json      # 案例 A 主数据资料包
  packs/coop-beishan.json     # 案例 B 独立合作社资料包（含完整事件时间线）
test/
  fixtures.test.mjs           # 既有契约测试
  case-a.test.mjs             # 案例 A 规则与报告
  pack-b.test.mjs             # 案例 B 可移植性/冲突/代际/乱序
  engine-rules.test.mjs       # 规划校验、保护规则、转交、急停、读数异常
  cli-e2e.test.mjs            # CLI 持久化流程与两个脚本的子进程端到端
docs/
  message-contract.md         # 既有消息契约约定
  reconciliation-rules.md      # 资料包格式与对账/办理规则说明
```

运行 `npm test` 时 Node 测试运行器会执行 `test/*.test.mjs`；所有测试不访问网络。
`scripts/run-pack.mjs` 会把结构化报告写到 `.irrigation/reports/<scenarioId>-report.json`
（该目录已在 `.gitignore`）。

## 设计取舍与边界

- 水量内部用整数毫立方（`m³ × 1000`）记账，报表按三位小数 trim，避免浮点分摊误差。
- 时间一律保留设备声明的 `observedAt` 与入口 `receivedAt`；业务排序与区间判定用 `observedAt`
  （辅以 `sequence` 与 factId  tie-break），接收时间只用于凭据与迟到统计。
- 合成数据中 `payload.unit === "synthetic"` 的 `value` 不被当作真实水量；没有水量字段的
  流量消息进入待确认而非按 0 或猜测计水。
- 本项目是本地办理与对账内核 + CLI/脚本，不连接真实设备或外部服务；资料均为合成数据。
  若后续接入真实网关，只需在 `ingest` 边界把链路消息映射为同一事件形状并持久化 Runtime 状态。
