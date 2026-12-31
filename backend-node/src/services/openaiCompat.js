'use strict';

// OpenAI 兼容协议加固工具：API Key 清洗、Base URL/端点规范化、HTTP 200 错误信封识别、SSE 增量解析与下线模型过滤
const { StringDecoder } = require('string_decoder');

const INACTIVE_MODEL_STATUSES = new Set(['deprecated', 'disabled', 'offline', 'retired', 'unavailable']);

/**
 * 清洗 API Key：剔除首尾空白、换行符与用户误粘贴的 "Bearer " 前缀，
 * 避免 Node http.request 因控制字符抛 ERR_INVALID_CHAR 或发送 "Bearer Bearer ..." 导致 401。
 */
function normalizeBearerApiKey(rawKey) {
  if (rawKey == null) return '';
  let cleaned = String(rawKey).replace(/[\r\n]+/g, '').trim();
  cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
  return cleaned;
}

/**
 * 规范化 OpenAI 兼容 Base URL：去除首尾空白、末尾斜杠，以及误粘进 Base URL 的 /chat/completions 后缀。
 */
function normalizeOpenAiBaseUrl(baseUrl) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) {
    base = base.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  }
  return base;
}

/**
 * 拼接 OpenAI 兼容 Chat Completions 请求地址：
 * - 若 base_url 已含 /chat/completions 且未自定义其他 endpoint，不重复追加；
 * - 若 base_url 已以 /v1 结尾且 endpoint 以 /v1/ 开头，自动去重重叠的 /v1。
 */
function buildOpenAiChatUrl(baseUrl, endpoint) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  let ep = String(endpoint || '').trim();
  if (!ep) ep = '/chat/completions';
  if (!ep.startsWith('/')) ep = '/' + ep;

  if (/\/chat\/completions$/i.test(base) && /\/chat\/completions$/i.test(ep)) {
    if (ep.toLowerCase() === '/chat/completions') {
      return base;
    }
    base = base.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  }

  if (/\/v1$/i.test(base) && /^\/v1\//i.test(ep)) {
    ep = ep.slice(3);
  }
  return base + ep;
}

/**
 * 识别网关在 HTTP 200 JSON 或 SSE 帧内返回的 {"error": ...} 错误信封。
 * 当响应已包含非空 choices 时不视为错误信封。
 */
function extractOpenAiErrorEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (Array.isArray(payload.choices) && payload.choices.length > 0) return null;
  const err = payload.error;
  if (err == null || err === false) return null;
  if (typeof err === 'string') {
    const msg = err.trim();
    return msg || null;
  }
  if (typeof err === 'object') {
    const rawMsg = err.message ?? err.msg ?? err.detail ?? '';
    const code = err.code ?? err.type ?? '';
    const msg = typeof rawMsg === 'string' ? rawMsg.trim() : '';
    const codeStr = typeof code === 'string' || typeof code === 'number' ? String(code).trim() : '';
    if (msg && codeStr && !msg.toLowerCase().includes(codeStr.toLowerCase())) {
      return `${msg} (${codeStr})`;
    }
    if (msg) return msg;
    if (codeStr) return codeStr;
    try {
      const serialized = JSON.stringify(err);
      return serialized && serialized !== '{}' ? serialized : 'Unknown upstream error';
    } catch (_) {
      return 'Unknown upstream error';
    }
  }
  return String(err);
}

/**
 * 创建增量 OpenAI SSE 流式解析器：
 * - 使用 StringDecoder 解码跨 TCP 分片的 UTF-8 多字节中文字符，防止出现 U+FFFD 乱码；
 * - 流结束（finish）时自动冲刷未以 \n 结尾的尾部 data: 帧，避免 JSON 模式末尾括号丢失；
 * - 捕获 HTTP 200 流内 data: {"error": ...} 与非流式 JSON {"error": ...} 错误并抛出明确异常；
 * - 当推理模型仅流式输出 reasoning_content 时兜底保留文本。
 */
function createOpenAiSseParser(onProgress = null) {
  const decoder = new StringDecoder('utf8');
  let accumulated = '';
  let reasoningAccumulated = '';
  let sseBuffer = '';
  let rawBody = '';
  let firstToken = true;

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let evt;
    try {
      evt = JSON.parse(data);
    } catch (_) {
      return;
    }
    const errMsg = extractOpenAiErrorEnvelope(evt);
    if (errMsg) {
      throw new Error(`HTTP 200 upstream error: ${errMsg}`);
    }
    const choice = evt.choices?.[0];
    const delta = choice?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
      if (firstToken) {
        firstToken = false;
        if (onProgress) onProgress(0, 'first_token', '');
      }
      accumulated += delta;
      if (onProgress) onProgress(accumulated.length, null, accumulated);
      return;
    }
    const reasoningDelta = choice?.delta?.reasoning_content;
    if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
      reasoningAccumulated += reasoningDelta;
    }
  }

  function push(chunk) {
    const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk ?? '');
    if (!text) return;
    rawBody += text;
    sseBuffer += text;
    const lines = sseBuffer.split('\n');
    sseBuffer = lines.pop();
    for (const line of lines) {
      processLine(line);
    }
  }

  function finish() {
    const tail = decoder.end();
    if (tail) {
      rawBody += tail;
      sseBuffer += tail;
    }
    if (sseBuffer.trim()) {
      const remaining = sseBuffer;
      sseBuffer = '';
      processLine(remaining);
    } else {
      sseBuffer = '';
    }

    if (!accumulated && rawBody.trim()) {
      try {
        const json = JSON.parse(rawBody);
        const errMsg = extractOpenAiErrorEnvelope(json);
        if (errMsg) {
          throw new Error(`HTTP 200 upstream error: ${errMsg}`);
        }
        const content =
          json.choices?.[0]?.message?.content ||
          json.choices?.[0]?.message?.reasoning_content ||
          '';
        if (typeof content === 'string' && content) {
          accumulated = content;
          if (onProgress) onProgress(accumulated.length, 'first_token', accumulated);
        }
      } catch (err) {
        if (err && String(err.message || '').startsWith('HTTP 200 upstream error:')) {
          throw err;
        }
      }
    }

    if (!accumulated && reasoningAccumulated) {
      accumulated = reasoningAccumulated;
      if (onProgress) onProgress(accumulated.length, 'first_token', accumulated);
    }

    return accumulated;
  }

  return { push, finish };
}

/** 判断 OpenAI /models 条目是否已被上游标记为下线或不可用 */
function isInactiveOpenAiModelItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.available === false || item.deprecated === true || Boolean(item.deprecated_at)) {
    return true;
  }
  const status = String(item.status || '').trim().toLowerCase();
  return Boolean(status && INACTIVE_MODEL_STATUSES.has(status));
}

module.exports = {
  normalizeBearerApiKey,
  normalizeOpenAiBaseUrl,
  buildOpenAiChatUrl,
  extractOpenAiErrorEnvelope,
  createOpenAiSseParser,
  isInactiveOpenAiModelItem,
};
