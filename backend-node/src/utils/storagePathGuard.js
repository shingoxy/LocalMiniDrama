// 统一的本地素材目录边界校验工具：防御绝对路径、.. 路径穿越、前缀绕过与符号链接逃逸
const fs = require('fs');
const path = require('path');

/** 获取 storage 根目录（绝对路径） */
function getStorageRoot(cfg) {
  const effectiveCfg = cfg || (() => {
    try {
      return require('../config').loadConfig();
    } catch (_) {
      return {};
    }
  })();
  const raw = effectiveCfg?.storage?.local_path || './data/storage';
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(process.cwd(), raw);
}

/** 判断字符串是否为 Windows 盘符绝对路径或 UNC 路径 */
function isWindowsAbsoluteOrUnc(value) {
  const s = String(value || '');
  return /^[a-zA-Z]:/.test(s) || s.startsWith('\\\\') || s.startsWith('//');
}

/** 安全解码 URL 路径片段，解码失败返回 null */
function safeDecodeStaticRel(rawRel) {
  try {
    return decodeURIComponent(String(rawRel || '').split(/[?#]/)[0]).replace(/^\/+/, '');
  } catch (_) {
    return null;
  }
}

/** 校验 resolvedPath 严格位于 resolvedRoot 目录内（不能等于根目录本身） */
function isStrictlyInside(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 校验目标文件严格位于 storageRoot 目录内，防御 .. 穿越、绝对路径与符号链接逃逸。
 * @param {string} storageRoot
 * @param {string} candidate
 * @param {{ allowAbsolute?: boolean, requireFile?: boolean }} [options]
 * @returns {string|null} 合法时返回规范路径（requireFile=true 时返回 realpath），否则返回 null
 */
function resolveContainedStorageFile(storageRoot, candidate, options = {}) {
  const { allowAbsolute = false, requireFile = true } = options;
  if (!storageRoot || typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  const isAbs = path.isAbsolute(trimmed) || isWindowsAbsoluteOrUnc(trimmed);
  if (!allowAbsolute && isAbs) return null;

  const resolvedRoot = path.resolve(storageRoot);
  const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const resolvedPath = isAbs ? path.resolve(trimmed) : path.resolve(resolvedRoot, trimmed);
  if (!isStrictlyInside(resolvedRoot, resolvedPath)) return null;

  if (!requireFile) {
    if (fs.existsSync(resolvedPath)) {
      try {
        const realPath = fs.realpathSync(resolvedPath);
        if (!isStrictlyInside(realRoot, realPath)) return null;
      } catch (_) {
        return null;
      }
    }
    return resolvedPath;
  }

  if (!fs.existsSync(resolvedPath)) return null;
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (_) {
    return null;
  }
  if (!stat.isFile()) return null;

  let realFile;
  try {
    realFile = fs.realpathSync(resolvedPath);
  } catch (_) {
    return null;
  }
  if (!isStrictlyInside(realRoot, realFile)) return null;
  return realFile;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/**
 * 将本地路径或本机 /static/ URL 解析为严格受限于 storageRoot 的实际文件路径。
 * 非本机 HTTP URL 一律返回 null。
 */
function resolveStorageInputToFile(storageRoot, localPathOrUrl, filesBaseUrl = '', options = {}) {
  const { allowAbsolute = false } = options;
  if (!storageRoot || typeof localPathOrUrl !== 'string') return null;
  const raw = localPathOrUrl.trim();
  if (!raw || raw.includes('\0')) return null;

  const cleanBase = filesBaseUrl ? String(filesBaseUrl).replace(/\/$/, '') : '';
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_) {
      return null;
    }
    let relRaw = null;
    if (cleanBase && (raw === cleanBase || raw.startsWith(cleanBase + '/'))) {
      relRaw = raw.slice(cleanBase.length).replace(/^\//, '');
      // 兼容 files_base_url 未带 /static 后缀但请求 URL 带 /static/ 前缀的情况
      if (!/\/static$/i.test(cleanBase) && relRaw.startsWith('static/')) {
        relRaw = relRaw.slice('static/'.length);
      }
    } else {
      if (!isLoopbackHost(parsed.hostname)) return null;
      if (parsed.pathname.startsWith('/static/')) {
        relRaw = parsed.pathname.slice('/static/'.length);
      } else {
        return null;
      }
    }
    const decoded = safeDecodeStaticRel(relRaw);
    if (!decoded) return null;
    return resolveContainedStorageFile(storageRoot, decoded.replace(/\//g, path.sep), {
      allowAbsolute: false,
      requireFile: true,
    });
  }

  if (raw.startsWith('/static/')) {
    const decoded = safeDecodeStaticRel(raw.slice('/static/'.length));
    if (!decoded) return null;
    return resolveContainedStorageFile(storageRoot, decoded.replace(/\//g, path.sep), {
      allowAbsolute: false,
      requireFile: true,
    });
  }

  if (!allowAbsolute && (raw.startsWith('/') || raw.startsWith('\\') || path.isAbsolute(raw) || isWindowsAbsoluteOrUnc(raw))) {
    return null;
  }

  const normalized = allowAbsolute && (path.isAbsolute(raw) || isWindowsAbsoluteOrUnc(raw))
    ? raw
    : raw.replace(/^\/+/, '');
  return resolveContainedStorageFile(storageRoot, normalized, {
    allowAbsolute,
    requireFile: true,
  });
}

/**
 * 校验准备写入数据库的 local_path / nsfw_local_path / ref_image 字段。
 * 拒绝绝对路径、Windows 盘符、UNC、.. 穿越、空字节及指向素材目录外的符号链接。
 */
function validateStoredLocalPath(rawValue, storageRoot, options = {}) {
  const {
    fieldName = 'local_path',
    allowHttpUrl = false,
    allowStaticPrefix = false,
  } = options;
  if (rawValue === null || rawValue === undefined) {
    return { ok: true, value: rawValue };
  }
  if (typeof rawValue !== 'string') {
    return { ok: false, error: `${fieldName} 路径非法：必须为字符串` };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: true, value: rawValue === '' ? null : rawValue };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: `${fieldName} 路径非法：包含非法字符` };
  }
  if (allowHttpUrl && /^https?:\/\//i.test(trimmed)) {
    return { ok: true, value: trimmed };
  }

  let candidate = trimmed;
  let keepStaticPrefix = false;
  if (allowStaticPrefix && trimmed.startsWith('/static/')) {
    const decoded = safeDecodeStaticRel(trimmed.slice('/static/'.length));
    if (!decoded) {
      return { ok: false, error: `${fieldName} 路径非法：仅允许素材目录内的相对路径` };
    }
    candidate = decoded;
    keepStaticPrefix = true;
  }

  if (
    candidate.startsWith('/') ||
    candidate.startsWith('\\') ||
    path.isAbsolute(candidate) ||
    isWindowsAbsoluteOrUnc(candidate)
  ) {
    return { ok: false, error: `${fieldName} 路径非法：仅允许素材目录内的相对路径` };
  }

  const root = storageRoot || getStorageRoot();
  const checked = resolveContainedStorageFile(root, candidate.replace(/\//g, path.sep), {
    allowAbsolute: false,
    requireFile: false,
  });
  if (!checked) {
    return { ok: false, error: `${fieldName} 路径非法：仅允许素材目录内的相对路径` };
  }
  return {
    ok: true,
    value: keepStaticPrefix ? trimmed : trimmed,
  };
}

/** 校验 extra_images 字段（支持 null / 空串 / 数组 / JSON 数组字符串） */
function validateExtraImagesInput(rawValue, storageRoot) {
  if (rawValue === null || rawValue === undefined) {
    return { ok: true, value: rawValue };
  }
  let items;
  if (Array.isArray(rawValue)) {
    items = rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) {
        return { ok: false, error: 'extra_images 格式非法：必须为数组或 JSON 数组字符串' };
      }
      items = parsed;
    } catch (_) {
      return { ok: false, error: 'extra_images 格式非法：无法解析 JSON' };
    }
  } else {
    return { ok: false, error: 'extra_images 格式非法：必须为数组或 JSON 数组字符串' };
  }

  for (const item of items) {
    if (item == null || item === '') continue;
    const rawStr = typeof item === 'string' ? item : (typeof item === 'object' ? (item.local_path || item.url || '') : null);
    if (rawStr === null) {
      return { ok: false, error: 'extra_images 项格式非法' };
    }
    if (!rawStr) continue;
    const check = validateStoredLocalPath(rawStr, storageRoot, {
      fieldName: 'extra_images',
      allowHttpUrl: true,
      allowStaticPrefix: true,
    });
    if (!check.ok) return check;
  }
  return { ok: true, value: rawValue };
}

/** 创建带 400 statusCode 的路径校验错误 */
function createPathValidationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

module.exports = {
  getStorageRoot,
  safeDecodeStaticRel,
  resolveContainedStorageFile,
  resolveStorageInputToFile,
  validateStoredLocalPath,
  validateExtraImagesInput,
  createPathValidationError,
};
