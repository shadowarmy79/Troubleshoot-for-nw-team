const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { after, before, test } = require("node:test");

const { createApp } = require("../server");

const username = "test-admin";
const password = "test-only-password";
const passwordHash = crypto.createHash("sha256").update(password).digest("hex");
const systemNetwork = {
  start() {},
  stop() {},
  snapshot() {
    return { available: true, totalReceivedBytes: 1000, totalSentBytes: 500, receiveRateBps: 10, sendRateBps: 5, interfaces: [], history: [] };
  },
};
let server;
let baseUrl;

before(async () => {
  ({ server } = createApp({ username, passwordHash, systemNetwork }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("health endpoint reports a configured local runtime", async () => {
  const response = await fetch(`${baseUrl}/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, "ok");
  assert.equal(body.configured, true);
});

test("dashboard sends restrictive browser security headers", async () => {
  const response = await fetch(`${baseUrl}/`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.match(body, /World Clock/i);
  assert.match(body, /clock-india/);
});

test("world clock uses India and the four main continental US time zones", async () => {
  const response = await fetch(`${baseUrl}/app.js`);
  const source = await response.text();
  assert.equal(response.status, 200);
  for (const zone of ["Asia/Kolkata", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"]) {
    assert.match(source, new RegExp(zone.replace("/", "\\/")));
    assert.doesNotThrow(() => new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(new Date()));
  }
});

test("monitoring APIs reject unauthenticated requests", async () => {
  const response = await fetch(`${baseUrl}/api/metrics`);
  assert.equal(response.status, 401);
});

test("login requires both the configured username and password", async () => {
  const wrongUsername = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "wrong-user", password }),
  });
  assert.equal(wrongUsername.status, 401);
  const wrongPassword = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "incorrect" }),
  });
  assert.equal(wrongPassword.status, 401);
});

test("authenticated session can execute an arbitrary shell command", async () => {
  const session = await login();
  const response = await fetch(`${baseUrl}/api/terminal`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: session.cookie, "x-csrf-token": session.csrfToken },
    body: JSON.stringify({ command: `node -e "console.log('http-shell-ok')"` }),
  });
  const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(response.status, 200);
  assert.match(events.filter((event) => event.type === "stdout").map((event) => event.data).join(""), /http-shell-ok/);
  assert.equal(events.find((event) => event.type === "exit").exitCode, 0);
});

test("terminal requires CSRF protection", async () => {
  const session = await login();
  const response = await fetch(`${baseUrl}/api/terminal`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: session.cookie },
    body: JSON.stringify({ command: "whoami" }),
  });
  assert.equal(response.status, 403);
});

test("status includes system network and shell configuration", async () => {
  const session = await login();
  const response = await fetch(`${baseUrl}/api/status`, { headers: { cookie: session.cookie } });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.systemNetwork.available, true);
  assert.equal(typeof body.shell.shell, "string");
});

test("traffic monitor returns request and byte totals", async () => {
  const session = await login();
  const response = await fetch(`${baseUrl}/api/metrics`, { headers: { cookie: session.cookie } });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.ok(body.totals.requests >= 1);
  assert.ok(body.totals.inboundBytes > 0);
  assert.ok(Array.isArray(body.timeline));
});

async function login() {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  return { cookie: response.headers.get("set-cookie").split(";", 1)[0], csrfToken: body.csrfToken };
}
