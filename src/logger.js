class RingLogger {
  constructor(limit = 300) {
    this.limit = limit;
    this.entries = [];
  }

  info(message, metadata = {}) { this.add("info", message, metadata); }
  warn(message, metadata = {}) { this.add("warn", message, metadata); }
  error(message, metadata = {}) { this.add("error", message, metadata); }

  add(level, message, metadata) {
    const entry = { timestamp: new Date().toISOString(), level, message: String(message), metadata: sanitizeMetadata(metadata) };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.shift();
    const output = `[${entry.timestamp}] ${level.toUpperCase()} ${entry.message}`;
    if (level === "error") console.error(output, entry.metadata);
    else if (level === "warn") console.warn(output, entry.metadata);
    else console.log(output, entry.metadata);
  }

  list(limit = 100) {
    return this.entries.slice(-limit).reverse();
  }
}

function sanitizeMetadata(metadata) {
  const safe = {};
  for (const [key, value] of Object.entries(metadata || {})) {
    safe[key] = /password|secret|token|cookie|authorization/i.test(key)
      ? "[redacted]"
      : typeof value === "string" ? value.slice(0, 500) : value;
  }
  return safe;
}

module.exports = { RingLogger };
