const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');

const openaiCompat = require('../src/services/openaiCompat');
const aiClient = require('../src/services/aiClient');
const aiConfigService = require('../src/services/aiConfigService');
const remoteUrlGuard = require('../src/utils/remoteUrlGuard');

const originalHttpRequest = http.request;
const originalFetch = global.fetch;
const originalListConfigs = aiConfigService.listConfigs;
const originalLookup = remoteUrlGuard.defaultDeps.lookup;

afterEach(() => {
  http.request = originalHttpRequest;
  global.fetch = originalFetch;
  aiConfigService.listConfigs = originalListConfigs;
  remoteUrlGuard.defaultDeps.lookup = originalLookup;
});

function installMockHttpRequest(responder) {
  const captured = [];
  http.request = (options, callback) => {
    const req = new EventEmitter();
    const bodyChunks = [];
    req.destroyed = false;
    req.write = (chunk) => {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    req.destroy = () => {
      req.destroyed = true;
    };
    req.end = () => {
      const rawBody = Buffer.concat(bodyChunks).toString('utf-8');
      captured.push({ options, rawBody });
      const res = new EventEmitter();
      res.statusCode = 200;
      process.nextTick(() => {
        responder({ req, res, options, rawBody, index: captured.length - 1 }, callback);
      });
    };
    return req;
  };
  return captured;
}

describe('OpenAI-compatible SSE, URL, credential, and /models hardening', () => {
  it('flushes trailing SSE data frames that omit a final newline on stream EOF', async () => {
    installMockHttpRequest(({ res }, cb) => {
      res.statusCode = 200;
      cb(res);
      res.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"{\\"shots\\":["}}]}\n\n'));
      res.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"{\\"id\\":1}]}"}}]}'));
      res.emit('end');
    });

    const out = await aiClient.postJSONStream('http://gateway.local/v1/chat/completions', {}, { model: 'deepseek-chat' });
    assert.equal(out.status, 200);
    assert.equal(out.body, '{"shots":[{"id":1}]}');
  });

  it('decodes multi-byte UTF-8 Chinese characters split across TCP Buffer chunks without U+FFFD corruption', async () => {
    const frameBuf = Buffer.from('data: {"choices":[{"delta":{"content":"短剧分镜测试"}}]}\n\ndata: [DONE]\n\n', 'utf-8');
    const idx = frameBuf.indexOf(Buffer.from('短', 'utf-8'));
    const part1 = frameBuf.subarray(0, idx + 1);
    const part2 = frameBuf.subarray(idx + 1, idx + 5);
    const part3 = frameBuf.subarray(idx + 5);

    installMockHttpRequest(({ res }, cb) => {
      res.statusCode = 200;
      cb(res);
      res.emit('data', part1);
      res.emit('data', part2);
      res.emit('data', part3);
      res.emit('end');
    });

    const out = await aiClient.postJSONStream('http://gateway.local/v1/chat/completions', {}, { model: 'deepseek-chat' });
    assert.equal(out.body, '短剧分镜测试');
    assert.equal(out.body.includes('\uFFFD'), false);
  });

  it('rejects HTTP-200 in-band SSE error envelopes and HTTP-200 JSON error envelopes', async () => {
    installMockHttpRequest(({ res }, cb) => {
      res.statusCode = 200;
      cb(res);
      res.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      res.emit('data', Buffer.from('data: {"error":{"message":"Quota exhausted","code":"insufficient_quota"}}\n\n'));
      res.emit('end');
    });

    await assert.rejects(
      () => aiClient.postJSONStream('http://gateway.local/v1/chat/completions', {}, { model: 'gpt-4o' }),
      /Quota exhausted \(insufficient_quota\)/
    );

    installMockHttpRequest(({ res }, cb) => {
      res.statusCode = 200;
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify({ error: { message: 'Invalid token on 200 proxy' } })));
      res.emit('end');
    });

    await assert.rejects(
      () => aiClient.postJSONNonStream('http://gateway.local/v1/chat/completions', {}, { model: 'gpt-4o-mini' }),
      /Invalid token on 200 proxy/
    );
  });

  it('triggers generateText max_tokens auto-retry on HTTP 200 error envelope and sanitizes Bearer key', async () => {
    const captured = installMockHttpRequest(({ res, index }, cb) => {
      res.statusCode = 200;
      cb(res);
      if (index === 0) {
        res.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              error: {
                message: 'invalid parameter max_tokens: expected a value <= 8192, got 16384',
                code: 'invalid_parameter',
              },
            })
          )
        );
        res.emit('end');
        return;
      }
      res.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"重试成功"}}]}\n\ndata: [DONE]\n\n'));
      res.emit('end');
    });

    aiConfigService.listConfigs = () => [
      {
        id: 1,
        service_type: 'text',
        is_active: true,
        is_default: true,
        provider: 'openai',
        base_url: 'http://gateway.local/v1/chat/completions',
        api_key: '  Bearer sk-clean-token\r\n  ',
        model: ['deepseek-chat'],
        default_model: 'deepseek-chat',
      },
    ];

    const log = { info() {}, warn() {}, error() {} };
    const content = await aiClient.generateText(null, log, 'text', '生成第一集剧本', 'system', {
      max_tokens: 16384,
    });

    assert.equal(content, '重试成功');
    assert.equal(captured.length, 2);
    assert.equal(captured[0].options.path, '/v1/chat/completions');
    assert.equal(captured[0].options.headers.Authorization, 'Bearer sk-clean-token');
    assert.equal(JSON.parse(captured[0].rawBody).max_tokens, 16384);
    assert.equal(JSON.parse(captured[1].rawBody).max_tokens, 8192);
  });

  it('normalizes OpenAI chat URLs and Bearer API keys', () => {
    assert.equal(
      aiClient.buildChatUrl({ base_url: 'https://api.example.com/v1', endpoint: '' }),
      'https://api.example.com/v1/chat/completions'
    );
    assert.equal(
      aiClient.buildChatUrl({ base_url: 'https://api.example.com/v1/chat/completions/', endpoint: '' }),
      'https://api.example.com/v1/chat/completions'
    );
    assert.equal(
      aiClient.buildChatUrl({ base_url: 'https://api.example.com/v1/', endpoint: '/v1/chat/completions' }),
      'https://api.example.com/v1/chat/completions'
    );
    assert.equal(openaiCompat.normalizeBearerApiKey('  Bearer sk-abc\r\n'), 'sk-abc');
  });

  it('fetchAvailableModels filters inactive entries, rejects HTTP 200 error envelopes, and rejects 3xx redirects', async () => {
    remoteUrlGuard.defaultDeps.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const db = {
      prepare() {
        return { get() { return { value: JSON.stringify({ enabled: false }) }; } };
      },
    };

    const seen = [];
    global.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: init.headers, redirect: init.redirect });
      return new Response(
        JSON.stringify({
          data: [
            { id: 'active-a', available: true },
            { id: 'active-b' },
            { id: 'retired-1', available: false },
            { id: 'retired-2', deprecated: true },
            { id: 'retired-3', deprecated_at: '2026-10-01T00:00:00Z' },
            { id: 'retired-4', status: 'offline' },
            { id: 'active-b' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const result = await aiConfigService.fetchAvailableModels(
      {
        provider: 'openai',
        base_url: 'https://api.example.com/v1/chat/completions',
        api_key: 'Bearer sk-models-token\r\n',
        service_type: 'text',
      },
      db
    );
    assert.equal(seen[0].url, 'https://api.example.com/v1/models');
    assert.equal(seen[0].redirect, 'manual');
    assert.equal(seen[0].headers.Authorization, 'Bearer sk-models-token');
    assert.deepEqual(result.models.map((m) => m.id), ['active-a', 'active-b']);
    assert.equal(result.total, 2);

    global.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Token expired', code: 'invalid_api_key' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    await assert.rejects(
      () => aiConfigService.fetchAvailableModels(
        { provider: 'openai', base_url: 'https://api.example.com/v1', api_key: 'sk-expired', service_type: 'text' },
        db
      ),
      /Token expired \(invalid_api_key\)/
    );

    global.fetch = async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8080/models' } });
    await assert.rejects(
      () => aiConfigService.fetchAvailableModels(
        { provider: 'openai', base_url: 'https://api.example.com/v1', api_key: 'sk-test', service_type: 'text' },
        db
      ),
      /重定向/
    );
  });
});
