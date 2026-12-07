const crypto = require("node:crypto");

const COOKIE_NAME = "ops_session";

class AuthManager {
  constructor({ username, passwordHash, sessionMinutes = 60, logger }) {
    this.username = normalizeUsername(username);
    this.passwordHash = normalizeHash(passwordHash);
    this.sessionMs = Math.max(5, Math.min(sessionMinutes, 480)) * 60_000;
    this.logger = logger;
    this.sessions = new Map();
    this.attempts = new Map();
  }

  isConfigured() {
    return Boolean(this.username && this.passwordHash);
  }

  login(username, password, ipAddress) {
    if (!this.isConfigured()) {
      return { ok: false, statusCode: 503, error: "Run npm run configure before signing in." };
    }
    const now = Date.now();
    const attempt = this.attempts.get(ipAddress);
    if (attempt && attempt.blockedUntil > now) {
      return { ok: false, statusCode: 429, error: "Too many failed attempts.", retryAfter: Math.ceil((attempt.blockedUntil - now) / 1000) };
    }

    const candidatePassword = crypto.createHash("sha256").update(password, "utf8").digest();
    const expectedPassword = Buffer.from(this.passwordHash, "hex");
    const candidateUsername = Buffer.from(username, "utf8");
    const expectedUsername = Buffer.from(this.username, "utf8");
    const passwordValid = candidatePassword.length === expectedPassword.length && crypto.timingSafeEqual(candidatePassword, expectedPassword);
    const usernameValid = candidateUsername.length === expectedUsername.length && crypto.timingSafeEqual(candidateUsername, expectedUsername);
    const valid = passwordValid && usernameValid;
    if (!valid) {
      const next = attempt && attempt.resetAt > now
        ? { ...attempt, count: attempt.count + 1 }
        : { count: 1, resetAt: now + 15 * 60_000, blockedUntil: 0 };
      if (next.count >= 8) next.blockedUntil = now + 15 * 60_000;
      this.attempts.set(ipAddress, next);
      this.logger?.warn("Rejected login", { ipAddress: maskIp(ipAddress), failures: next.count });
      return { ok: false, statusCode: 401, error: "Invalid username or password." };
    }

    this.attempts.delete(ipAddress);
    this.prune();
    const token = crypto.randomBytes(32).toString("base64url");
    const session = {
      id: crypto.randomUUID(),
      csrfToken: crypto.randomBytes(24).toString("base64url"),
      expiresAt: new Date(now + this.sessionMs).toISOString(),
      expiresAtMs: now + this.sessionMs,
      cwd: process.cwd(),
    };
    this.sessions.set(token, session);
    this.logger?.info("Administrator signed in", { ipAddress: maskIp(ipAddress) });
    return { ok: true, token, session };
  }

  authenticate(request) {
    const token = parseCookies(request.headers.cookie || "")[COOKIE_NAME];
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAtMs <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  verifyCsrf(request, session) {
    if (!session) return false;
    const supplied = request.headers["x-csrf-token"];
    if (typeof supplied !== "string") return false;
    const actual = Buffer.from(supplied);
    const expected = Buffer.from(session.csrfToken);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  logout(request) {
    const token = parseCookies(request.headers.cookie || "")[COOKIE_NAME];
    if (token) this.sessions.delete(token);
  }

  createCookie(token, secure) {
    const attributes = [`${COOKIE_NAME}=${token}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.floor(this.sessionMs / 1000)}`];
    if (secure) attributes.push("Secure");
    return attributes.join("; ");
  }

  clearCookie() {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  prune() {
    const now = Date.now();
    for (const [token, session] of this.sessions) {
      if (session.expiresAtMs <= now) this.sessions.delete(token);
    }
    for (const [ipAddress, attempt] of this.attempts) {
      if (attempt.resetAt <= now && attempt.blockedUntil <= now) this.attempts.delete(ipAddress);
    }
  }
}

function normalizeHash(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function normalizeUsername(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length >= 1 && normalized.length <= 64 ? normalized : null;
}

function parseCookies(header) {
  const cookies = {};
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 1) continue;
    cookies[item.slice(0, separator).trim()] = item.slice(separator + 1).trim();
  }
  return cookies;
}

function maskIp(value) {
  if (!value) return "unknown";
  if (value.includes(".")) return value.replace(/\.\d+$/, ".x");
  if (value.includes(":")) return `${value.split(":").slice(0, 3).join(":")}:…`;
  return value;
}

module.exports = { AuthManager, maskIp };
