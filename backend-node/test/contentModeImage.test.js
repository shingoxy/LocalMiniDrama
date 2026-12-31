const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const http = require('node:http');
const contentMode = require('../src/services/contentModeService');
const aiConfigService = require('../src/services/aiConfigService');
const imageClient = require('../src/services/imageClient');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(t) {
  const db = new Database(':memory:');
  require('../src/db/migrate').runMigrationsAndEnsure(db);
  t.after(() => db.close());
  contentMode.updateGlobalDefaultMode(db, 'adult');
  const insert = db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (?, ?, ?)');
  insert.run(1, 'inherit adult', JSON.stringify({ adult_mode: 'inherit' }));
  insert.run(2, 'forced standard', JSON.stringify({ adult_mode: 'standard' }));
  return db;
}

async function startMock(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.input) {
        res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: 'https://example.invalid/dashscope.png' }] } }] } }));
      } else {
        res.end(JSON.stringify({ data: [{ url: 'https://example.invalid/image.png' }] }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, port: server.address().port };
}

function lastRequest(requests, previousLength) {
  assert.equal(requests.length, previousLength + 1, 'one upstream request per call');
  return requests[requests.length - 1].body;
}

test('OpenAI-compatible: multi-reference auto negative prompt keeps layout in adult mode and adds safety only in standard', async (t) => {
  const db = fixture(t);
  const { requests, port } = await startMock(t);
  const cfg = aiConfigService.createConfig(db, quiet, {
    name: 'Mock OpenAI Image', service_type: 'image', provider: 'openai',
    base_url: `http://127.0.0.1:${port}/v1`, api_key: 'mock-key',
    model: ['gpt-image-1'], default_model: 'gpt-image-1', is_default: true, priority: 10,
  });
  const refs = ['https://example.invalid/a.png', 'https://example.invalid/b.png'];
  const call = (dramaId, extra = {}) => imageClient.callImageApi(db, quiet, {
    prompt: 'A cat on a windowsill', size: '1024x1024', drama_id: dramaId,
    reference_image_urls: refs, image_model_key: `cloud:${cfg.id}:gpt-image-1`, ...extra,
  });

  const standard = await call(2);
  assert.equal(standard.image_url, 'https://example.invalid/image.png');
  let body = lastRequest(requests, 0);
  assert.ok(body.negative_prompt.includes(imageClient.CONTENT_SAFETY_NEGATIVE_PROMPT), 'standard auto prompt includes content safety terms');
  assert.ok(body.negative_prompt.includes(imageClient.LAYOUT_NEGATIVE_PROMPT), 'standard auto prompt keeps layout terms');
  assert.equal(body.negative_prompt, imageClient.ANTI_SPLIT_NEGATIVE_PROMPT);

  const adult = await call(1, { user_negative_prompt: 'watermark' });
  assert.equal(adult.image_url, 'https://example.invalid/image.png');
  body = lastRequest(requests, 1);
  assert.ok(body.negative_prompt.startsWith(imageClient.LAYOUT_NEGATIVE_PROMPT));
  assert.ok(body.negative_prompt.endsWith(', watermark'));
  assert.equal(body.negative_prompt.includes('nsfw'), false);
  assert.equal(body.negative_prompt.includes('nudity'), false);
  assert.equal(body.negative_prompt.includes('violence'), false);
  assert.equal(body.negative_prompt.includes('sensitive content'), false);
});

test('Seedream 5.0 Pro: std/adult negative fragments go into Avoid without negative_prompt field and without refs', async (t) => {
  const db = fixture(t);
  const { requests, port } = await startMock(t);
  const cfg = aiConfigService.createConfig(db, quiet, {
    name: 'Mock Seedream Pro', service_type: 'image', provider: 'volcengine', api_protocol: 'volcengine',
    base_url: `http://127.0.0.1:${port}/v1`, api_key: 'mock-key',
    model: ['doubao-seedream-5-0-pro-260628'], default_model: 'doubao-seedream-5-0-pro-260628', is_default: true, priority: 10,
  });
  const call = (dramaId) => imageClient.callImageApi(db, quiet, { prompt: 'A dog', size: '2K', drama_id: dramaId, image_model_key: `cloud:${cfg.id}:doubao-seedream-5-0-pro-260628` });

  assert.equal((await call(2)).image_url, 'https://example.invalid/image.png');
  let body = lastRequest(requests, 0);
  assert.equal(body.prompt, `A dog\nAvoid: ${imageClient.ANTI_SPLIT_NEGATIVE_PROMPT}`);
  assert.equal('negative_prompt' in body, false);

  assert.equal((await call(1)).image_url, 'https://example.invalid/image.png');
  body = lastRequest(requests, 1);
  assert.equal(body.prompt, `A dog\nAvoid: ${imageClient.LAYOUT_NEGATIVE_PROMPT}`);
  assert.equal(body.prompt.includes('nsfw'), false);
  assert.equal('negative_prompt' in body, false);
});

test('DashScope qwen-image and wan: negative_prompt follows effective project mode and merges user fragment', async (t) => {
  const db = fixture(t);
  const { requests, port } = await startMock(t);
  const cfg = aiConfigService.createConfig(db, quiet, {
    name: 'Mock DashScope', service_type: 'image', provider: 'dashscope', api_protocol: 'dashscope',
    base_url: `http://127.0.0.1:${port}/dashscope`, api_key: 'mock-key',
    model: ['qwen-image-max', 'wan2.7-image'], default_model: 'qwen-image-max', is_default: true, priority: 10,
  });
  const refs = ['https://example.invalid/a.png', 'https://example.invalid/b.png'];
  const callQwen = (dramaId, extra = {}) => imageClient.callImageApi(db, quiet, {
    prompt: 'A mountain lake', size: '1664*928', drama_id: dramaId, reference_image_urls: refs, image_model_key: `cloud:${cfg.id}:qwen-image-max`, ...extra,
  });

  assert.equal((await callQwen(2)).image_url, 'https://example.invalid/dashscope.png');
  let body = lastRequest(requests, 0);
  assert.equal(body.parameters.negative_prompt, imageClient.ANTI_SPLIT_NEGATIVE_PROMPT);

  assert.equal((await callQwen(1, { user_negative_prompt: 'blurry' })).image_url, 'https://example.invalid/dashscope.png');
  body = lastRequest(requests, 1);
  assert.equal(body.parameters.negative_prompt, `${imageClient.LAYOUT_NEGATIVE_PROMPT}, blurry`);

  // wan with a single reference has no auto fragment, so the mode-specific default_parallel_negative_prompt is used.
  const callWan = (dramaId) => imageClient.callImageApi(db, quiet, {
    prompt: 'A mountain lake', size: '1024*1024', drama_id: dramaId, image_model_key: `cloud:${cfg.id}:wan2.7-image`, reference_image_urls: [refs[0]],
  });
  assert.equal((await callWan(2)).image_url, 'https://example.invalid/dashscope.png');
  body = lastRequest(requests, 2);
  assert.equal(body.model, 'wan2.7-image');
  assert.equal(body.parameters.negative_prompt, imageClient.ANTI_SPLIT_NEGATIVE_PROMPT);

  assert.equal((await callWan(1)).image_url, 'https://example.invalid/dashscope.png');
  body = lastRequest(requests, 3);
  assert.equal(body.parameters.negative_prompt, imageClient.LAYOUT_NEGATIVE_PROMPT);
});
