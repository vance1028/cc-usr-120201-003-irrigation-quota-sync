import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;

function run(args, { cwd = ROOT } = {}) {
  const res = spawnSync(NODE, args, { cwd, encoding: "utf8", timeout: 60_000 });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

test("端到端：npm 演示脚本（案例 A 完整办理）退出 0 且断言通过", () => {
  const r = run(["scripts/demo.mjs"]);
  assert.equal(r.code, 0, `demo 失败：\n${r.stderr}\n${r.stdout.slice(-2000)}`);
  assert.ok(r.stdout.includes("演示断言全部通过"));
  assert.ok(r.stdout.includes("联合灌区用水办理与对账报告"));
  assert.ok(r.stdout.includes("CF-PS-01"));
  assert.match(r.stdout, /P-03 河西三号地[^\n]*【暂停】/);
  assert.ok(r.stdout.includes("Q-ARR-2"));
});

test("端到端：通用 runner 运行第二份合作社资料（案例 B）退出 0", () => {
  const r = run(["scripts/run-pack.mjs", "fixtures/packs/coop-beishan.json"]);
  assert.equal(r.code, 0, `run-pack 失败：\n${r.stderr}\n${r.stdout.slice(-2000)}`);
  assert.ok(r.stdout.includes("北岭联合灌溉合作社"));
  assert.ok(r.stdout.includes("CF-B-PS1"));
  assert.ok(r.stdout.includes("不变量自检"));
  assert.ok(r.stdout.includes("运行完成"));
  // JSON 视图落盘
  const jsonReport = path.join(ROOT, ".irrigation", "reports", "coop-beishan-case-b-report.json");
  assert.ok(fs.existsSync(jsonReport));
  const view = JSON.parse(fs.readFileSync(jsonReport, "utf8"));
  assert.equal(view.summary.plotsSuspended, 3);
});

test("CLI：init -> arrange -> device -> report 的持久化办理流程", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "irr-cli-"));
  const stateFile = path.join(tmp, "state.json");
  const cli = (args) => run(["src/cli.mjs", "--state-file", stateFile, ...args]);

  let r = cli(["init", "fixtures/packs/coop-qingxi.json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(stateFile));
  assert.ok(r.stdout.includes("已初始化运行时"));

  r = cli(["arrange", "create", "--id", "CLI-E2E-1", "--plot", "P-01", "--planned", "9", "--min", "5",
    "--start", "2026-11-30T09:00:00Z", "--end", "2026-11-30T10:00:00Z", "--at", "2026-11-30T08:30:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("CLI-E2E-1"));

  r = cli(["disconnect", "GW-01", "--at", "2026-11-30T08:35:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  r = cli(["device", "valve", "--gateway", "GW-01", "--valve", "V-01", "--state", "open",
    "--arrangement", "CLI-E2E-1", "--at", "2026-11-30T09:00:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  r = cli(["device", "flow", "--meter", "M-01", "--valve", "V-01", "--arrangement", "CLI-E2E-1",
    "--delta", "4.2", "--at", "2026-11-30T09:30:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  r = cli(["device", "valve", "--gateway", "GW-01", "--valve", "V-01", "--state", "closed",
    "--arrangement", "CLI-E2E-1", "--reason", "schedule-end", "--at", "2026-11-30T10:00:00Z"]);
  assert.equal(r.code, 0, r.stderr);

  r = cli(["quota"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("已用 4.2 m³"));
  assert.ok(r.stdout.includes("释放 4.8 m³"), "9-4.2=4.8 释放");

  r = cli(["report", "--at", "2026-11-30T10:05:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("CLI-E2E-1"));
  assert.ok(r.stdout.includes("一致 ✓"));

  // 状态持久化：新进程仍能读到
  r = cli(["arrange", "list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const list = JSON.parse(r.stdout);
  assert.ok(list.some((a) => a.id === "CLI-E2E-1"));

  // 业务错误以退出码 1 + 错误码输出
  r = cli(["arrange", "create", "--plot", "P-03", "--planned", "999",
    "--start", "2026-11-30T11:00:00Z", "--end", "2026-11-30T12:00:00Z", "--at", "2026-11-30T10:10:00Z"]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes("QUOTA_INSUFFICIENT"), r.stderr);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("CLI：run 一次性运行资料包与 help/未知命令行为", () => {
  let r = run(["src/cli.mjs", "run", "fixtures/packs/coop-beishan.json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("北岭联合灌溉合作社"));

  r = run(["src/cli.mjs", "help"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("arrange create"));

  r = run(["src/cli.mjs", "nope-command"]);
  assert.equal(r.code, 2);
});

test("CLI：连字符处置命令 resolve-conflict / resolve-pending 可持久化", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "irr-cli-b-"));
  const stateFile = path.join(tmp, "state.json");
  const cli = (args) => run(["src/cli.mjs", "--state-file", stateFile, ...args]);

  let r = cli(["init", "fixtures/packs/coop-beishan.json"]);
  assert.equal(r.code, 0, r.stderr);

  r = cli(["conflicts", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const cid = JSON.parse(r.stdout)[0].id;

  r = cli(["resolve-conflict", cid, "--note", "已核对来源并安排错峰", "--at", "2027-03-16T09:30:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("已标记缓解"));

  r = cli(["arrange", "create", "--id", "B-AFTER", "--plot", "B-P1", "--farmer", "B-F01",
    "--entitlement", "B-ENT1", "--planned", "2", "--start", "2027-03-16T10:00:00Z",
    "--end", "2027-03-16T10:20:00Z", "--at", "2027-03-16T09:31:00Z"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("B-AFTER"));

  r = cli(["pending", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const pending = JSON.parse(r.stdout);
  const unknown = pending.find((p) => p.code === "METER_WITHOUT_VALVE");
  assert.ok(unknown);

  r = cli(["resolve-pending", unknown.id, "--note", "现场确认为废弃表计"]);
  assert.equal(r.code, 0, r.stderr);
  r = cli(["pending", "--json"]);
  const after = JSON.parse(r.stdout);
  assert.equal(after.find((p) => p.id === unknown.id).status, "resolved");

  fs.rmSync(tmp, { recursive: true, force: true });
});
