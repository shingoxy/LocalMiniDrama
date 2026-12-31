// 统一的远程 URL SSRF 防护工具：DNS 解析判内网、逐跳重定向重校验、端点与 ComfyUI 地址安全检查
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');

// 模块加载时捕获原生 fetch，用于区分生产直连（钉住 DNS IP）与单测 mock global.fetch
const NATIVE_FETCH = globalThis.fetch;

/** 生成钉住首次 DNS 校验 IP 的 lookup 回调，兼容 Node 24 的 all:true 调用约定 */
function createPinnedLookup(pinnedAddr) {
  return (_hostname, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (opts && opts.all) {
      return cb(null, [{ address: pinnedAddr.address, family: pinnedAddr.family }]);
    }
    return cb(null, pinnedAddr.address, pinnedAddr.family);
  };
}

/** 规范化请求头并确保 Host 头保留原始域名（避免 SNI/虚拟主机失配） */
function normalizeRequestHeaders(rawHeaders, hostHeader) {
  const out = {};
  if (rawHeaders) {
    if (typeof rawHeaders.forEach === 'function') {
      rawHeaders.forEach((value, key) => {
        out[key] = value;
      });
    } else if (Array.isArray(rawHeaders)) {
      for (const entry of rawHeaders) {
        if (Array.isArray(entry) && entry.length >= 2) {
          out[entry[0]] = entry[1];
        }
      }
    } else if (typeof rawHeaders === 'object') {
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (value !== undefined) out[key] = value;
      }
    }
  }
  const hasHost = Object.keys(out).some((k) => k.toLowerCase() === 'host');
  if (!hasHost && hostHeader) {
    out.Host = hostHeader;
  }
  return out;
}

/**
 * 通过 Node 原生 http/https 模块发起单跳请求，并钉住首次 DNS 校验得到的 IP。
 * 返回与 fetch Response 兼容的对象。
 */
function requestWithPinnedAddress(parsed, init = {}, pinnedAddr = null, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const signal = init.signal || null;
    if (signal?.aborted) {
      return reject(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    }

    const mod = parsed.protocol === 'https:' ? https : http;
    const method = String(init.method || 'GET').toUpperCase();
    const headers = normalizeRequestHeaders(init.headers, parsed.host);

    let bodyBuf = null;
    if (init.body != null) {
      if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
      else bodyBuf = Buffer.from(String(init.body), 'utf8');
      const hasContentLength = Object.keys(headers).some((k) => k.toLowerCase() === 'content-length');
      if (!hasContentLength) headers['Content-Length'] = bodyBuf.length;
    }

    const hostLiteral = normalizeHostname(parsed.hostname);
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      autoSelectFamily: false,
      ...(pinnedAddr ? { lookup: createPinnedLookup(pinnedAddr) } : {}),
      ...(parsed.protocol === 'https:' && !net.isIP(hostLiteral) ? { servername: parsed.hostname } : {}),
    };

    let settled = false;
    let timer = null;
    let req = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
      req?.destroy(err);
      settleReject(err);
    };

    req = mod.request(reqOptions, (res) => {
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else if (v !== undefined) {
          respHeaders.set(k, String(v));
        }
      }
      const status = res.statusCode || 0;
      const makeResponse = (buf) => ({
        ok: status >= 200 && status < 300,
        status,
        statusText: res.statusMessage || '',
        headers: respHeaders,
        async text() {
          return buf.toString('utf8');
        },
        async json() {
          return JSON.parse(buf.toString('utf8'));
        },
        async arrayBuffer() {
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
      });

      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        settleResolve(makeResponse(Buffer.alloc(0)));
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => settleResolve(makeResponse(Buffer.concat(chunks))));
      res.on('error', (err) => settleReject(err));
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    } else if (timeoutMs > 0) {
      timer = setTimeout(() => {
        req?.destroy();
        settleReject(new Error(`Request timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    req.on('error', (err) => settleReject(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// 可注入依赖对象，便于离线单测替换 lookup / pinnedRequest
const defaultDeps = {
  lookup: dns.promises.lookup.bind(dns.promises),
  pinnedRequest: requestWithPinnedAddress,
};

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/** 获取本服务自身监听端口（避免端点校验打回自身产生回路） */
function getSelfServerPort() {
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort > 0) return envPort;
  try {
    const cfg = require('../config').loadConfig();
    const cfgPort = Number(cfg?.server?.port);
    if (Number.isInteger(cfgPort) && cfgPort > 0) return cfgPort;
  } catch (_) {}
  return 5679;
}

function getEffectivePort(parsedUrl) {
  if (parsedUrl.port) return Number(parsedUrl.port);
  return parsedUrl.protocol === 'https:' ? 443 : 80;
}

/** 判断 IPv4 地址是否属于未指定、回环、私网、链路本地/元数据、CGNAT 或保留段 */
function isDisallowedIpv4(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 10) return true;                                 // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                                // 127.0.0.0/8
  if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 (链路本地/云元数据)
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true;          // 192.0.0.0/24
  if (a === 192 && b === 168) return true;                   // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15 (基准测试)
  if (a >= 224) return true;                                 // 224.0.0.0/4 组播 & 240.0.0.0/4 保留
  return false;
}

/** 将 IPv6 字符串展开为 8 个 16 位整数 */
function expandIpv6(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase().split('%')[0];
  if (!ip) return null;
  // 处理结尾内嵌 IPv4，如 ::ffff:127.0.0.1
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4Part = ip.slice(lastColon + 1);
    const v4Nums = v4Part.split('.').map(Number);
    if (v4Nums.length !== 4 || v4Nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4Nums[0] << 8) | v4Nums[1]).toString(16);
    const lo = ((v4Nums[2] << 8) | v4Nums[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fillCount = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fillCount < 0) return null;
  const groups = halves.length === 2
    ? [...left, ...Array(fillCount).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;
  const words = groups.map((g) => parseInt(g, 16));
  if (words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) return null;
  return words;
}

/** 判断 IP 地址（IPv4 或 IPv6）是否被禁止用于远程下载 */
function isDisallowedIpAddress(ip) {
  const clean = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(clean);
  if (version === 4) return isDisallowedIpv4(clean);
  if (version !== 6) return true;
  const words = expandIpv6(clean);
  if (!words) return true;
  const allZero = words.every((w) => w === 0);
  if (allZero) return true;                                  // ::
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true; // ::1
  // IPv4-mapped IPv6 (::ffff:a.b.c.d 或 ::ffff:xxxx:yyyy)
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isDisallowedIpv4(v4);
  }
  // IPv4-compatible IPv6 (::a.b.c.d)
  if (words.slice(0, 6).every((w) => w === 0)) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isDisallowedIpv4(v4);
  }
  if ((words[0] & 0xfe00) === 0xfc00) return true;           // fc00::/7 (ULA)
  if ((words[0] & 0xffc0) === 0xfe80) return true;           // fe80::/10 (链路本地)
  if ((words[0] & 0xff00) === 0xff00) return true;           // ff00::/8 (组播)
  return false;
}

/** 识别本机回环主机名 */
function isLoopbackHost(hostname) {
  const h = normalizeHostname(hostname);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/** 识别云元数据、链路本地或未指定地址主机 */
function isMetadataOrLinkLocalHost(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (h === '0.0.0.0' || h === '::' || h === 'metadata.google.internal' || h === 'metadata') return true;
  if (/^169\.254\./.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  if (net.isIP(h) === 6) {
    const words = expandIpv6(h);
    if (words && words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
      const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
      return isMetadataOrLinkLocalHost(v4);
    }
    if (words && (words[0] & 0xffc0) === 0xfe80) return true;
    if (words && words.every((w) => w === 0)) return true;
  }
  return false;
}

/** 仅根据主机名字面值判断是否被禁止（兼容旧同步调用） */
function isDisallowedHostnameLiteral(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal' ||
    h === 'metadata'
  ) {
    return true;
  }
  if (net.isIP(h)) {
    return isDisallowedIpAddress(h);
  }
  return false;
}

/**
 * 校验远程 URL 是否安全（拒绝非 HTTP(S)、凭据、内网/回环/元数据字面量及 DNS 解析结果）。
 * @returns {Promise<{ parsed: URL, addresses: Array<{ address: string, family: number }> }>}
 */
async function assertSafeRemoteUrl(rawUrl, options = {}) {
  const {
    allowLoopback = false,
    skipDnsLookup = false,
    rejectSelfPort = false,
    lookup = defaultDeps.lookup,
  } = options;

  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl || ''));
  } catch (_) {
    throw new Error('无效的远程 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不允许的协议: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('不允许包含凭据的远程 URL');
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) throw new Error('远程 URL 缺少主机名');
  if (isMetadataOrLinkLocalHost(host)) {
    throw new Error(`已拦截不安全的目标主机: ${host}`);
  }

  const isLoopback = isLoopbackHost(host);
  if (isLoopback) {
    if (!allowLoopback) {
      throw new Error(`已拦截本机回环地址: ${host}`);
    }
    if (rejectSelfPort && getEffectivePort(parsed) === getSelfServerPort()) {
      throw new Error(`禁止指向本服务自身端口: ${getEffectivePort(parsed)}`);
    }
    return { parsed, addresses: [] };
  }

  if (isDisallowedHostnameLiteral(host)) {
    throw new Error(`已拦截内网或保留地址: ${host}`);
  }

  const ipVersion = net.isIP(host);
  if (ipVersion) {
    return { parsed, addresses: [{ address: host, family: ipVersion }] };
  }

  if (skipDnsLookup) {
    return { parsed, addresses: [] };
  }

  const results = await lookup(host, { all: true, verbatim: true });
  const list = Array.isArray(results) ? results : (results ? [results] : []);
  if (!list.length) {
    throw new Error(`无法解析目标主机: ${host}`);
  }
  for (const item of list) {
    const addr = item?.address;
    if (!addr || isDisallowedIpAddress(addr)) {
      throw new Error(`已拦截解析到内网或保留地址的目标主机: ${host}`);
    }
  }
  return { parsed, addresses: list };
}

/**
 * 校验 AI 配置或 ComfyUI 端点地址：
 * 允许本机回环（兼容本地 Strata/Ollama/ComfyUI），但拒绝云元数据、链路本地、本服务自身端口与非回环内网地址。
 */
async function assertSafeEndpointUrl(rawUrl, options = {}) {
  const {
    allowLoopback = true,
    rejectSelfPort = true,
    requireRootPath = false,
    requireNonPrivilegedLoopbackPort = false,
    skipDnsLookup = false,
    lookup = defaultDeps.lookup,
  } = options;

  const { parsed, addresses } = await assertSafeRemoteUrl(rawUrl, {
    allowLoopback,
    rejectSelfPort,
    skipDnsLookup,
    lookup,
  });

  if (requireRootPath) {
    if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
      throw new Error('服务地址不能包含路径、查询参数或锚点');
    }
  }
  if (requireNonPrivilegedLoopbackPort && isLoopbackHost(parsed.hostname)) {
    const port = getEffectivePort(parsed);
    if (port < 1024) {
      throw new Error(`不允许指向本机特权端口: ${port}`);
    }
  }
  return { parsed, addresses };
}

function shouldSkipDnsForGoogleProxy(urlStr, db, useGoogleProxy) {
  if (!useGoogleProxy) return false;
  try {
    const googleProxyService = require('../services/googleProxyService');
    if (!googleProxyService.isProxyTargetUrl(urlStr)) return false;
    return googleProxyService.resolveGoogleProxy(db).mode !== 'direct';
  } catch (_) {
    return false;
  }
}

/**
 * 带逐跳 SSRF 校验与 DNS 判内网的安全 fetch。
 * 每一次重定向都会重新校验目标主机与 DNS 结果，不会自动跟随到内网或云元数据地址。
 */
async function fetchSafeRemoteUrl(rawUrl, init = {}, options = {}) {
  const {
    maxRedirects = 5,
    timeoutMs = 60000,
    db = null,
    useGoogleProxy = false,
    getHeadersForUrl = null,
    allowLoopback = false,
    forcePinnedHttp = false,
    lookup = defaultDeps.lookup,
    pinnedRequest = defaultDeps.pinnedRequest,
  } = options;

  let target = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl || ''));
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const targetStr = target.toString();
    const skipDnsLookup = shouldSkipDnsForGoogleProxy(targetStr, db, useGoogleProxy);
    const { parsed, addresses } = await assertSafeRemoteUrl(targetStr, {
      allowLoopback,
      skipDnsLookup,
      lookup,
    });

    const headers = typeof getHeadersForUrl === 'function'
      ? getHeadersForUrl(target)
      : init.headers;
    const reqInit = {
      ...init,
      ...(headers !== undefined ? { headers } : {}),
      redirect: 'manual',
    };
    if (!reqInit.signal && timeoutMs > 0) {
      reqInit.signal = AbortSignal.timeout(timeoutMs);
    }

    let googleProxyService = null;
    let proxyAgent = undefined;
    if (useGoogleProxy) {
      googleProxyService = require('../services/googleProxyService');
      proxyAgent = googleProxyService.getAgentForUrl(targetStr, db);
    }

    let res;
    if (proxyAgent) {
      res = await googleProxyService.fetchWithGoogleProxy(targetStr, reqInit, db, { timeoutMs });
    } else if (!forcePinnedHttp && globalThis.fetch !== NATIVE_FETCH) {
      res = await fetch(targetStr, reqInit);
    } else {
      res = await pinnedRequest(parsed, reqInit, addresses[0] || null, timeoutMs);
    }

    if (res.status < 300 || res.status >= 400) {
      return res;
    }
    const location = res.headers?.get?.('location');
    if (!location) {
      return res;
    }
    if (hop >= maxRedirects) {
      throw new Error('Too many redirects');
    }
    try {
      await res.arrayBuffer();
    } catch (_) {}
    target = new URL(location, target);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error(`不允许的重定向协议: ${target.protocol}`);
    }
  }
  throw new Error('Too many redirects');
}

module.exports = {
  defaultDeps,
  normalizeHostname,
  getSelfServerPort,
  isDisallowedIpv4,
  isDisallowedIpAddress,
  isLoopbackHost,
  isMetadataOrLinkLocalHost,
  isDisallowedHostnameLiteral,
  createPinnedLookup,
  requestWithPinnedAddress,
  assertSafeRemoteUrl,
  assertSafeEndpointUrl,
  fetchSafeRemoteUrl,
};
