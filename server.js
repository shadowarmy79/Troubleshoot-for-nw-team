const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const { loadLocalEnv } = require("./src/config");

loadLocalEnv();

const { AuthManager } = require("./src/auth");
const { Diagnostics } = require("./src/diagnostics");
const { RingLogger } = require("./src/logger");
const { ShellExecutor } = require("./src/shell-executor");
const { SystemNetworkMonitor } = require("./src/system-network");
const { TrafficMonitor } = require("./src/traffic-monitor");

const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
]);

function json(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function readJson(request, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        const error = new Error("Request body must be valid JSON.");
        error.statusCode = 400;
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function getClientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) return forwarded.split(",")[0].trim();
  return request.socket.remoteAddress || "unknown";
}

function setSecurityHeaders(request, response) {
  response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  response.setHeader("cross-origin-opener-policy", "same-origin");
  response.setHeader("cache-control", "no-store");
  if (process.env.NODE_ENV === "production" || request.headers["x-forwarded-proto"] === "https") {
    response.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
  }
}

function instrumentResponse(response) {
  let bodyBytes = 0;
  const originalWrite = response.write.bind(response);
  const originalEnd = response.end.bind(response);
  response.write = (chunk, encoding, callback) => {
    if (chunk) bodyBytes += Buffer.byteLength(chunk, encoding);
    return originalWrite(chunk, encoding, callback);
  };
  response.end = (chunk, encoding, callback) => {
    if (chunk) bodyBytes += Buffer.byteLength(chunk, encoding);
    return originalEnd(chunk, encoding, callback);
  };
  return () => bodyBytes;
}

function createApp(options = {}) {
  const logger = options.logger || new RingLogger(300);
  const traffic = options.traffic || new TrafficMonitor();
  const auth = options.auth || new AuthManager({
    username: options.username ?? process.env.ADMIN_USERNAME,
    passwordHash: options.passwordHash ?? process.env.ADMIN_PASSWORD_SHA256,
    sessionMinutes: Number(process.env.SESSION_TTL_MINUTES) || 60,
    logger,
  });
  const diagnostics = options.diagnostics || new Diagnostics({ logger });
  const shell = options.shell || new ShellExecutor({ logger });
  const systemNetwork = options.systemNetwork || new SystemNetworkMonitor({ logger });
  systemNetwork.start();
  const eventClients = new Map();
  const commandWindows = new Map();

  const server = http.createServer(async (request, response) => {
    const startedAt = performance.now();
    const parsedUrl = new URL(request.url, "http://localhost");
    const route = parsedUrl.pathname;
    const clientIp = getClientIp(request);
    const getBodyBytes = instrumentResponse(response);
    const inboundBytes = Number(request.headers["content-length"] || 0) + Buffer.byteLength(request.rawHeaders.join("\r\n"));
    const monitored = route !== "/api/events";
    if (monitored) traffic.begin();
    setSecurityHeaders(request, response);

    response.on("finish", () => {
      if (!monitored) return;
      traffic.finish({
        method: request.method,
        route,
        statusCode: response.statusCode,
        inboundBytes,
        outboundBytes: getBodyBytes(),
        durationMs: performance.now() - startedAt,
        clientIp,
      });
    });

    try {
      if (request.method === "GET" && route === "/health") {
        json(response, 200, { status: "ok", configured: auth.isConfigured(), uptimeSeconds: Math.floor(process.uptime()), timestamp: new Date().toISOString() });
        return;
      }

      if (request.method === "GET" && STATIC_FILES.has(route)) {
        const asset = STATIC_FILES.get(route);
        const contents = await fs.promises.readFile(path.join(PUBLIC_DIR, asset.file));
        response.writeHead(200, { "content-type": asset.type });
        response.end(contents);
        return;
      }

      if (request.method === "GET" && route === "/api/session") {
        const session = auth.authenticate(request);
        json(response, 200, { authenticated: Boolean(session), configured: auth.isConfigured(), csrfToken: session?.csrfToken || null, expiresAt: session?.expiresAt || null });
        return;
      }

      if (request.method === "POST" && route === "/api/login") {
        const body = await readJson(request);
        const result = auth.login(String(body.username || ""), String(body.password || ""), clientIp);
        if (!result.ok) {
          json(response, result.statusCode, { error: result.error, retryAfter: result.retryAfter });
          return;
        }
        const secure = process.env.NODE_ENV === "production" || request.headers["x-forwarded-proto"] === "https";
        response.setHeader("set-cookie", auth.createCookie(result.token, secure));
        json(response, 200, { authenticated: true, csrfToken: result.session.csrfToken, expiresAt: result.session.expiresAt });
        return;
      }

      const session = auth.authenticate(request);
      if (route.startsWith("/api/") && !session) {
        json(response, 401, { error: "Authentication required." });
        return;
      }

      if (request.method === "POST" && route === "/api/logout") {
        if (!auth.verifyCsrf(request, session)) {
          json(response, 403, { error: "Invalid CSRF token." });
          return;
        }
        shell.cancelSession(session.id);
        auth.logout(request);
        response.setHeader("set-cookie", auth.clearCookie());
        json(response, 200, { authenticated: false });
        return;
      }

      if (request.method === "GET" && route === "/api/metrics") {
        json(response, 200, traffic.snapshot());
        return;
      }
      if (request.method === "GET" && route === "/api/status") {
        json(response, 200, { ...diagnostics.status(), shell: shell.status(), systemNetwork: systemNetwork.snapshot() });
        return;
      }
      if (request.method === "GET" && route === "/api/logs") {
        const requestedLimit = Number(parsedUrl.searchParams.get("limit")) || 100;
        json(response, 200, { entries: logger.list(Math.min(requestedLimit, 200)) });
        return;
      }

      if (request.method === "POST" && route === "/api/terminal") {
        if (!auth.verifyCsrf(request, session)) {
          json(response, 403, { error: "Invalid CSRF token." });
          return;
        }
        if (!takeCommandToken(commandWindows, session.id)) {
          json(response, 429, { error: "Command rate limit reached. Try again in a minute." });
          return;
        }
        const body = await readJson(request);
        response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
        let commandId = null;
        let finished = false;
        const emit = (event) => {
          if (event.type === "start") commandId = event.commandId;
          response.write(`${JSON.stringify(event)}\n`);
        };
        response.on("close", () => {
          if (!finished && commandId) shell.cancel(commandId, session.id);
        });
        try {
          await shell.execute(String(body.command || ""), session, emit);
        } catch (error) {
          emit({ type: "error", message: error.message, statusCode: error.statusCode || 500 });
        }
        finished = true;
        response.end();
        return;
      }

      if (request.method === "POST" && route === "/api/terminal/cancel") {
        if (!auth.verifyCsrf(request, session)) {
          json(response, 403, { error: "Invalid CSRF token." });
          return;
        }
        const body = await readJson(request);
        const cancelled = shell.cancel(String(body.commandId || ""), session.id);
        json(response, cancelled ? 200 : 404, { cancelled });
        return;
      }

      if (request.method === "GET" && route === "/api/events") {
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive", "cache-control": "no-store, no-transform" });
        response.write(": connected\n\n");
        eventClients.set(response, session.expiresAtMs);
        request.on("close", () => eventClients.delete(response));
        return;
      }

      json(response, 404, { error: "Not found." });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      logger.error("Request failed", { route, statusCode, message: error.message });
      if (!response.headersSent) json(response, statusCode, { error: statusCode === 500 ? "Internal server error." : error.message });
      else response.end();
    }
  });

  const eventTimer = setInterval(() => {
    if (eventClients.size === 0) return;
    const data = `event: snapshot\ndata: ${JSON.stringify({ metrics: traffic.snapshot(), status: { ...diagnostics.status(), shell: shell.status(), systemNetwork: systemNetwork.snapshot() } })}\n\n`;
    for (const [client, expiresAtMs] of eventClients) {
      if (expiresAtMs <= Date.now()) {
        client.write('event: session\ndata: {"expired":true}\n\n');
        client.end();
        eventClients.delete(client);
      } else {
        client.write(data);
      }
    }
  }, 2500);
  eventTimer.unref();

  server.on("close", () => {
    clearInterval(eventTimer);
    systemNetwork.stop();
    for (const client of eventClients.keys()) client.end();
    eventClients.clear();
  });
  return { server, auth, traffic, diagnostics, logger, shell, systemNetwork };
}

function takeCommandToken(windows, sessionId) {
  const now = Date.now();
  const existing = windows.get(sessionId);
  if (!existing || existing.resetAt <= now) {
    windows.set(sessionId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (existing.count >= 30) return false;
  existing.count += 1;
  return true;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  const { server, logger, auth } = createApp();
  server.listen(port, host, () => {
    logger.info("Server Troubleshooter started", { host, port, authenticationConfigured: auth.isConfigured() });
    if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") logger.warn("The unrestricted shell is listening beyond loopback", { host });
  });
}

module.exports = { createApp };
