const { execFile } = require("node:child_process");
const fs = require("node:fs");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

class SystemNetworkMonitor {
  constructor({ intervalMs = 5000, logger } = {}) {
    this.intervalMs = intervalMs;
    this.logger = logger;
    this.timer = null;
    this.lastSample = null;
    this.current = { available: false, error: "Waiting for the first system network sample.", totalReceivedBytes: 0, totalSentBytes: 0, receiveRateBps: 0, sendRateBps: 0, interfaces: [], history: [] };
  }

  start() {
    if (this.timer) return;
    this.sample().catch((error) => this.recordError(error));
    this.timer = setInterval(() => this.sample().catch((error) => this.recordError(error)), this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sample() {
    const interfaces = process.platform === "win32" ? await readWindowsCounters() : await readLinuxCounters();
    const timestampMs = Date.now();
    const totalReceivedBytes = interfaces.reduce((sum, item) => sum + item.receivedBytes, 0);
    const totalSentBytes = interfaces.reduce((sum, item) => sum + item.sentBytes, 0);
    let receiveRateBps = 0;
    let sendRateBps = 0;
    if (this.lastSample) {
      const elapsedSeconds = Math.max(0.001, (timestampMs - this.lastSample.timestampMs) / 1000);
      receiveRateBps = Math.max(0, (totalReceivedBytes - this.lastSample.totalReceivedBytes) / elapsedSeconds);
      sendRateBps = Math.max(0, (totalSentBytes - this.lastSample.totalSentBytes) / elapsedSeconds);
    }
    const history = [...this.current.history, { timestamp: new Date(timestampMs).toISOString(), inboundBytes: Math.round(receiveRateBps), outboundBytes: Math.round(sendRateBps) }].slice(-360);
    this.current = { available: true, error: null, timestamp: new Date(timestampMs).toISOString(), totalReceivedBytes, totalSentBytes, receiveRateBps: Math.round(receiveRateBps), sendRateBps: Math.round(sendRateBps), interfaces, history };
    this.lastSample = { timestampMs, totalReceivedBytes, totalSentBytes };
  }

  snapshot() {
    return { ...this.current, interfaces: this.current.interfaces.map((item) => ({ ...item })), history: this.current.history.map((item) => ({ ...item })) };
  }

  recordError(error) {
    this.current = { ...this.current, available: false, error: error.message };
    this.logger?.warn("System network sample failed", { message: error.message });
  }
}

async function readWindowsCounters() {
  const script = "Get-NetAdapterStatistics | Where-Object {$_.Name -and $_.ReceivedBytes -ne $null} | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress";
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 });
  const parsed = JSON.parse(stdout.trim() || "[]");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => ({ name: String(row.Name), receivedBytes: Number(row.ReceivedBytes) || 0, sentBytes: Number(row.SentBytes) || 0 }));
}

async function readLinuxCounters() {
  if (process.platform !== "linux") throw new Error(`System network counters are not implemented for ${process.platform}.`);
  const contents = await fs.promises.readFile("/proc/net/dev", "utf8");
  return contents.split("\n").slice(2).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [namePart, countersPart] = line.split(":");
    const counters = countersPart.trim().split(/\s+/).map(Number);
    return { name: namePart.trim(), receivedBytes: counters[0] || 0, sentBytes: counters[8] || 0 };
  }).filter((item) => item.name !== "lo");
}

module.exports = { SystemNetworkMonitor };
