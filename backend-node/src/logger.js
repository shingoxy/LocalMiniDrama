const fs = require('fs');
const path = require('path');
const { redactSecrets } = require('./utils/redactSecrets');

// 内存环形日志缓冲（保留最近 500 条已脱敏日志，供前端「后台日志」面板实时查看）
const MAX_RING_LOGS = 500;
const logBuffer = [];
let nextLogId = 1;

function pushRingLog(level, msg, line) {
  const entry = {
    id: nextLogId++,
    time: new Date().toISOString(),
    level,
    msg: redactSecrets(String(msg ?? '')),
    line: line.trimEnd(),
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_RING_LOGS) {
    logBuffer.splice(0, logBuffer.length - MAX_RING_LOGS);
  }
}

function getRecentLogs({ sinceId = 0, limit = 200 } = {}) {
  const since = Math.max(0, Number(sinceId) || 0);
  const lim = Math.min(MAX_RING_LOGS, Math.max(1, Number(limit) || 200));
  const filtered = since > 0 ? logBuffer.filter((item) => item.id > since) : logBuffer;
  return {
    logs: filtered.slice(-lim),
    latest_id: nextLogId - 1,
  };
}

function clearLogs() {
  logBuffer.length = 0;
  return { latest_id: nextLogId - 1 };
}

// 简单 logger，和 Go 端行为接近；若设置 LOG_FILE 则同时追加到该文件（便于打包 exe 双击时查日志）
function log(level, msg, ...args) {
  const time = new Date().toISOString();
  let rest = '';
  if (args.length && typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0])) {
    rest = ' ' + JSON.stringify(args[0]);
  } else if (args.length) {
    rest = ' ' + args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  }
  const line = redactSecrets(`${time} [${level}] ${msg}${rest}\n`);
  pushRingLog(level, msg, line);
  try {
    console.log(line.trimEnd());
  } catch (_) {}
  const logFile = process.env.LOG_FILE;
  if (logFile) {
    try {
      const dir = path.dirname(logFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(logFile, line);
    } catch (_) {}
  }
}

module.exports = {
  info(msg, ...args) {
    log('INFO', msg, ...args);
  },
  infow(msg, ...args) {
    log('INFO', msg, ...args);
  },
  warn(msg, ...args) {
    log('WARN', msg, ...args);
  },
  warnw(msg, ...args) {
    log('WARN', msg, ...args);
  },
  error(msg, ...args) {
    log('ERROR', msg, ...args);
  },
  errorw(msg, ...args) {
    log('ERROR', msg, ...args);
  },
  getRecentLogs,
  clearLogs,
};
