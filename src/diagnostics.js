const os = require("node:os");

class Diagnostics {
  status() {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    return {
      timestamp: new Date().toISOString(),
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        platform: `${process.platform}/${process.arch}`,
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          rss: memory.rss,
          heapUsed: memory.heapUsed,
          heapTotal: memory.heapTotal,
          external: memory.external,
        },
        cpuMicros: { user: cpu.user, system: cpu.system },
      },
      host: {
        hostname: os.hostname(),
        uptimeSeconds: Math.floor(os.uptime()),
        loadAverage: os.loadavg(),
        totalMemory: os.totalmem(),
        freeMemory: os.freemem(),
        cpuCount: os.cpus().length,
      },
    };
  }
}

module.exports = { Diagnostics };
