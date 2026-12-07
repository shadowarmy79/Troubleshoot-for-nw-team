const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const { ShellExecutor } = require("../src/shell-executor");
const { SystemNetworkMonitor } = require("../src/system-network");

const logger = { info() {}, warn() {} };

test("unrestricted shell streams arbitrary command output", async () => {
  const executor = new ShellExecutor({ logger });
  const session = { id: "shell-test", cwd: process.cwd() };
  const events = [];
  const result = await executor.execute(`node -e "process.stdout.write('shell-ok')"`, session, (event) => events.push(event));
  assert.equal(result.exitCode, 0);
  assert.match(events.filter((event) => event.type === "stdout").map((event) => event.data).join(""), /shell-ok/);
  assert.ok(events.some((event) => event.type === "start"));
  assert.ok(events.some((event) => event.type === "exit"));
});

test("cd changes the working directory for the authenticated session", async () => {
  const executor = new ShellExecutor({ logger });
  const session = { id: "cd-test", cwd: process.cwd() };
  const result = await executor.execute("cd test", session, () => {});
  assert.equal(result.exitCode, 0);
  assert.equal(session.cwd, path.join(process.cwd(), "test"));
});

test("running commands can be cancelled", async () => {
  const executor = new ShellExecutor({ logger });
  const session = { id: "cancel-test", cwd: process.cwd() };
  let commandId;
  const execution = executor.execute(`node -e "setInterval(() => {}, 1000)"`, session, (event) => {
    if (event.type === "start") commandId = event.commandId;
  });
  assert.ok(commandId);
  assert.equal(executor.cancel(commandId, session.id), true);
  const result = await execution;
  assert.notEqual(result.exitCode, 0);
});

test("system network monitor reads local adapter counters", async (context) => {
  if (process.platform !== "win32" && process.platform !== "linux") {
    context.skip("Adapter counters are implemented for Windows and Linux.");
    return;
  }
  const monitor = new SystemNetworkMonitor({ logger });
  await monitor.sample();
  const snapshot = monitor.snapshot();
  assert.equal(snapshot.available, true);
  assert.ok(Array.isArray(snapshot.interfaces));
  assert.ok(snapshot.totalReceivedBytes >= 0);
  assert.ok(snapshot.totalSentBytes >= 0);
});
