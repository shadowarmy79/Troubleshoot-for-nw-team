const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

class ShellExecutor {
  constructor({ logger }) {
    this.logger = logger;
    this.shell = process.env.TROUBLESHOOTER_SHELL || (process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/sh");
    this.timeoutMs = clamp(Number(process.env.COMMAND_TIMEOUT_SECONDS) || 300, 5, 1800) * 1000;
    this.maxOutputBytes = clamp(Number(process.env.COMMAND_MAX_OUTPUT_BYTES) || 5 * 1024 * 1024, 64 * 1024, 20 * 1024 * 1024);
    this.maxConcurrent = clamp(Number(process.env.MAX_CONCURRENT_COMMANDS) || 4, 1, 12);
    this.running = new Map();
  }

  async execute(commandLine, session, emit) {
    const command = String(commandLine || "").trim();
    if (!command) throw clientError("Enter a command.");
    if (command.length > 8192) throw clientError("Command is longer than 8,192 characters.");
    if (this.running.size >= this.maxConcurrent) throw clientError("The concurrent command limit has been reached.", 429);
    if ([...this.running.values()].some((entry) => entry.sessionId === session.id)) {
      throw clientError("This terminal already has a running command. Cancel it or wait for it to finish.", 409);
    }

    const directoryChange = parseDirectoryChange(command, session.cwd);
    if (directoryChange) {
      const stats = await fs.promises.stat(directoryChange).catch(() => null);
      if (!stats?.isDirectory()) throw clientError(`Directory not found: ${directoryChange}`);
      session.cwd = directoryChange;
      const commandId = crypto.randomUUID();
      emit({ type: "start", commandId, cwd: session.cwd, shell: this.shell });
      emit({ type: "stdout", data: `${session.cwd}\n` });
      emit({ type: "exit", commandId, exitCode: 0, signal: null, durationMs: 0, cwd: session.cwd });
      return { commandId, exitCode: 0, durationMs: 0 };
    }

    const commandId = crypto.randomUUID();
    const startedAt = Date.now();
    let outputBytes = 0;
    let stopReason = null;
    const childEnvironment = { ...process.env };
    delete childEnvironment.ADMIN_PASSWORD_SHA256;
    const child = spawn(command, {
      cwd: session.cwd,
      env: childEnvironment,
      shell: this.shell,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const safeEmit = (event) => {
      try { emit(event); } catch {}
    };
    safeEmit({ type: "start", commandId, cwd: session.cwd, shell: this.shell });
    this.running.set(commandId, { child, sessionId: session.id, emit: safeEmit, startedAt });

    const forward = (type, chunk) => {
      if (stopReason) return;
      outputBytes += chunk.length;
      if (outputBytes > this.maxOutputBytes) {
        stopReason = `Output exceeded ${formatBytes(this.maxOutputBytes)} and the command was stopped.`;
        safeEmit({ type: "system", data: `${stopReason}\n` });
        terminateProcessTree(child);
        return;
      }
      safeEmit({ type, data: chunk.toString("utf8") });
    };
    child.stdout?.on("data", (chunk) => forward("stdout", chunk));
    child.stderr?.on("data", (chunk) => forward("stderr", chunk));

    const timer = setTimeout(() => {
      stopReason = `Command timed out after ${Math.floor(this.timeoutMs / 1000)} seconds.`;
      safeEmit({ type: "system", data: `${stopReason}\n` });
      terminateProcessTree(child);
    }, this.timeoutMs);
    timer.unref();

    return new Promise((resolve) => {
      let completed = false;
      const finish = (exitCode, signal, spawnError) => {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        this.running.delete(commandId);
        const durationMs = Date.now() - startedAt;
        if (spawnError) safeEmit({ type: "stderr", data: `${spawnError.message}\n` });
        safeEmit({ type: "exit", commandId, exitCode, signal, durationMs, cwd: session.cwd, stopped: Boolean(stopReason) });
        this.logger?.info("Shell command finished", { commandId, exitCode, signal, durationMs, stopped: Boolean(stopReason) });
        resolve({ commandId, exitCode, signal, durationMs, stopped: Boolean(stopReason) });
      };
      child.once("error", (error) => finish(null, null, error));
      child.once("close", (code, signal) => finish(code, signal, null));
    });
  }

  cancel(commandId, sessionId) {
    const running = this.running.get(commandId);
    if (!running || running.sessionId !== sessionId) return false;
    running.emit({ type: "system", data: "Cancellation requested.\n" });
    terminateProcessTree(running.child);
    return true;
  }

  cancelSession(sessionId) {
    for (const [commandId, running] of this.running) {
      if (running.sessionId === sessionId) this.cancel(commandId, sessionId);
    }
  }

  status() {
    return { shell: this.shell, runningCommands: this.running.size, timeoutSeconds: Math.floor(this.timeoutMs / 1000), maxOutputBytes: this.maxOutputBytes };
  }
}

function parseDirectoryChange(command, currentDirectory) {
  const match = command.match(/^(?:cd|set-location)(?:\s+(.+))?$/i);
  if (!match) return null;
  let target = (match[1] || os.homedir()).trim();
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) target = target.slice(1, -1);
  if (target === "~") target = os.homedir();
  else if (target.startsWith(`~${path.sep}`)) target = path.join(os.homedir(), target.slice(2));
  return path.resolve(currentDirectory, target);
}

function terminateProcessTree(child) {
  if (!child?.pid || child.killed) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false });
    killer.unref();
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  }
}

function clientError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function formatBytes(value) {
  const units = ["B", "KB", "MB", "GB"];
  let current = value;
  let index = 0;
  while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
  return `${current.toFixed(index ? 1 : 0)} ${units[index]}`;
}

module.exports = { ShellExecutor };
