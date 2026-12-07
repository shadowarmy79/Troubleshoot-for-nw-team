const state = {
  csrfToken: null,
  eventSource: null,
  commandHistory: [],
  historyIndex: 0,
  activeCommandId: null,
  commandRunning: false,
};

const worldClocks = [
  { id: "india", timeZone: "Asia/Kolkata" },
  { id: "us-eastern", timeZone: "America/New_York" },
  { id: "us-central", timeZone: "America/Chicago" },
  { id: "us-mountain", timeZone: "America/Denver" },
  { id: "us-pacific", timeZone: "America/Los_Angeles" },
];

const elements = {
  loginView: document.querySelector("#login-view"),
  appView: document.querySelector("#app-view"),
  loginForm: document.querySelector("#login-form"),
  loginMessage: document.querySelector("#login-message"),
  password: document.querySelector("#password"),
  username: document.querySelector("#username"),
  logoutButton: document.querySelector("#logout-button"),
  terminalForm: document.querySelector("#terminal-form"),
  terminalInput: document.querySelector("#terminal-input"),
  terminalOutput: document.querySelector("#terminal-output"),
  cancelCommand: document.querySelector("#cancel-command"),
  requestsTable: document.querySelector("#requests-table"),
  routesList: document.querySelector("#routes-list"),
};

document.addEventListener("DOMContentLoaded", bootstrap);

async function bootstrap() {
  bindEvents();
  updateClock();
  updateWorldClocks();
  setInterval(updateClock, 1000);
  setInterval(updateWorldClocks, 1000);
  try {
    const session = await api("/api/session");
    if (session.authenticated) {
      state.csrfToken = session.csrfToken;
      showDashboard();
    } else {
      showLogin(session.configured);
    }
  } catch {
    showLogin(false, "The diagnostics server is not responding.");
  }
}

function bindEvents() {
  elements.loginForm.addEventListener("submit", login);
  elements.logoutButton.addEventListener("click", logout);
  elements.terminalForm.addEventListener("submit", (event) => {
    event.preventDefault();
    runCommand(elements.terminalInput.value);
  });
  elements.terminalInput.addEventListener("keydown", terminalHistory);
  elements.cancelCommand.addEventListener("click", cancelCommand);
  document.querySelectorAll("[data-command]").forEach((button) => {
    button.addEventListener("click", () => runCommand(button.dataset.command));
  });
}

async function login(event) {
  event.preventDefault();
  elements.loginMessage.textContent = "Signing in…";
  const submit = elements.loginForm.querySelector("button[type='submit']");
  submit.disabled = true;
  try {
    const result = await api("/api/login", { method: "POST", body: { username: elements.username.value, password: elements.password.value } });
    state.csrfToken = result.csrfToken;
    elements.password.value = "";
    elements.loginMessage.textContent = "";
    showDashboard();
  } catch (error) {
    elements.loginMessage.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
}

async function logout() {
  try {
    await api("/api/logout", { method: "POST", csrf: true });
  } catch {}
  state.csrfToken = null;
  state.eventSource?.close();
  state.eventSource = null;
  showLogin(true);
}

function showLogin(configured, message = "") {
  elements.appView.classList.add("hidden");
  elements.loginView.classList.remove("hidden");
  elements.loginMessage.textContent = message || (configured ? "" : "Authentication is not configured. Run npm run configure in the project folder.");
  (elements.username.value ? elements.password : elements.username).focus();
}

async function showDashboard() {
  elements.loginView.classList.add("hidden");
  elements.appView.classList.remove("hidden");
  await refreshDashboard();
  connectEvents();
  elements.terminalInput.focus();
}

async function refreshDashboard() {
  try {
    const [metrics, status] = await Promise.all([api("/api/metrics"), api("/api/status")]);
    renderMetrics(metrics);
    renderStatus(status);
  } catch (error) {
    if (error.statusCode === 401) showLogin(true, "Your session expired. Sign in again.");
  }
}

function connectEvents() {
  state.eventSource?.close();
  const source = new EventSource("/api/events");
  source.addEventListener("snapshot", (event) => {
    const snapshot = JSON.parse(event.data);
    renderMetrics(snapshot.metrics);
    renderStatus(snapshot.status);
  });
  source.addEventListener("session", () => {
    source.close();
    state.eventSource = null;
    state.csrfToken = null;
    showLogin(true, "Your session expired. Sign in again.");
  });
  source.onerror = () => setText("health-detail", "telemetry reconnecting");
  state.eventSource = source;
}

function renderMetrics(metrics) {
  const totals = metrics.totals;
  const errors = totals.clientErrors + totals.serverErrors;
  const errorRate = totals.requests ? (errors / totals.requests) * 100 : 0;
  setText("requests-value", formatNumber(totals.requests));
  setText("active-value", `${metrics.activeRequests} active`);
  setText("latency-value", `${formatNumber(totals.p95DurationMs, 1)} ms`);
  setText("average-latency", `${formatNumber(totals.averageDurationMs, 1)} ms average`);
  setText("errors-value", formatNumber(errors));
  setText("error-rate", `${errorRate.toFixed(1)}% error rate`);
  renderRequests(metrics.recent);
  renderRoutes(metrics.topRoutes);
}

function renderStatus(status) {
  const processInfo = status.process;
  const hostInfo = status.host;
  setText("memory-value", formatBytes(processInfo.memory.rss));
  setText("heap-value", `${formatBytes(processInfo.memory.heapUsed)} heap used`);
  setText("node-version", processInfo.nodeVersion);
  setText("platform-value", processInfo.platform);
  setText("process-uptime", formatDuration(processInfo.uptimeSeconds));
  setText("host-uptime", formatDuration(hostInfo.uptimeSeconds));
  setText("free-memory", `${formatBytes(hostInfo.freeMemory)} / ${formatBytes(hostInfo.totalMemory)}`);
  setText("load-value", hostInfo.loadAverage.map((value) => value.toFixed(2)).join(" / "));
  setText("shell-value", status.shell?.shell || "unavailable");
  renderSystemNetwork(status.systemNetwork);
  setText("health-label", "Healthy");
  setText("health-detail", `PID ${processInfo.pid} · updated ${new Date(status.timestamp).toLocaleTimeString()}`);
}

function renderChart(timeline) {
  const width = 900;
  const height = 240;
  const allValues = timeline.flatMap((item) => [item.inboundBytes, item.outboundBytes]);
  const maximum = Math.max(1, ...allValues);
  const points = (key) => timeline.map((item, index) => {
    const x = timeline.length === 1 ? 0 : (index / (timeline.length - 1)) * width;
    const y = height - (item[key] / maximum) * (height - 24) - 12;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  document.querySelector("#inbound-line").setAttribute("points", points("inboundBytes"));
  document.querySelector("#outbound-line").setAttribute("points", points("outboundBytes"));
  if (timeline[0]) setText("chart-start", new Date(timeline[0].timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
}

function renderSystemNetwork(network) {
  if (!network?.available) {
    setText("inbound-value", "Unavailable");
    setText("outbound-value", "Unavailable");
    setText("inbound-rate", network?.error || "waiting for network counters");
    setText("outbound-rate", "system adapter data unavailable");
    renderChart([]);
    return;
  }
  setText("inbound-value", formatBytes(network.totalReceivedBytes));
  setText("outbound-value", formatBytes(network.totalSentBytes));
  setText("inbound-rate", `${formatBytes(network.receiveRateBps)}/s current rate`);
  setText("outbound-rate", `${formatBytes(network.sendRateBps)}/s current rate`);
  renderChart(network.history || []);
}

function renderRequests(requests) {
  elements.requestsTable.replaceChildren();
  if (!requests.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "empty-state";
    cell.textContent = "No completed requests yet.";
    row.append(cell);
    elements.requestsTable.append(row);
    return;
  }
  for (const request of requests.slice(0, 12)) {
    const row = document.createElement("tr");
    const values = [
      new Date(request.timestamp).toLocaleTimeString(),
      `${request.method} ${request.route}`,
      String(request.statusCode),
      `${request.durationMs} ms`,
      `${formatBytes(request.inboundBytes)} / ${formatBytes(request.outboundBytes)}`,
      request.clientIp,
    ];
    values.forEach((value, index) => {
      const cell = document.createElement("td");
      if (index === 2) {
        const badge = document.createElement("span");
        badge.className = `status-code${request.statusCode >= 400 ? " error" : ""}`;
        badge.textContent = value;
        cell.append(badge);
      } else {
        cell.textContent = value;
      }
      row.append(cell);
    });
    elements.requestsTable.append(row);
  }
}

function renderRoutes(routes) {
  elements.routesList.replaceChildren();
  if (!routes.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "No traffic recorded yet.";
    elements.routesList.append(empty);
    return;
  }
  const maximum = Math.max(...routes.map((route) => route.requests), 1);
  for (const route of routes) {
    const wrapper = document.createElement("div");
    wrapper.className = "route-item";
    const name = document.createElement("strong");
    name.textContent = route.route;
    const count = document.createElement("span");
    count.textContent = `${route.requests} req · ${formatBytes(route.bytes)}`;
    const track = document.createElement("div");
    track.className = "route-track";
    const fill = document.createElement("i");
    fill.style.width = `${Math.max(4, (route.requests / maximum) * 100)}%`;
    track.append(fill);
    wrapper.append(name, count, track);
    elements.routesList.append(wrapper);
  }
}

async function runCommand(rawCommand) {
  const command = rawCommand.trim();
  if (!command) return;
  if (state.commandRunning) {
    appendTerminal("A command is already running. Cancel it or wait for it to finish.", "terminal-error");
    return;
  }
  elements.terminalInput.value = "";
  if (state.commandHistory.at(-1) !== command) state.commandHistory.push(command);
  state.historyIndex = state.commandHistory.length;
  appendTerminal(`ops@app:$ ${command}`, "terminal-command");
  if (command.toLowerCase() === "clear") {
    elements.terminalOutput.replaceChildren();
    appendTerminal("Terminal cleared.", "system-output");
    return;
  }
  const pending = appendTerminal("Starting command…", "terminal-meta");
  state.commandRunning = true;
  elements.cancelCommand.classList.remove("hidden");
  elements.terminalForm.querySelector("button[type='submit']").disabled = true;
  try {
    const response = await fetch("/api/terminal", {
      method: "POST",
      headers: { accept: "application/x-ndjson", "content-type": "application/json", "x-csrf-token": state.csrfToken },
      credentials: "same-origin",
      body: JSON.stringify({ command }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `Command request failed with status ${response.status}.`);
    }
    pending.remove();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) if (line.trim()) handleShellEvent(JSON.parse(line));
      if (done) break;
    }
    if (buffer.trim()) handleShellEvent(JSON.parse(buffer));
  } catch (error) {
    pending.remove();
    appendTerminal(error.message, "terminal-error");
  } finally {
    state.commandRunning = false;
    state.activeCommandId = null;
    elements.cancelCommand.classList.add("hidden");
    elements.terminalForm.querySelector("button[type='submit']").disabled = false;
    elements.terminalInput.focus();
  }
}

function handleShellEvent(event) {
  if (event.type === "start") {
    state.activeCommandId = event.commandId;
    updatePrompt(event.cwd);
  } else if (event.type === "stdout") {
    appendTerminal(event.data, "terminal-entry");
  } else if (event.type === "stderr" || event.type === "error") {
    appendTerminal(event.data || event.message, "terminal-error");
  } else if (event.type === "system") {
    appendTerminal(event.data, "system-output");
  } else if (event.type === "exit") {
    updatePrompt(event.cwd);
    const exitLabel = event.exitCode === null ? event.signal || "stopped" : `exit ${event.exitCode}`;
    appendTerminal(`${exitLabel} · ${event.durationMs} ms`, event.exitCode === 0 ? "terminal-meta" : "terminal-error");
  }
}

async function cancelCommand() {
  if (!state.activeCommandId) return;
  elements.cancelCommand.disabled = true;
  try {
    await api("/api/terminal/cancel", { method: "POST", body: { commandId: state.activeCommandId }, csrf: true });
  } catch (error) {
    appendTerminal(error.message, "terminal-error");
  } finally {
    elements.cancelCommand.disabled = false;
  }
}

function updatePrompt(directory) {
  if (!directory) return;
  const normalized = directory.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  const shortPath = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : normalized;
  setText("terminal-prompt", `${shortPath}:$`);
}

function appendTerminal(text, className) {
  const entry = document.createElement("div");
  entry.className = `terminal-entry ${className}`;
  entry.textContent = text;
  elements.terminalOutput.append(entry);
  elements.terminalOutput.scrollTop = elements.terminalOutput.scrollHeight;
  return entry;
}

function terminalHistory(event) {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  if (event.key === "ArrowUp") state.historyIndex = Math.max(0, state.historyIndex - 1);
  else state.historyIndex = Math.min(state.commandHistory.length, state.historyIndex + 1);
  elements.terminalInput.value = state.commandHistory[state.historyIndex] || "";
}

async function api(url, options = {}) {
  const headers = { accept: "application/json" };
  if (options.body) headers["content-type"] = "application/json";
  if (options.csrf && state.csrfToken) headers["x-csrf-token"] = state.csrfToken;
  const response = await fetch(url, { method: options.method || "GET", headers, credentials: "same-origin", body: options.body ? JSON.stringify(options.body) : undefined });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `Request failed with status ${response.status}.`);
    error.statusCode = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function updateClock() {
  setText("clock", new Date().toLocaleTimeString([], { hour12: false }));
}

function updateWorldClocks() {
  const now = new Date();
  for (const clock of worldClocks) {
    const timeElement = document.getElementById(`clock-${clock.id}`);
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: clock.timeZone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(now);
    const date = new Intl.DateTimeFormat("en-US", {
      timeZone: clock.timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(now);
    const zoneName = new Intl.DateTimeFormat("en-US", {
      timeZone: clock.timeZone,
      timeZoneName: "short",
    }).formatToParts(now).find((part) => part.type === "timeZoneName")?.value || clock.timeZone;
    if (timeElement) {
      timeElement.textContent = time;
      timeElement.dateTime = now.toISOString();
    }
    setText(`date-${clock.id}`, date);
    setText(`zone-${clock.id}`, `${zoneName} · ${clock.timeZone}`);
  }
}

function setText(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}

function formatBytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let current = Number(value) || 0;
  let index = 0;
  while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
  return `${current.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatNumber(value, decimals = 0) {
  return Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: decimals });
}

function formatDuration(seconds) {
  const total = Math.floor(seconds || 0);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = total % 60;
  return [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`, `${remaining}s`].filter(Boolean).join(" ");
}
