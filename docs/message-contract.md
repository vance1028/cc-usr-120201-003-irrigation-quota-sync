# 消息资料约定

## 适用范围

这份资料描述联合灌区网关资料包的本地输入边界。设备类型为 `field_gateway`。流量增量以计量代际解释；多个网关可共享同一泵站。

## 公共字段

- 时间使用带时区的 ISO 8601 字符串。`observedAt` 是设备声明的观察时间，`receivedAt` 是资料入口收到消息的时间，两者不得互相替代。
- `eventId` 标识一条接收记录，`messageId` 标识设备原始消息；同一原始消息可以由不同链路重复转发。
- `sequence` 仅在同一设备及其当前硬件代际内有意义。设备更换、计量重置或身份轮换由场景中的业务事件说明。
- `payload` 保存对应事件的原始合成字段。资料校验只保证它是对象，不声明业务处理顺序。

## 策略资料

场景中的策略类型包括：`water_entitlement`, `pump_capacity`, `emergency_stop`。`issuedAt` 表示资料发布时刻，不能据此推断设备已经应用；设备事实以事件中可核对的回执为准。

## 事件资料

样例事件类型包括：`schedule_reserved`, `valve_opened`, `flow_increment`, `meter_replaced`, `gateway_reconnected`。输入允许迟到和重复转发，调用方应保留原始记录以便复核。
