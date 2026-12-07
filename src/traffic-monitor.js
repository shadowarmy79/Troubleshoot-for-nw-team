const { maskIp } = require("./auth");

class TrafficMonitor {
  constructor() {
    this.startedAt = new Date().toISOString();
    this.activeRequests = 0;
    this.totals = { requests: 0, inboundBytes: 0, outboundBytes: 0, clientErrors: 0, serverErrors: 0, totalDurationMs: 0 };
    this.buckets = new Map();
    this.recent = [];
    this.routes = new Map();
  }

  begin() { this.activeRequests += 1; }

  finish(record) {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.totals.requests += 1;
    this.totals.inboundBytes += record.inboundBytes;
    this.totals.outboundBytes += record.outboundBytes;
    this.totals.totalDurationMs += record.durationMs;
    if (record.statusCode >= 400 && record.statusCode < 500) this.totals.clientErrors += 1;
    if (record.statusCode >= 500) this.totals.serverErrors += 1;

    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const bucket = this.buckets.get(minute) || { timestamp: new Date(minute).toISOString(), requests: 0, inboundBytes: 0, outboundBytes: 0, errors: 0, durationMs: 0 };
    bucket.requests += 1;
    bucket.inboundBytes += record.inboundBytes;
    bucket.outboundBytes += record.outboundBytes;
    bucket.durationMs += record.durationMs;
    if (record.statusCode >= 400) bucket.errors += 1;
    this.buckets.set(minute, bucket);

    const routeKey = `${record.method} ${record.route}`;
    const routeStats = this.routes.get(routeKey) || { route: routeKey, requests: 0, bytes: 0, errors: 0 };
    routeStats.requests += 1;
    routeStats.bytes += record.inboundBytes + record.outboundBytes;
    if (record.statusCode >= 400) routeStats.errors += 1;
    this.routes.set(routeKey, routeStats);

    this.recent.unshift({ timestamp: new Date().toISOString(), method: record.method, route: record.route, statusCode: record.statusCode, durationMs: Math.round(record.durationMs * 10) / 10, inboundBytes: record.inboundBytes, outboundBytes: record.outboundBytes, clientIp: maskIp(record.clientIp) });
    if (this.recent.length > 80) this.recent.pop();
    this.prune();
  }

  snapshot() {
    const averageDurationMs = this.totals.requests ? this.totals.totalDurationMs / this.totals.requests : 0;
    const recentDurations = this.recent.map((item) => item.durationMs).sort((a, b) => a - b);
    const p95Index = Math.max(0, Math.ceil(recentDurations.length * 0.95) - 1);
    return {
      startedAt: this.startedAt,
      activeRequests: this.activeRequests,
      totals: { ...this.totals, averageDurationMs: Math.round(averageDurationMs * 10) / 10, p95DurationMs: recentDurations[p95Index] || 0 },
      timeline: this.timeline(30),
      recent: this.recent.slice(0, 30),
      topRoutes: [...this.routes.values()].sort((a, b) => b.requests - a.requests).slice(0, 8),
    };
  }

  timeline(minutes) {
    const result = [];
    const current = Math.floor(Date.now() / 60_000) * 60_000;
    for (let offset = minutes - 1; offset >= 0; offset -= 1) {
      const timestamp = current - offset * 60_000;
      result.push(this.buckets.get(timestamp) || { timestamp: new Date(timestamp).toISOString(), requests: 0, inboundBytes: 0, outboundBytes: 0, errors: 0, durationMs: 0 });
    }
    return result;
  }

  prune() {
    const cutoff = Date.now() - 2 * 60 * 60_000;
    for (const timestamp of this.buckets.keys()) if (timestamp < cutoff) this.buckets.delete(timestamp);
  }
}

module.exports = { TrafficMonitor };
