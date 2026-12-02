import test from "node:test";
import assert from "node:assert/strict";
import { readFixture, validateFixture } from "../src/fixture-validator.mjs";

test("合成场景符合资料契约", () => {
  const fixture = readFixture(new URL("../fixtures/scenario.json", import.meta.url));
  assert.deepEqual(validateFixture(fixture), []);
});

test("资料同时包含设备、策略和跨接收时间的事件", () => {
  const fixture = readFixture(new URL("../fixtures/scenario.json", import.meta.url));
  assert.ok(fixture.devices.length >= 2);
  assert.ok(fixture.policies.length >= 2);
  assert.ok(fixture.events.length >= 6);
  assert.ok(fixture.events.some((event) => event.observedAt !== event.receivedAt));
});
