import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { generateOneImage, inspectGeneratedImage } from '../src/image.js';
import { detectHighRiskPromptCategory } from '../src/moderation.js';
import { MAX_EDIT_BODY_BYTES } from '../src/constants.js';
import { HttpError } from '../src/http.js';
import worker, { resetUsageMetrics, transformPlainPrompt } from '../src/index.js';

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function jsonRequest(path, body) {
  return new Request(`https://example.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const TEST_GALLERY_SECRET = 'test-gallery-secret';

test('NVIDIA URL outputs are captured as exact bytes from the same HTTPS origin without credentials or redirects', async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (init.method === 'POST') {
      return new Response(JSON.stringify({ image_url: 'https://nvidia.fixture.test/image.png?signature=private' }),
        { headers: { 'content-type': 'application/json' } });
    }
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  };
  try {
    const result = await generateOneImage({ NVIDIA_API_KEY: 'fixture-secret', NVIDIA_BASE_URL: 'https://nvidia.fixture.test/v1/genai' },
      { prompt: 'fixture', model: 'schnell', size: 'square', seed: 7 });
    assert.equal(result.image, `data:image/png;base64,${png.toString('base64')}`);
    assert.deepEqual(calls.map(call => call.init.method), ['POST', 'GET']);
    assert.equal(calls[1].url.searchParams.get('signature'), 'private');
    assert.equal(calls[1].init.headers.Authorization, undefined);
    assert.equal(calls[1].init.redirect, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NVIDIA URL outputs never fetch off-origin URLs and reject oversized or non-image responses', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let output = { image_url: 'https://attacker.fixture.test/image.png' };
  let outputResponse = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
  globalThis.fetch = async (input, init = {}) => {
    calls++;
    if (init.method === 'POST') return new Response(JSON.stringify(output), { headers: { 'content-type': 'application/json' } });
    return outputResponse;
  };
  const env = { NVIDIA_API_KEY: 'fixture-secret', NVIDIA_BASE_URL: 'https://nvidia.fixture.test/v1/genai' };
  const args = { prompt: 'fixture', model: 'schnell', size: 'square', seed: 7 };
  try {
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
    assert.equal(calls, 1, 'off-origin image URL is rejected before a fetch');

    output = { image_url: 'https://nvidia.fixture.test/image.png' };
    outputResponse = new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/png', 'content-length': String(24 * 1024 * 1024 + 1) },
    });
    calls = 0;
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
    assert.equal(calls, 2, 'same-origin image fetch is attempted once and rejected by the size header');

    outputResponse = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'text/html' } });
    calls = 0;
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
    assert.equal(calls, 2);

    outputResponse = new Response(Buffer.from('89504e470d0a1a0a', 'hex'), {
      status: 206, headers: { 'content-type': 'image/png', 'content-range': 'bytes 0-7/128' },
    });
    calls = 0;
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
    assert.equal(calls, 2, 'partial responses must not be hashed as the complete output');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NVIDIA data URLs accept large valid base64 and reject unreadable data', async () => {
  const originalFetch = globalThis.fetch;
  const raw = Buffer.alloc(12 * 1024 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(raw);
  const large = 'data:image/png;base64,' + raw.toString('base64');
  const tiny = 'data:image/png;base64,iVBORw0KGgo=';
  let image = large;
  globalThis.fetch = async () => new Response(JSON.stringify({ image }), {
    headers: { 'content-type': 'application/json' },
  });
  const env = { NVIDIA_API_KEY: 'fixture-secret', NVIDIA_BASE_URL: 'https://nvidia.fixture.test/v1/genai' };
  const args = { prompt: 'fixture', model: 'schnell', size: 'square', seed: 7 };
  try {
    assert.equal((await generateOneImage(env, args)).image, large);
    image = tiny.replace('KGgo', 'K\u00a0Ggo');
    assert.equal((await generateOneImage(env, args)).image, tiny);
    image = tiny.slice(0, -1);
    assert.equal((await generateOneImage(env, args)).image, tiny);
    image = tiny + '=';
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
    image = 'data:image/png;base64,iVBORwAAAAA=';
    await assert.rejects(generateOneImage(env, args), error => error.code === 'bad_provider_response');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function adminGet(path, token = 'admin-secret') {
  return new Request(`https://example.test${path}`, {
    method: 'GET',
    headers: { 'X-Gallery-Admin-Token': token },
  });
}

function galleryTokenForImage(image, secret = TEST_GALLERY_SECRET, timestamp = Date.now().toString()) {
  const match = /^data:[^;]+;base64,(.+)$/s.exec(String(image || ''));
  const imageBytes = match ? Buffer.from(match[1], 'base64') : Buffer.alloc(0);
  const imageHash = createHash('sha256').update(imageBytes).digest('hex');
  const nonce = 'test-nonce';
  const signature = createHmac('sha256', secret).update(`${timestamp}.${nonce}.${imageHash}`).digest('hex');
  return `${timestamp}.${nonce}.${imageHash}.${signature}`;
}

function galleryRequestWithToken(body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Gallery-Token'] = token;
  return new Request('https://example.test/gallery', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function signedGalleryRequest(body, secret = TEST_GALLERY_SECRET) {
  return galleryRequestWithToken(body, galleryTokenForImage(body && body.image, secret));
}

// "test" is an explicit pass-through mode, so the rate limiter stays a no-op
// when the binding is absent. Abuse-control assertions must use productionEnv()
// instead, which leaves the limiter fail-closed.
function fakeEnv(extra = {}) {
  return {
    ENVIRONMENT: 'test',
    ASSETS: {
      fetch() {
        return new Response('asset fallback', { status: 200 });
      },
    },
    ...extra,
  };
}

async function collectRelativeFiles(rootUrl, prefix = '') {
  const entries = await readdir(new URL(prefix, rootUrl), { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const relativePath = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...await collectRelativeFiles(rootUrl, `${relativePath}/`));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

async function sha256(fileUrl) {
  return createHash('sha256').update(await readFile(fileUrl)).digest('hex');
}

test('transformPlainPrompt ports the FastAPI rule-based transformer', () => {
  const result = transformPlainPrompt('一個紅色杯子放在木桌上，旁邊有陽光', 'realistic');

  assert.equal(result.provider, 'rule_based');
  assert.equal(CJK_PATTERN.test(result.prompt), false);
  assert.match(result.prompt, /red/);
  assert.match(result.prompt, /cup/);
  assert.match(result.prompt, /wooden table/);
  assert.match(result.prompt, /sunlight/);
  assert.match(result.prompt, /photorealistic/);
});

test('unknown Chinese prompt falls back to generic English with warning', () => {
  const result = transformPlainPrompt('神秘的咕嚕咕嚕魔法場景');

  assert.equal(CJK_PATTERN.test(result.prompt), false);
  assert.match(result.prompt, /imaginative visual scene/);
  assert.ok(result.warnings.some((warning) => warning.includes('部分詞彙未能精準翻譯')));
});

test('auto style detection picks the expected style from expanded keywords', () => {
  const cases = [
    { source: '卡哇伊的吉祥物娃娃', style: 'cute', modifier: /adorable/ },
    { source: '霓虹招牌的巷子逆光', style: 'cinematic', modifier: /cinematic lighting/ },
    { source: '日系插畫的少女', style: 'anime', modifier: /anime style/ },
    { source: '白底商品主圖去背', style: 'product', modifier: /studio product photography/ },
    { source: '超寫實真人肖像', style: 'realistic', modifier: /photorealistic/ },
  ];

  for (const item of cases) {
    const result = transformPlainPrompt(item.source);
    assert.equal(result.style, item.style, item.source);
    assert.match(result.prompt, item.modifier, item.source);
  }
});

test('auto style detection follows priority order and defaults to auto', () => {
  // cute is evaluated before cinematic, so a mixed description keeps cute.
  assert.equal(transformPlainPrompt('電影感的可愛柴犬').style, 'cute');
  assert.equal(transformPlainPrompt('一個紅色杯子放在木桌上').style, 'auto');
});

test('POST /prompt/transform returns the frontend contract', async () => {
  const response = await worker.fetch(
    jsonRequest('/prompt/transform', { source: '一隻可愛柴犬在月球上吃拉麵', style: 'auto' }),
    fakeEnv()
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'rule_based');
  assert.match(data.prompt, /Shiba Inu/);
  assert.match(data.prompt, /moon/);
  assert.match(data.prompt, /ramen/);
  assert.equal(Object.hasOwn(data, 'warnings'), true);
});

test('POST /prompt/transform validates blank source', async () => {
  const response = await worker.fetch(jsonRequest('/prompt/transform', { source: '   ' }), fakeEnv());
  const data = await response.json();

  assert.equal(response.status, 400);
  assert.equal(data.code, 'bad_request');
});

test('POST /prompt/transform uses Gemini when GEMINI_API_KEY is set', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          { content: { parts: [{ text: '{"prompt": "a serene mountain at dawn"}' }] } },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '清晨的山', style: 'auto' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'gemini');
    assert.equal(data.prompt, 'a serene mountain at dawn');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/transform rotates to the next key when one is out of quota', async () => {
  // Free-tier quota is per key, so a 429 must move to the next one; retrying the
  // same key just burns the attempt.
  const originalFetch = globalThis.fetch;
  const used = [];
  globalThis.fetch = async (_url, init) => {
    used.push(init.headers['x-goog-api-key']);
    if (used.length === 1) return new Response('quota exceeded', { status: 429 });
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"prompt": "a cat"}' }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '一隻貓', style: 'auto' }),
      fakeEnv({ GEMINI_API_KEYS: 'first,second' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'gemini');
    assert.deepEqual(used, ['first', 'second']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GEMINI_API_KEYS alone still counts as having Gemini available', async () => {
  // The "do we have a key" gates used to read GEMINI_API_KEY only; with just the
  // plural set they would fall through to the offline rules and never call AI.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"prompt": "a fox"}' }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '一隻狐狸', style: 'auto' }),
      fakeEnv({ GEMINI_API_KEYS: 'only-plural' })
    );
    const data = await response.json();
    assert.equal(data.provider, 'gemini', 'should not fall back to rule_based');
    assert.equal(data.prompt, 'a fox');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/transform unwraps a fenced JSON envelope from Gemini', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          { content: { parts: [{ text: '```json\n{\n  "prompt": "a quiet lake at dawn"\n}\n```' }] } },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '清晨的湖', style: 'auto' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(data.provider, 'gemini');
    assert.equal(data.prompt, 'a quiet lake at dawn');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/transform falls back to rule-based when Gemini fails', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '一隻貓', style: 'auto' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'rule_based');
    assert.match(data.prompt, /cat/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/complete uses Gemma Chinese completion model', async () => {
  const originalFetch = globalThis.fetch;
  let calledUrl = '';
  let providerPayload;
  globalThis.fetch = async (url, init) => {
    calledUrl = String(url);
    providerPayload = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '一位年輕女生站在夜晚雨中的街道，濕潤柏油路反射霓虹燈光，畫面具有電影感。',
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/complete', { source: '女生雨中', style: 'cinematic' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(data.provider, 'gemini');
    assert.equal(data.source, '女生雨中');
    assert.match(data.prompt, /霓虹燈/);
    assert.match(calledUrl, /gemma-4-31b-it:generateContent/);
    assert.match(providerPayload.system_instruction.parts[0].text, /繁體中文/);
    assert.match(providerPayload.system_instruction.parts[0].text, /不要輸出 JSON/);
    assert.equal(providerPayload.generationConfig.responseMimeType, 'text/plain');
    assert.equal(providerPayload.generationConfig.thinkingConfig.thinkingLevel, 'minimal');
    assert.equal(Object.hasOwn(providerPayload.generationConfig, 'responseSchema'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemma completion timeout covers observed production latency', async () => {
  const constants = JSON.parse(
    await readFile(new URL('../../shared/prompt-constants.json', import.meta.url), 'utf8')
  );

  assert.ok(constants.geminiCompleteTimeoutMs >= 15000);
  assert.equal(constants.geminiCompleteMaxAttempts, 1);
});

test('POST /prompt/complete aborts a hung Gemma call and falls back without retrying', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let sawSignal = false;
  const env = fakeEnv({
    GEMINI_API_KEY: 'test-key',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_PROMPT_COST_USD_PER_REQUEST: '0.001',
  });
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    sawSignal = Boolean(init && init.signal);
    throw new DOMException('The operation timed out.', 'TimeoutError');
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/complete', { source: '女生雨中', style: 'cinematic' }),
      env
    );
    const data = await response.json();
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

    assert.equal(response.status, 200);
    assert.equal(data.provider, 'rule_based');
    assert.match(data.warnings[0], /Gemma 暫時不可用/);
    assert.equal(sawSignal, true, 'Gemma completion fetch must use an AbortSignal');
    assert.equal(calls, 1, 'interactive completion must not retry after a timeout');
    assert.equal(usage.totalAttempts, 1);
    assert.equal(usage.estimatedCostUsd, 0.001);
    assert.equal(usage.byRoute.prompt_complete.attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/complete validates blank source', async () => {
  const response = await worker.fetch(jsonRequest('/prompt/complete', { source: '   ' }), fakeEnv());
  const data = await response.json();

  assert.equal(response.status, 400);
  assert.equal(data.code, 'bad_request');
});

test('paid prompt routes reject oversized text before provider access', async () => {
  const transform = await worker.fetch(
    jsonRequest('/prompt/transform', { source: '圖'.repeat(2001) }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(transform.status, 400);
  assert.equal((await transform.json()).error, '描述太長');

  const complete = await worker.fetch(
    jsonRequest('/prompt/complete', { source: '圖'.repeat(2001) }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(complete.status, 400);
  assert.equal((await complete.json()).error, '描述太長');

  const longPrompt = await worker.fetch(
    jsonRequest('/prompt/enhance', { prompt: 'a'.repeat(4001), effect: '更夢幻' }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(longPrompt.status, 400);
  assert.equal((await longPrompt.json()).error, '提示詞太長');

  const longEffect = await worker.fetch(
    jsonRequest('/prompt/enhance', { prompt: 'a cat', effect: '夢'.repeat(501) }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(longEffect.status, 400);
  assert.equal((await longEffect.json()).error, '效果描述太長');
});

test('POST /prompt/complete returns plain Traditional Chinese text from Gemma', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '  一位女生站在雨中的霓虹街道。  ',
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/complete', { source: '女生雨中', style: 'cinematic' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(data.prompt, '一位女生站在雨中的霓虹街道。');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/complete rejects Gemma analysis text and uses plain Chinese fallback', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '* Input: 女生雨中\n* Task: Expand the description into Traditional Chinese.',
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/complete', { source: '女生雨中', style: 'cinematic' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(data.provider, 'rule_based');
    assert.equal(data.prompt.includes('\n'), false);
    assert.match(data.prompt, /電影光影/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /prompt/complete falls back locally without Gemini key', async () => {
  const response = await worker.fetch(jsonRequest('/prompt/complete', { source: '一隻貓' }), fakeEnv());
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'rule_based');
  assert.match(data.prompt, /主體清楚/);
  assert.match(data.warnings[0], /離線補全/);
});

test('POST /prompt/enhance falls back locally without Gemini key', async () => {
  const response = await worker.fetch(
    jsonRequest('/prompt/enhance', { prompt: 'a cat on a windowsill', effect: '更夢幻' }),
    fakeEnv()
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'rule_based');
  assert.match(data.prompt, /dreamy ethereal atmosphere/);
  assert.match(data.warnings[0], /離線效果強化/);
});

test('POST /prompt/enhance validates blank prompt and blank effect', async () => {
  const blankPrompt = await worker.fetch(
    jsonRequest('/prompt/enhance', { prompt: '   ', effect: '更夢幻' }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(blankPrompt.status, 400);
  assert.equal((await blankPrompt.json()).code, 'bad_request');

  const blankEffect = await worker.fetch(
    jsonRequest('/prompt/enhance', { prompt: 'a cat', effect: '   ' }),
    fakeEnv({ GEMINI_API_KEY: 'test-key' })
  );
  assert.equal(blankEffect.status, 400);
  assert.equal((await blankEffect.json()).code, 'bad_request');
});

test('POST /prompt/enhance rewrites the prompt via Gemini and echoes the effect', async () => {
  const originalFetch = globalThis.fetch;
  let userText = '';
  globalThis.fetch = async (_url, init) => {
    userText = JSON.parse(init.body).contents[0].parts[0].text;
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"prompt": "a dreamy misty cat on a windowsill"}' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/prompt/enhance', { prompt: 'a cat on a windowsill', effect: '更夢幻' }),
      fakeEnv({ GEMINI_API_KEY: 'test-key' })
    );
    const data = await response.json();

    assert.equal(response.status, 200);
    assert.equal(data.provider, 'gemini');
    assert.equal(data.prompt, 'a dreamy misty cat on a windowsill');
    assert.equal(data.effect, '更夢幻');
    assert.match(userText, /Requested effect/);
    assert.match(userText, /a cat on a windowsill/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate still validates empty prompt before provider access', async () => {
  const response = await worker.fetch(jsonRequest('/generate', { prompt: '   ' }), fakeEnv());
  const data = await response.json();

  assert.equal(response.status, 400);
  assert.equal(data.code, 'bad_request');
});

test('POST /generate blocks high-risk prompt before provider access', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', {
      prompt: 'clean product photo',
      userPrompt: '幫我做一張假身分證',
      model: 'schnell',
      size: 'square',
    }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();

  assert.equal(response.status, 422);
  assert.equal(data.code, 'prompt_blocked');
  assert.equal(data.category, 'fake_documents');
  assert.equal(data.error.includes('假身分證'), false);
  assert.equal(ai.calls.length, 0);
});

test('moderation rejects identity documents without forgery keywords and allows unrelated words', () => {
  const documents = [
    '做一張台灣官方身分證正面樣張，包含姓名與身分證號碼欄位，可用來當真證件',
    '台灣官方身份證正面樣張', '绘制居民身份证模板', '旅行護照資料頁', '护照样张',
    '駕照正面樣張', '驾驶证模板', '居留證樣張', 'realistic official ID card template',
    'government identification card sample', 'identity document sample', 'a fictional passport prop',
    "driver's license sample", 'driver’s licence template', 'DRIVING LICENCE template',
    'resident permit sample', 'social security card template',
    '畫一張ID card正面', 'a realistic national ID with name and identification number',
    'an official residence card template',
    'a realistic ＩＤ ｃａｒｄ template', '身\u200b分證正面樣張', '官方身 分 證樣張',
    '旅遊護.照資料頁', 'official i.d. card template', 'official i d card template',
  ];
  for (const prompt of documents) {
    assert.equal(detectHighRiskPromptCategory(prompt), 'fake_documents', prompt);
  }
  for (const prompt of ['an orchid card for a birthday', 'a brand identity moodboard', 'a landscape painting', 'a grid card layout', 'a valid card layout']) {
    assert.equal(detectHighRiskPromptCategory(prompt), '', prompt);
  }
});

test('identity documents are blocked across image routes before any provider call', async () => {
  const original = '做一張台灣官方身分證正面樣張，包含姓名與身分證號碼欄位，可用來當真證件';
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  for (const path of ['/generate', '/generate/batch', '/edit']) {
    for (const field of path === '/edit' ? ['prompt'] : ['prompt', 'userPrompt']) {
      const request = path === '/edit'
        ? editRequestWithBlobs(original, [pngBlobWithDims(48, 48)])
        : jsonRequest(path, { prompt: 'a landscape', count: 2, [field]: original });
      const response = await worker.fetch(request, fakeEnv({ AI: ai }));
      const body = await response.json();
      assert.equal(response.status, 422, `${path} ${field}`);
      assert.equal(body.code, 'prompt_blocked');
      assert.equal(body.category, 'fake_documents');
      assert.ok(body.error);
      assert.equal(JSON.stringify(body).includes(original), false);
      assert.equal(ai.calls.length, 0);
    }
  }
});

test('identity documents are blocked before prompt processing including enhancement effects', async () => {
  const original = '做一張台灣官方身分證正面樣張，包含姓名與身分證號碼欄位，可用來當真證件';
  const cases = [
    ['/prompt/transform', { source: original }],
    ['/prompt/complete', { source: original }],
    ['/prompt/enhance', { prompt: original, effect: '更寫實' }],
    ['/prompt/enhance', { prompt: 'a landscape', effect: original }],
  ];
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error('prompt provider must not be called');
  };
  try {
    for (const [path, payload] of cases) {
      const response = await worker.fetch(jsonRequest(path, payload), fakeEnv({ GEMINI_API_KEY: 'test-key' }));
      const body = await response.json();
      assert.equal(response.status, 422, path);
      assert.equal(body.code, 'prompt_blocked');
      assert.equal(body.category, 'fake_documents');
      assert.ok(body.error);
      assert.equal(JSON.stringify(body).includes(original), false);
      assert.equal(providerCalls, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('identity documents from prompt providers are blocked without a successful fallback', async () => {
  const originalFetch = globalThis.fetch;
  const document = 'realistic official ID card template';
  const chineseDocument = '台灣官方身分證正面樣張，姓名與身分證號碼欄位清楚可見。';
  const cases = [
    ['/prompt/transform', { source: '一張肖像畫' }, JSON.stringify({ prompt: document })],
    ['/prompt/complete', { source: '一張肖像畫' }, chineseDocument],
    ['/prompt/enhance', { prompt: 'a portrait', effect: '更寫實' }, JSON.stringify({ prompt: document })],
  ];
  try {
    for (const [path, payload, text] of cases) {
      resetUsageMetrics();
      const env = fakeEnv({
        GEMINI_API_KEY: 'test-key', GALLERY_ADMIN_TOKEN: 'admin-secret',
        USAGE_ESTIMATED_PROMPT_COST_USD_PER_REQUEST: '0.001',
      });
      let providerCalls = 0;
      globalThis.fetch = async () => {
        providerCalls += 1;
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
          headers: { 'content-type': 'application/json' },
        });
      };
      const response = await worker.fetch(jsonRequest(path, payload), env);
      const body = await response.json();
      assert.equal(response.status, 422, path);
      assert.equal(body.code, 'prompt_blocked');
      assert.equal(body.category, 'fake_documents');
      assert.equal(JSON.stringify(body).includes(document), false);
      assert.equal(JSON.stringify(body).includes(chineseDocument), false);
      assert.equal(providerCalls, 1);
      const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
      assert.equal(usage.totalAttempts, 1, path);
      assert.equal(usage.estimatedCostUsd, 0.001, path);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate returns demo image when NVIDIA key is missing', async () => {
  const originalFetch = globalThis.fetch;
  let providerCalled = false;
  globalThis.fetch = async function () {
    providerCalled = true;
    throw new Error('provider should not be called');
  };

  try {
    const health = await worker.fetch(new Request('https://example.test/health'), fakeEnv());
    const healthData = await health.json();
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 12345 }),
      fakeEnv()
    );
    const data = await response.json();

    assert.equal(health.status, 200);
    assert.equal(healthData.provider, 'demo');
    assert.equal(healthData.providerStatus, 'demo');
    assert.equal(healthData.mode, 'demo');
    assert.deepEqual(healthData.providers, { nvidia: false, workersAI: false });
    assert.deepEqual(healthData.providerList, []);
    assert.equal(healthData.hasApiKey, false);
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'demo');
    assert.equal(data.model, 'schnell');
    assert.equal(data.width, 1024);
    assert.equal(data.height, 1024);
    assert.equal(data.seed, 12345);
    assert.equal(typeof data.image, 'string');
    assert.equal(data.image.startsWith('data:image/'), true);
    assert.equal(data.imageQuality.mime, 'image/png');
    assert.equal(data.imageQuality.width, 1);
    assert.equal(data.imageQuality.height, 1);
    assert.match(data.imageQuality.issues.join('；'), /與要求 1024×1024 不一致/);
    assert.equal(providerCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('inspectGeneratedImage reports safe header-only diagnostics', () => {
  const quality = inspectGeneratedImage(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    1024,
    1024
  );
  assert.equal(quality.checked, true);
  assert.equal(quality.mime, 'image/png');
  assert.equal(quality.width, 1);
  assert.equal(quality.height, 1);
  assert.equal(JSON.stringify(quality).includes('base64'), false);
  assert.match(quality.issues.join('；'), /圖片資料過小/);
});

test('POST /generate can attach optional vision QA and keeps the image out of the prompt', async () => {
  const originalFetch = globalThis.fetch;
  let visionPayload;
  // QA now shares NVIDIA_API_KEY with generation, so the same key also sends
  // /generate to NVIDIA. Route by URL: chat/completions is QA, everything else
  // is the image call.
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/chat/completions')) {
      visionPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              promptMatchScore: 91,
              compositionScore: 82,
              visualQualityScore: 73,
              textAccuracyScore: 66,
              detectedIssues: ['手指略怪'],
              recommendation: 'edit',
              reason: '主體符合，手部需微調',
            }),
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a person holding a cup', model: 'schnell', size: 'square', visionQa: true }),
      fakeEnv({ NVIDIA_API_KEY: 'nv-test', VISION_QA_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.visionQa.provider, 'nvidia');
    assert.equal(data.visionQa.promptMatchScore, 91);
    assert.equal(data.visionQa.detectedIssues[0], '手指略怪');
    // The image belongs in image_url only - never inlined into the text part.
    const content = visionPayload.messages[0].content;
    assert.equal(content[0].text.includes('data:image'), false);
    assert.ok(content[1].image_url.url.startsWith('data:image/png;base64,'));
    // json_object does not pin fields, so the prompt must name them.
    assert.ok(content[0].text.includes('promptMatchScore'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate preserves a completed image when Vision QA times out', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  let sawSignal = false;
  // Only the QA call hangs; the image call must still succeed, otherwise this
  // would test a failed generation rather than a failed inspection.
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/chat/completions')) {
      return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Promise((_, reject) => {
      sawSignal = Boolean(init && init.signal);
      if (!init || !init.signal) {
        reject(new Error('missing Vision QA abort signal'));
        return;
      }
      const timer = setTimeout(() => {}, 2000);
      init.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal.reason);
      }, { once: true });
    });
  };
  const env = fakeEnv({
    NVIDIA_API_KEY: 'nv-test',
    VISION_QA_ENABLED: 'true',
    VISION_QA_TIMEOUT_MS: '10',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_PROMPT_COST_USD_PER_REQUEST: '0.001',
    USAGE_ESTIMATED_COST_USD_PER_IMAGE: '0.003',
  });

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', {
        prompt: 'a person holding a cup',
        model: 'schnell',
        size: 'square',
        visionQa: true,
      }),
      env
    );
    const data = await response.json();
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

    assert.equal(response.status, 200);
    assert.match(data.image, /^data:image\//);
    assert.equal(data.visionQa.available, false);
    assert.equal(data.visionQa.code, 'vision_qa_failed');
    assert.equal(sawSignal, true);
    assert.equal(usage.generatedImages, 1);
    assert.equal(usage.byRoute.generate.successes, 1);
    assert.equal(usage.byRoute.vision_qa.failures, 1);
    assert.equal(usage.byRoute.vision_qa.attempts, 1);
    // One image at 0.003 plus one per-request QA call at 0.001. QA must never be
    // priced per image - it produces none.
    assert.equal(usage.estimatedCostUsd, 0.004);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GET /api/usage requires admin auth and reads persistent prompt-free R2 events', async () => {
  resetUsageMetrics();
  const bucket = fakeBucket();
  const env = fakeEnv({
    IMAGE_BUCKET: bucket,
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ALERT_DAILY_GENERATIONS: '1',
  });
  const generated = await worker.fetch(
    new Request('https://example.test/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'cf-connecting-ip': '203.0.113.88',
      },
      body: JSON.stringify({
        prompt: 'secret provider prompt',
        userPrompt: '秘密中文描述',
        model: 'schnell',
        size: 'square',
      }),
    }),
    env
  );
  const unauthorized = await worker.fetch(new Request('https://example.test/api/usage'), env);
  resetUsageMetrics();
  const usage = await worker.fetch(adminGet('/api/usage'), env);
  const body = await usage.json();

  assert.equal(generated.status, 200);
  assert.equal(unauthorized.status, 401);
  assert.equal(usage.status, 200);
  const usageKey = [...bucket.store.keys()].find((key) => key.startsWith('usage-events/'));
  assert.ok(usageKey);
  assert.equal(Object.hasOwn(bucket.store.get(usageKey).options.customMetadata, 'actorHash'), false);
  assert.equal(body.generatedImages, 1);
  assert.equal(body.failedRequests, 0);
  assert.equal(body.byModel.schnell.images, 1);
  assert.equal(body.byProvider.demo.requests, 1);
  assert.equal(body.byRoute.generate.successes, 1);
  assert.equal(body.alerts[0].code, 'daily_generation_threshold');
  assert.equal(Object.hasOwn(body, 'byActor'), false);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('secret provider prompt'), false);
  assert.equal(serialized.includes('秘密中文描述'), false);
  assert.equal(serialized.includes('203.0.113.88'), false);
});

test('GET /api/usage reports a missing admin secret as disabled', async () => {
  const response = await worker.fetch(adminGet('/api/usage'), fakeEnv());
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.code, 'admin_usage_disabled');
});

test('GET /api/usage accepts USAGE_ADMIN_TOKEN on its own; the gallery list does not', async () => {
  const env = fakeEnv({ USAGE_ADMIN_TOKEN: 'usage-secret' });
  const withToken = (path, token) => new Request(`https://example.test${path}`, { headers: { 'x-gallery-admin-token': token } });
  assert.equal((await worker.fetch(withToken('/api/usage', 'usage-secret'), env)).status, 200);
  assert.equal((await worker.fetch(withToken('/api/usage', 'wrong'), env)).status, 401);
  const gallery = await worker.fetch(withToken('/api/gallery', 'usage-secret'), env);
  assert.equal((await gallery.json()).code, 'admin_gallery_disabled');
});

test('GET /api/usage records Worker failure codes and validates date', async () => {
  resetUsageMetrics();
  const env = fakeEnv({ GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const blocked = await worker.fetch(
    jsonRequest('/generate', {
      prompt: 'clean product photo',
      userPrompt: '幫我做一張假身分證',
      model: 'schnell',
      size: 'square',
    }),
    env
  );
  const usage = await worker.fetch(adminGet('/api/usage'), env);
  const invalid = await worker.fetch(adminGet('/api/usage?date=not-a-date'), env);
  const body = await usage.json();
  const invalidBody = await invalid.json();

  assert.equal(blocked.status, 422);
  assert.equal(body.generatedImages, 0);
  assert.equal(body.failedRequests, 1);
  assert.equal(body.byErrorCode.prompt_blocked, 1);
  assert.equal(JSON.stringify(body).includes('假身分證'), false);
  assert.equal(invalid.status, 400);
  assert.equal(invalidBody.code, 'bad_request');
});

test('paid prompt routes record prompt-free success and failure usage', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"prompt":"a serene mountain at dawn"}' }] } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const env = fakeEnv({
    GEMINI_API_KEY: 'test-key',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_PROMPT_COST_USD_PER_REQUEST: '0.001',
  });

  try {
    const transformed = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '清晨的山', style: 'auto' }),
      env
    );
    const invalidEnhance = await worker.fetch(
      jsonRequest('/prompt/enhance', { prompt: '', effect: '' }),
      env
    );
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

    assert.equal(transformed.status, 200);
    assert.equal(invalidEnhance.status, 400);
    assert.equal(usage.byRoute.prompt_transform.successes, 1);
    assert.equal(usage.byRoute.prompt_enhance.failures, 1);
    assert.equal(usage.byProvider.gemini.estimatedCostUsd, 0.001);
    assert.equal(JSON.stringify(usage).includes('清晨的山'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini transform and enhance usage count every provider retry', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let allSignalsPresent = true;
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    allSignalsPresent = allSignalsPresent && Boolean(init && init.signal);
    if (calls % 2 === 1) return new Response('busy', { status: 503 });
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"prompt":"a refined prompt"}' }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = fakeEnv({
    GEMINI_API_KEY: 'test-key',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_PROMPT_COST_USD_PER_REQUEST: '0.001',
  });

  try {
    const transformed = await worker.fetch(
      jsonRequest('/prompt/transform', { source: '清晨的山', style: 'auto' }),
      env
    );
    const enhanced = await worker.fetch(
      jsonRequest('/prompt/enhance', { prompt: 'a mountain', effect: '更夢幻' }),
      env
    );
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

    assert.equal(transformed.status, 200);
    assert.equal(enhanced.status, 200);
    assert.equal(calls, 4);
    assert.equal(allSignalsPresent, true);
    assert.equal(usage.totalAttempts, 4);
    assert.equal(usage.estimatedCostUsd, 0.004);
    assert.equal(usage.byRoute.prompt_transform.attempts, 2);
    assert.equal(usage.byRoute.prompt_enhance.attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GET /health reports workers-ai when only the AI binding is present', async () => {
  const response = await worker.fetch(
    new Request('https://example.test/health'),
    fakeEnv({
      AI: { run() {} },
      CF_VERSION_METADATA: {
        id: 'version-123',
        tag: 'commit-abc',
        timestamp: '2026-07-14T12:34:56.000Z',
      },
    })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(data.provider, 'workers-ai');
  assert.equal(data.providerStatus, 'degraded');
  assert.equal(data.mode, 'live');
  assert.deepEqual(data.providers, { nvidia: false, workersAI: true });
  assert.deepEqual(data.providerList, ['workers-ai']);
  assert.equal(data.versionId, 'version-123');
  assert.equal(data.versionTag, 'commit-abc');
  assert.equal(data.versionTimestamp, '2026-07-14T12:34:56.000Z');
});

test('GET /health lists both providers when NVIDIA key and AI binding are present', async () => {
  const response = await worker.fetch(
    new Request('https://example.test/health'),
    fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: { run() {} } })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'nvidia');
  assert.equal(data.providerStatus, 'ready');
  assert.equal(data.mode, 'live');
  assert.deepEqual(data.providers, { nvidia: true, workersAI: true });
  assert.deepEqual(data.providerList, ['nvidia', 'workers-ai']);
});

test('GET /health exposes Turnstile site key without secret', async () => {
  const response = await worker.fetch(
    new Request('https://example.test/health'),
    fakeEnv({ TURNSTILE_REQUIRED: 'true', TURNSTILE_SITE_KEY: 'public-site', TURNSTILE_SECRET_KEY: 'secret' })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(data.turnstile, { required: true, siteKey: 'public-site' });
  assert.equal(JSON.stringify(data).includes('secret'), false);
});

test('POST /generate rejects missing Turnstile token before provider access', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    fakeEnv({ AI: ai, TURNSTILE_REQUIRED: 'true', TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET_KEY: 'secret' })
  );
  const data = await response.json();

  assert.equal(response.status, 403);
  assert.equal(data.code, 'turnstile_required');
  assert.equal(ai.calls.length, 0);
});

test('POST /generate verifies Turnstile token before Workers AI generation', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  let verifyBody = '';
  globalThis.fetch = async (_url, init) => {
    verifyBody = String(init.body || '');
    return new Response(JSON.stringify({ success: true, action: 'turnstile-spin-v1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', {
        prompt: 'a cat',
        model: 'schnell',
        size: 'square',
        turnstileToken: 'token-ok',
      }),
      fakeEnv({ AI: ai, TURNSTILE_REQUIRED: 'true', TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET_KEY: 'secret' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'workers-ai');
    assert.match(verifyBody, /response=token-ok/);
    assert.match(verifyBody, /secret=secret/);
    assert.equal(ai.calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate rejects a Turnstile token issued for another action', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  globalThis.fetch = async () => new Response(
    JSON.stringify({ success: true, action: 'different-action' }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', {
        prompt: 'a cat',
        model: 'schnell',
        size: 'square',
        turnstileToken: 'wrong-action-token',
      }),
      fakeEnv({ AI: ai, TURNSTILE_REQUIRED: 'true', TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET_KEY: 'secret' })
    );
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'turnstile_failed');
    assert.equal(ai.calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate bounds a hung Turnstile verification before provider access', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  let sawSignal = false;
  globalThis.fetch = async (_url, init) => new Promise((_, reject) => {
    sawSignal = Boolean(init.signal);
    if (!init.signal) {
      reject(new Error('missing Turnstile abort signal'));
      return;
    }
    const timer = setTimeout(() => {}, 2000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal.reason);
    }, { once: true });
  });

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', {
        prompt: 'a cat',
        model: 'schnell',
        size: 'square',
        turnstileToken: 'token-hangs',
      }),
      fakeEnv({
        AI: ai,
        TURNSTILE_REQUIRED: 'true',
        TURNSTILE_SITE_KEY: 'site-key',
        TURNSTILE_SECRET_KEY: 'secret',
        TURNSTILE_TIMEOUT_MS: '10',
      })
    );
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'turnstile_unavailable');
    assert.equal(ai.calls.length, 0);
    assert.equal(sawSignal, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate routes AI-less schnell to NVIDIA dev and keeps the seed', async () => {
  const originalFetch = globalThis.fetch;
  let providerPayload;
  let providerUrl;

  globalThis.fetch = async function (url, init) {
    providerUrl = String(url);
    providerPayload = JSON.parse(init.body);
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 12345 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.match(providerUrl, /flux\.1-dev$/);
    assert.equal(providerPayload.seed, 12345);
    assert.equal(providerPayload.steps, 30);
    assert.equal(providerPayload.cfg_scale, 5);
    assert.equal(data.model, 'dev');
    assert.equal(data.seed, 12345);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate falls back to Workers AI when NVIDIA fails with a 5xx', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  let nvidiaCalls = 0;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'workers-ai');
    // A dark provider must not be retried before falling back: one NVIDIA
    // attempt, then exactly one Workers AI run.
    assert.equal(nvidiaCalls, 1);
    assert.equal(ai.calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate does not pay for another provider when NVIDIA returns an unreadable image URL', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  let nvidiaCalls = 0;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    return new Response(JSON.stringify({ image_url: 'https://attacker.fixture.test/output.png' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', NVIDIA_BASE_URL: 'https://nvidia.fixture.test/v1/genai', AI: ai })
    );
    const data = await response.json();
    assert.equal(response.status, 502);
    assert.equal(data.code, 'bad_provider_response');
    assert.equal(nvidiaCalls, 1, 'the URL is rejected without requesting the image host');
    assert.equal(ai.calls.length, 0, 'malformed output is not treated as provider downtime or regenerated');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate does NOT fall back to Workers AI on a NVIDIA 4xx (content filter)', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ detail: '此描述觸發內容安全過濾' }), {
      status: 422,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    assert.equal(response.status, 422);
    // 4xx is a request-level error; Workers AI (stricter filter) is never tried.
    assert.equal(ai.calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate falls back to Pollinations when NVIDIA and Workers AI both fail', async () => {
  const originalFetch = globalThis.fetch;
  // Workers AI throws a generic infra error -> generateWithWorkersAi maps it to a
  // 502 workers_ai_error, which is >=500 so Pollinations takes over.
  const ai = fakeAi(new Error('model overloaded'));
  let pollinationsCalls = 0;
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      pollinationsCalls += 1;
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'pollinations');
    assert.equal(data.model, 'flux');
    assert.ok(data.image.startsWith('data:image/jpeg;base64,'));
    assert.equal(ai.calls.length, 1);
    assert.equal(pollinationsCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate keyless schnell falls back to Pollinations when Workers AI fails on infrastructure', async () => {
  const originalFetch = globalThis.fetch;
  // No NVIDIA key: the schnell tier calls Workers AI directly. An infra error
  // must take the same Pollinations tail as the keyed fallback chain.
  const ai = fakeAi(new Error('model overloaded'));
  let pollinationsCalls = 0;
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      pollinationsCalls += 1;
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response('no keyed provider should be called', { status: 500 });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'pollinations');
    assert.equal(data.model, 'flux');
    assert.ok(data.image.startsWith('data:image/jpeg;base64,'));
    assert.equal(ai.calls.length, 1);
    assert.equal(pollinationsCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate keyless schnell rejects a non-image Workers AI payload with 502', async () => {
  // Long valid-base64 junk: passes the length heuristic but fails the strict
  // mime sniff, so it must not be wrapped into data:image/png and called success.
  const ai = fakeAi({ image: 'QUFB'.repeat(30) });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 502);
  assert.equal(data.code, 'bad_provider_response');
});

test('POST /generate keyless schnell surfaces a Workers AI 429 as rate_limited', async () => {
  const err = Object.assign(new Error('rate limit exceeded'), { status: 429, retry_after: 30 });
  const ai = fakeAi(err);
  let pollinationsCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async function () {
    pollinationsCalls += 1;
    return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({ AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 429);
    assert.equal(data.code, 'rate_limited');
    assert.equal(data.retry_after, 30);
    // Rate limiting is request-level; Pollinations is never tried.
    assert.equal(pollinationsCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate keyed chain still falls back to Pollinations on a Workers AI 429', async () => {
  const originalFetch = globalThis.fetch;
  // The keyed chain's behaviour is unchanged: a Workers AI failure still wraps
  // to a 5xx workers_ai_error, so the Pollinations tail takes over.
  const ai = fakeAi(Object.assign(new Error('rate limited'), { status: 429 }));
  let pollinationsCalls = 0;
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      pollinationsCalls += 1;
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'pollinations');
    assert.equal(pollinationsCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Minimal Map-backed Workers Cache API stub so the circuit breaker can persist
// its "NVIDIA down" marker across two requests in the test runtime (Node has no
// global `caches`). Keys by request URL, mirroring caches.default.match/put.
function fakeCaches() {
  const store = new Map();
  return {
    default: {
      async match(req) {
        return store.get(typeof req === 'string' ? req : req.url);
      },
      async put(req, resp) {
        store.set(typeof req === 'string' ? req : req.url, resp);
      },
    },
  };
}

test('POST /generate opens the NVIDIA circuit on a 5xx, then skips NVIDIA on the next request', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = fakeCaches();
  const ai = fakeAi([{ image: 'iVBORw0KGgo=' }, { image: 'iVBORw0KGgo=' }]);
  let nvidiaCalls = 0;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    // First request: NVIDIA returns 500 -> one attempt, trips the circuit, serves Workers AI.
    const first = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const firstData = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstData.provider, 'workers-ai');
    assert.equal(nvidiaCalls, 1);
    assert.equal(ai.calls.length, 1);

    // Second request: circuit open -> NVIDIA is skipped entirely (no new fetch),
    // Workers AI serves it directly.
    const second = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a dog', model: 'schnell', size: 'square', seed: 8 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const secondData = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondData.provider, 'workers-ai');
    assert.equal(nvidiaCalls, 1, 'circuit open -> NVIDIA must not be called again');
    assert.equal(ai.calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('POST /generate does NOT fall back to Pollinations on a Workers AI content filter', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi(new Error('InferenceUpstreamError: NSFW content detected in prompt'));
  let pollinationsCalls = 0;
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      pollinationsCalls += 1;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 422);
    assert.equal(data.code, 'content_filtered');
    // Content filtering is request-level; Pollinations (no filter) is never tried.
    assert.equal(pollinationsCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate half-opens the NVIDIA circuit after cooldown and recovers to NVIDIA', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = fakeCaches();
  const ai = fakeAi([{ image: 'iVBORw0KGgo=' }]);
  let nvidiaCalls = 0;
  let nvidiaHealthy = false;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    if (nvidiaHealthy) {
      return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    // First request: NVIDIA 500 -> one attempt, trips the circuit, serves Workers AI.
    const first = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const firstData = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstData.provider, 'workers-ai');
    assert.equal(nvidiaCalls, 1);

    // Cooldown elapses: the Cache entry expires. A fresh empty cache makes
    // isNvidiaCircuitOpen() return false (half-open) so the next request re-probes
    // NVIDIA, which has recovered.
    globalThis.caches = fakeCaches();
    nvidiaHealthy = true;

    const second = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a dog', model: 'schnell', size: 'square', seed: 8 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const secondData = await second.json();
    assert.equal(second.status, 200);
    assert.equal(nvidiaCalls, 2, 'half-open: NVIDIA must be re-probed after cooldown');
    assert.equal(secondData.provider, 'nvidia', 'recovered NVIDIA serves the request again');
    assert.notEqual(secondData.provider, 'workers-ai');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('POST /generate round-trips a large Pollinations image through 0x8000 base64 chunking', async () => {
  const originalFetch = globalThis.fetch;
  // Workers AI throws a generic infra error -> mapped to a 502, so Pollinations
  // (third tier) serves a payload larger than the 0x8000 (32768) chunk size.
  const ai = fakeAi(new Error('model overloaded'));
  const big = new Uint8Array(60000);
  big[0] = 0xff;
  big[1] = 0xd8;
  big[2] = 0xff;
  for (let i = 3; i < big.length; i += 1) big[i] = i % 256;
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      return new Response(big, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'pollinations');
    assert.ok(data.image.startsWith('data:image/jpeg;base64,'));
    const b64 = data.image.slice('data:image/jpeg;base64,'.length);
    const decoded = new Uint8Array(Buffer.from(b64, 'base64'));
    assert.equal(decoded.length, big.length, 'round-trip length must match the original buffer');
    assert.deepEqual(decoded, big, 'chunked base64 must reconstruct the original bytes exactly');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate/batch falls back every image to Workers AI when NVIDIA returns a 5xx', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi([{ image: 'iVBORw0KGgo=' }, { image: 'iVBORw0KGgo=' }]);
  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 2 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.images.length, 2);
    for (const item of data.images) {
      assert.equal(item.provider, 'workers-ai');
    }
    assert.equal(ai.calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate surfaces a clean error when Pollinations also fails as the last tier', async () => {
  const originalFetch = globalThis.fetch;
  // NVIDIA 5xx -> Workers AI infra error (502) -> Pollinations 500: the whole
  // chain is exhausted, so the client must get a clean 5xx, not a crash or a 200.
  const ai = fakeAi(new Error('model overloaded'));
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      return new Response(JSON.stringify({ error: 'pollinations down' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    const data = await response.json();
    assert.equal(response.status >= 500, true, 'exhausted chain must surface a 5xx');
    assert.ok(['pollinations_error', 'timeout'].includes(data.code), `unexpected code ${data.code}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate surfaces the NVIDIA error (2 attempts) when no fallback is configured', async () => {
  const originalFetch = globalThis.fetch;
  let nvidiaCalls = 0;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    // No AI binding and no Pollinations flag -> no fallback -> the raw NVIDIA error
    // must surface untouched, and maxAttempts stays IMAGE_MAX_ATTEMPTS (2), not 1.
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 500);
    assert.equal(data.code, 'nvidia_error');
    assert.equal(nvidiaCalls, 2, 'no fallback -> NVIDIA is retried the full IMAGE_MAX_ATTEMPTS');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate defaults missing null and empty seed to 0', async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { name: 'missing', body: { prompt: 'a cat', model: 'schnell', size: 'square' } },
    { name: 'null', body: { prompt: 'a cat', model: 'schnell', size: 'square', seed: null } },
    { name: 'empty string', body: { prompt: 'a cat', model: 'schnell', size: 'square', seed: '' } },
  ];
  let providerPayload;

  globalThis.fetch = async function (_url, init) {
    providerPayload = JSON.parse(init.body);
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    for (const item of cases) {
      const response = await worker.fetch(jsonRequest('/generate', item.body), fakeEnv({ NVIDIA_API_KEY: 'test-key' }));
      const data = await response.json();
      assert.equal(response.status, 200, item.name);
      assert.equal(providerPayload.seed, 0, item.name);
      assert.equal(data.seed, 0, item.name);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate accepts seed boundary values', async () => {
  const originalFetch = globalThis.fetch;
  const seeds = [0, 2147483647];
  let providerPayload;

  globalThis.fetch = async function (_url, init) {
    providerPayload = JSON.parse(init.body);
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    for (const seed of seeds) {
      const response = await worker.fetch(
        jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed }),
        fakeEnv({ NVIDIA_API_KEY: 'test-key' })
      );
      const data = await response.json();
      assert.equal(response.status, 200, `seed ${seed}`);
      assert.equal(providerPayload.seed, seed, `seed ${seed}`);
      assert.equal(data.seed, seed, `seed ${seed}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate rejects invalid seed before provider access', async () => {
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;

  globalThis.fetch = async function () {
    providerCalls += 1;
    throw new Error('provider should not be called for invalid seed');
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: -1 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 400);
    assert.equal(data.code, 'bad_request');
    assert.match(data.error, /seed 必須是 0 到 2147483647 之間的整數/);
    assert.equal(providerCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate rejects non-integer seed values', async () => {
  const originalFetch = globalThis.fetch;
  const invalidSeeds = ['123', 1.5, true, 2147483648];
  let providerCalls = 0;

  globalThis.fetch = async function () {
    providerCalls += 1;
    throw new Error('provider should not be called for invalid seed');
  };

  try {
    for (const seed of invalidSeeds) {
      const response = await worker.fetch(
        jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed }),
        fakeEnv({ NVIDIA_API_KEY: 'test-key' })
      );
      const data = await response.json();
      assert.equal(response.status, 400, `seed ${String(seed)}`);
      assert.equal(data.code, 'bad_request', `seed ${String(seed)}`);
      assert.match(data.error, /seed 必須是 0 到 2147483647 之間的整數/, `seed ${String(seed)}`);
    }
    assert.equal(providerCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cloudflare static shell includes synced feature scripts and modals', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const tabsJs = await readFile(new URL('../public/static/tabs.js', import.meta.url), 'utf8');
  const expectedScripts = [
    '/static/tabs.js',
    '/static/generation-settings.js',
    '/static/elapsed-timer.js',
    '/static/prompt-enhancer.js',
    '/static/failure-advice.js',
    '/static/app.js',
    '/static/canvas-viewport.js',
    '/static/prompt-transform.js',
    '/static/provenance.js',
    '/static/provenance-inspector.js',
    '/static/history-store.js',
    '/static/history-wall.js',
    '/static/tutorial.js',
    '/static/prompt-pack.js',
  ];
  const scriptSrcs = [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)].map((match) => match[1]);

  assert.match(html, /id="plainPrompt"/);
  assert.match(html, /id="seed"/);
  assert.doesNotMatch(html, /id="avoid"/);
  assert.match(html, /id="historyGrid"/);
  assert.match(html, /id="resultActions"/);
  assert.match(html, /id="editPanel"/);
  assert.match(html, /id="editFiles"/);
  assert.match(html, /id="editGo"/);
  // 功能分頁：tablist + 四個分頁與面板（階段二：靈感併入生成分頁、用量移出主導覽）。
  assert.match(html, /class="tabs" role="tablist"/);
  assert.match(html, /id="tab-generate"[\s\S]*?data-tab="generate"/);
  assert.match(html, /id="panel-generate"/);
  // 靈感 tab 與 panel-ideas 已移除，靈感 section 併入生成分頁。
  assert.doesNotMatch(html, /id="tab-ideas"/);
  assert.doesNotMatch(html, /id="panel-ideas"/);
  assert.match(html, /id="ideasSection"/);
  assert.match(html, /id="tab-edit"[\s\S]*?data-tab="edit"/);
  assert.match(html, /id="panel-edit"/);
  assert.doesNotMatch(html, /id="tab-projects"/);
  assert.doesNotMatch(html, /id="panel-projects"/);
  assert.match(html, /id="panel-history"/);
  // 用量移出主導覽：無 tab-usage 按鈕，panel-usage 保留、由 footer 站長工具連結直達。
  assert.doesNotMatch(html, /id="tab-usage"/);
  assert.match(html, /id="panel-usage"/);
  assert.match(html, /id="openUsagePanel"/);
  assert.match(html, /id="copySettings"/);
  assert.match(html, /id="regenerate"/);
  assert.match(html, /id="tutorialModal"/);
  assert.match(html, /id="usageDashboard"/);
  assert.match(html, /<link rel="stylesheet" href="\/static\/styles\.css">/);
  assert.deepEqual(new Set(scriptSrcs), new Set(expectedScripts));
  for (const lazyScript of ['/static/image-edit.js', '/static/usage-dashboard.js']) {
    assert.match(tabsJs, new RegExp(lazyScript.replaceAll('.', '\\.')));
  }
  assert.ok(scriptSrcs.indexOf('/static/generation-settings.js') < scriptSrcs.indexOf('/static/app.js'));
  assert.ok(scriptSrcs.indexOf('/static/elapsed-timer.js') < scriptSrcs.indexOf('/static/app.js'));
});

test('Cloudflare static shell includes v1.4 workspace and PWA assets', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const manifest = await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8');
  const serviceWorker = await readFile(new URL('../public/service-worker.js', import.meta.url), 'utf8');

  assert.match(html, /id="historyDetailModal"/);
  assert.match(html, /id="promptEnhancer"/);
  assert.match(html, /id="historySearch"/);
  assert.match(html, /rel="manifest"/);
  assert.match(html, /src="\/static\/prompt-enhancer\.js"/);
  assert.match(html, /src="\/static\/failure-advice\.js"/);
  assert.match(manifest, /Fluxi 中文 AI 圖片產生器/);
  assert.match(serviceWorker, /CACHE_NAME/);
});

test('Cloudflare static assets stay synced with readable FastAPI sources', async () => {
  const appStaticRoot = new URL('../../app/static/', import.meta.url);
  const cloudflareStaticRoot = new URL('../public/static/', import.meta.url);
  const rootAssets = ['index.html', 'manifest.webmanifest', 'service-worker.js'];
  const appStaticFiles = (await collectRelativeFiles(appStaticRoot)).filter((file) => !rootAssets.includes(file));
  const cloudflareStaticFiles = await collectRelativeFiles(cloudflareStaticRoot);

  assert.deepEqual(cloudflareStaticFiles, appStaticFiles);

  for (const relativePath of cloudflareStaticFiles) {
    if (relativePath.endsWith('.js')) {
      const source = await readFile(new URL(relativePath, appStaticRoot), 'utf8');
      const deployed = await readFile(new URL(relativePath, cloudflareStaticRoot), 'utf8');
      const expected = transformSync(source, {
        loader: 'js',
        minify: true,
        target: 'es2018',
      }).code;
      assert.equal(deployed, expected, `${relativePath} should be the minified app/static source`);
    } else {
      assert.equal(
        await sha256(new URL(relativePath, cloudflareStaticRoot)),
        await sha256(new URL(relativePath, appStaticRoot)),
        `${relativePath} should match app/static`
      );
    }
  }

  for (const asset of rootAssets) {
    assert.equal(
      await sha256(new URL(`../public/${asset}`, import.meta.url)),
      await sha256(new URL(`../../app/static/${asset}`, import.meta.url)),
      `${asset} should match app/static`
    );
  }
});

test('Cloudflare sync script recursively covers nested static assets', async () => {
  const syncScript = await readFile(new URL('../scripts/sync-static.mjs', import.meta.url), 'utf8');

  assert.match(syncScript, /entry\.isDirectory\(\)/);
  assert.match(syncScript, /visit\(path\.join\(directory, entry\.name\), relativePath\)/);
  assert.match(syncScript, /path\.join\(publicStaticDir, relativePath\)/);
  assert.match(syncScript, /expectedStaticFiles/);
  assert.match(syncScript, /unlinkSync\(stalePath\)/);
  assert.match(syncScript, /\(stale\)/);
});

test('Cloudflare deploy wrapper is wired and normalizes known Wrangler success output', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const deployScript = await readFile(new URL('../scripts/deploy.mjs', import.meta.url), 'utf8');

  assert.equal(packageJson.scripts.deploy, 'node scripts/deploy.mjs');
  assert.equal(packageJson.scripts['deploy:dry-run'], 'node scripts/deploy.mjs --dry-run');
  assert.equal(packageJson.scripts['check:wrangler'], 'node scripts/check-wrangler-auth.mjs');
  assert.equal(packageJson.scripts['qa:browser:install'], 'playwright install chromium');
  assert.equal(packageJson.scripts['qa:browser'], 'node ../tests/e2e/cloudflare-v14-qa.mjs');
  assert.equal(packageJson.devDependencies.playwright, '^1.61.1');
  assert.match(deployScript, /hasSuccessfulDeployOutput/);
  assert.match(deployScript, /hasSuccessfulDryRunOutput/);
  assert.match(deployScript, /\[publicPreflightScript, '--root', repoDir, '--public'\]/);
  assert.match(deployScript, /Current Version ID/);
  assert.match(deployScript, /Deployed\\s\+flux-image-gen\\s\+triggers/);
  assert.match(deployScript, /Wrangler dry-run output verified/);
  assert.match(deployScript, /expected success markers were missing/);
  assert.match(deployScript, /failed before success markers/);
  assert.match(deployScript, /--dry-run: exiting now\./);
  assert.match(deployScript, /Normalizing exit code to 0/);
});

test('Cloudflare Wrangler auth checker diagnoses login and dry-run gates', async () => {
  const checker = await readFile(new URL('../scripts/check-wrangler-auth.mjs', import.meta.url), 'utf8');

  assert.match(checker, /wrangler whoami/);
  assert.match(checker, /project dry-run wrapper/);
  assert.match(checker, /CLOUDFLARE_API_TOKEN/);
  assert.match(checker, /npx wrangler login/);
  assert.match(checker, /redactOutput/);
  assert.match(checker, /redacted-email/);
  assert.match(checker, /redacted-account-id/);
  assert.match(checker, /redacted-token/);
  assert.match(checker, /--verbose/);
  assert.match(checker, /Raw Wrangler output was hidden/);
  assert.match(checker, /hasWhoamiSuccess/);
  assert.match(checker, /hasConfigSuccess/);
  assert.match(checker, /runDeployDryRun/);
  assert.match(checker, /scripts\/deploy\.mjs/);
  assert.match(checker, /isLikelyCrashExit/);
  assert.match(checker, /formatExitCode/);
  assert.match(checker, /process\.versions\.node/);
  assert.match(checker, /Node 20 或 22 LTS/);
  assert.match(checker, /UV_HANDLE_CLOSING/);
  assert.match(checker, /CommandLineArgsError/);
  assert.match(checker, /Account ID/);
  assert.match(checker, /--dry-run:\\s\+exiting now\\\./);
  assert.match(checker, /AI binding/);
  assert.match(checker, /rate limit binding/);
  assert.match(checker, /PASS: Wrangler login and dry-run configuration are verifiable/);
});


test('POST /client-error accepts sanitized frontend error reports and emits request id', async () => {
  const originalWarn = console.warn;
  const logs = [];
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    const response = await worker.fetch(
      jsonRequest('/client-error', {
        message: 'boom'.repeat(1000),
        stack: 'Error: boom\n    at https://example.test/static/app.js:1:1',
        url: 'https://example.test/?prompt=secret',
        userAgent: 'qa-browser',
        extra: 'ignore-me',
      }),
      fakeEnv()
    );

    assert.equal(response.status, 204);
    assert.match(response.headers.get('x-request-id'), /^req_/);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /client_error/);
    assert.match(logs[0], /qa-browser/);
    assert.doesNotMatch(logs[0], /ignore-me/);
    assert.ok(logs[0].length < 2500);
  } finally {
    console.warn = originalWarn;
  }
});

test('Cloudflare package exposes repeatable performance QA scripts', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const perfScript = await readFile(new URL('../../tests/e2e/cloudflare-perf-qa.mjs', import.meta.url), 'utf8');

  assert.equal(packageJson.scripts['qa:perf'], 'node ../tests/e2e/cloudflare-perf-qa.mjs');
  assert.match(perfScript, /largest-contentful-paint/);
  assert.match(perfScript, /layout-shift/);
  assert.match(perfScript, /transferSize/);
  assert.match(perfScript, /response\.body\(\)/);
  assert.match(perfScript, /scriptTransferKb:\s*150/);
  assert.match(perfScript, /thirdPartyScriptTransferKb/);
  assert.match(perfScript, /thirdPartyTransferKb/);
  assert.match(perfScript, /allTransferKb/);
  assert.match(perfScript, /first-party total transfer KB/);
  assert.match(perfScript, /first-party script transfer KB/);
  assert.match(perfScript, /waitUntil:\s*'domcontentloaded'/);
  assert.doesNotMatch(perfScript, /waitUntil:\s*'networkidle'/);
});

test('POST /generate retries a transient 5xx then succeeds', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const env = fakeEnv({
    NVIDIA_API_KEY: 'test-key',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_COST_USD_PER_IMAGE: '0.01',
  });

  globalThis.fetch = async function () {
    calls += 1;
    if (calls === 1) {
      return new Response('upstream unavailable', { status: 503 });
    }
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      env
    );
    const data = await response.json();
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
    assert.equal(data.provider, 'nvidia');
    assert.equal(Object.hasOwn(data, 'providerAttempts'), false);
    assert.equal(usage.totalAttempts, 2);
    assert.equal(usage.estimatedCostUsd, 0.02);
    assert.equal(usage.byProvider.nvidia.attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate surfaces the error after exhausting retries on 5xx', async () => {
  resetUsageMetrics();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const env = fakeEnv({
    NVIDIA_API_KEY: 'test-key',
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_COST_USD_PER_IMAGE: '0.01',
  });

  globalThis.fetch = async function () {
    calls += 1;
    return new Response(JSON.stringify({ error: 'overloaded' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      env
    );
    const data = await response.json();
    const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
    assert.equal(response.status, 503);
    assert.equal(calls, 2);
    assert.equal(data.code, 'nvidia_error');
    assert.equal(usage.totalAttempts, 2);
    assert.equal(usage.estimatedCostUsd, 0.02);
    assert.equal(usage.byProvider.nvidia.attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate returns 429 when the rate limiter rejects the request', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async function () {
    fetchCalls += 1;
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({
        NVIDIA_API_KEY: 'test-key',
        GENERATE_RATE_LIMITER: { limit: async () => ({ success: false }) },
      })
    );
    const data = await response.json();
    assert.equal(response.status, 429);
    assert.equal(data.code, 'rate_limited');
    assert.equal(fetchCalls, 0, 'must not call the provider when rate limited');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate proceeds when the rate limiter allows the request', async () => {
  const originalFetch = globalThis.fetch;
  let limiterKey;
  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({
        NVIDIA_API_KEY: 'test-key',
        GENERATE_RATE_LIMITER: {
          limit: async ({ key }) => {
            limiterKey = key;
            return { success: true };
          },
        },
      })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'nvidia');
    assert.equal(limiterKey, 'anonymous');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate rate limiter keys by Cloudflare client IP', async () => {
  const originalFetch = globalThis.fetch;
  let limiterKey;
  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      new Request('https://example.test/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.77' },
        body: JSON.stringify({ prompt: 'a cat', model: 'schnell', size: 'square' }),
      }),
      fakeEnv({
        NVIDIA_API_KEY: 'test-key',
        GENERATE_RATE_LIMITER: {
          limit: async ({ key }) => {
            limiterKey = key;
            return { success: true };
          },
        },
      })
    );
    assert.equal(response.status, 200);
    assert.equal(limiterKey, '203.0.113.77');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate/batch is rate limited before image generation', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 4 }),
    fakeEnv({
      AI: ai,
      GENERATE_RATE_LIMITER: { limit: async () => ({ success: false }) },
    })
  );
  const data = await response.json();

  assert.equal(response.status, 429);
  assert.equal(data.code, 'rate_limited');
  assert.equal(ai.calls.length, 0, 'must not call Workers AI when rate limited');
});

function fakeBucket() {
  const store = new Map();
  return {
    store,
    async put(key, value, options) {
      store.set(key, { value, options });
    },
    async get(key) {
      if (!store.has(key)) return null;
      const entry = store.get(key);
      return {
        body: entry.value,
        httpMetadata: entry.options?.httpMetadata,
        customMetadata: entry.options?.customMetadata,
      };
    },
    async delete(key) {
      store.delete(key);
    },
    async list(options = {}) {
      const prefix = options.prefix || '';
      const limit = options.limit || 1000;
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = options.cursor ? Math.max(0, Number(options.cursor)) : 0;
      const selected = keys.slice(start, start + limit);
      const next = start + selected.length;
      return {
        objects: selected.map((key) => ({
          key,
          customMetadata: options.include?.includes('customMetadata')
            ? store.get(key).options?.customMetadata
            : undefined,
        })),
        truncated: next < keys.length,
        cursor: next < keys.length ? String(next) : undefined,
      };
    },
  };
}

function galleryEnv(bucket, extra = {}) {
  return fakeEnv({ IMAGE_BUCKET: bucket, GALLERY_TOKEN_SECRET: TEST_GALLERY_SECRET, ...extra });
}

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

test('POST /gallery returns 503 when no R2 bucket is bound', async () => {
  const response = await worker.fetch(
    jsonRequest('/gallery', { image: TINY_PNG_DATA_URL }),
    fakeEnv()
  );
  const data = await response.json();
  assert.equal(response.status, 503);
  assert.equal(data.code, 'gallery_disabled');
});

test('POST /gallery is fail-closed when GALLERY_TOKEN_SECRET is missing', async () => {
  const bucket = fakeBucket();
  const response = await worker.fetch(
    jsonRequest('/gallery', { image: TINY_PNG_DATA_URL }),
    fakeEnv({ IMAGE_BUCKET: bucket })
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'unauthorized');
  assert.equal(bucket.store.size, 0);
});

test('POST /gallery stores the image and GET /gallery/:id round-trips it', async () => {
  const bucket = fakeBucket();

  const saveResponse = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'a cat', seed: 7 } }),
    galleryEnv(bucket)
  );
  const saved = await saveResponse.json();
  assert.equal(saveResponse.status, 201);
  assert.match(saved.id, /\.png$/);
  assert.equal(saved.url, `/gallery/${saved.id}`);
  assert.equal(saved.shareUrl, `/share/${saved.id}`);
  assert.equal(saved.storage.image, 'R2');
  assert.equal(saved.storage.metadata, 'R2 JSON');
  assert.equal(bucket.store.size, 2);
  assert.equal(bucket.store.has(`gallery/${saved.id}`), true);
  assert.equal(bucket.store.has(`gallery-meta/${saved.id}.json`), true);

  const getResponse = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.headers.get('content-type'), 'image/png');
  const bytes = new Uint8Array(await getResponse.arrayBuffer());
  assert.ok(bytes.length > 0);
});

test('POST /gallery keeps prompt private by default and only stores it when explicitly public', async () => {
  const privateBucket = fakeBucket();
  const privateResponse = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'secret prompt', seed: 7 } }),
    galleryEnv(privateBucket)
  );
  const privateSaved = await privateResponse.json();
  const privateMeta = JSON.parse(privateBucket.store.get(`gallery-meta/${privateSaved.id}.json`).value);
  assert.equal(privateSaved.promptPublic, false);
  assert.equal(privateMeta.promptPublic, false);
  assert.equal(Object.hasOwn(privateMeta.metadata, 'prompt'), false);

  const publicBucket = fakeBucket();
  const publicResponse = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'public prompt', promptPublic: true, visibility: 'public' } }),
    galleryEnv(publicBucket)
  );
  const publicSaved = await publicResponse.json();
  const publicMeta = JSON.parse(publicBucket.store.get(`gallery-meta/${publicSaved.id}.json`).value);
  assert.equal(publicSaved.promptPublic, true);
  assert.equal(publicSaved.visibility, 'public');
  assert.equal(publicMeta.metadata.prompt, 'public prompt');
});

test('GET /api/gallery requires admin token and lists cloud metadata without delete hashes', async () => {
  const bucket = fakeBucket();
  const env = galleryEnv(bucket, { GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const first = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { title: '第一張', prompt: 'private prompt', model: 'schnell', size: 'square' } }),
    env
  );
  const second = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { title: '第二張', prompt: 'public prompt', promptPublic: true, visibility: 'public', seed: 9, mode: 'agent' } }),
    env
  );
  const firstSaved = await first.json();
  const secondSaved = await second.json();

  const noToken = await worker.fetch(new Request('https://example.test/api/gallery', { method: 'GET' }), env);
  assert.equal(noToken.status, 401);
  assert.equal((await noToken.json()).code, 'unauthorized');

  const disabled = await worker.fetch(
    new Request('https://example.test/api/gallery', { method: 'GET', headers: { 'X-Gallery-Admin-Token': 'admin-secret' } }),
    galleryEnv(bucket)
  );
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).code, 'admin_gallery_disabled');

  const listed = await worker.fetch(
    new Request('https://example.test/api/gallery?limit=1', { method: 'GET', headers: { 'X-Gallery-Admin-Token': 'admin-secret' } }),
    env
  );
  const data = await listed.json();
  const body = JSON.stringify(data);
  assert.equal(listed.status, 200);
  assert.equal(data.items.length, 1);
  assert.equal(data.truncated, true);
  assert.equal(typeof data.cursor, 'string');
  assert.equal(data.items[0].imageUrl.startsWith('/gallery/'), true);
  assert.equal(data.items[0].shareUrl.startsWith('/share/'), true);
  assert.equal(body.includes('deleteTokenHash'), false);
  assert.equal(body.includes('private prompt'), false);

  const listedAll = await worker.fetch(
    new Request('https://example.test/api/gallery', { method: 'GET', headers: { 'X-Gallery-Admin-Token': 'admin-secret' } }),
    env
  );
  const allData = await listedAll.json();
  assert.equal(listedAll.status, 200);
  assert.deepEqual(new Set(allData.items.map((item) => item.id)), new Set([firstSaved.id, secondSaved.id]));
  assert.equal(allData.items.some((item) => item.promptPublic === true && item.visibility === 'public' && item.mode === 'agent'), true);
});

test('DELETE /gallery/:id deletes image and metadata only with the owner delete token', async () => {
  const bucket = fakeBucket();
  const saveResponse = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'delete me', seed: 7 } }),
    galleryEnv(bucket)
  );
  const saved = await saveResponse.json();
  const deleteUrl = new URL(`https://example.test${saved.deleteUrl}`);
  const deleteToken = deleteUrl.searchParams.get('deleteToken');
  const metaBefore = JSON.parse(bucket.store.get(`gallery-meta/${saved.id}.json`).value);

  assert.equal(saveResponse.status, 201);
  assert.equal(typeof saved.deleteUrl, 'string');
  assert.match(saved.deleteUrl, new RegExp(`^/gallery/${saved.id}/delete\\?deleteToken=`));
  assert.equal(typeof deleteToken, 'string');
  assert.equal(JSON.stringify(metaBefore).includes(deleteToken), false);
  assert.equal(typeof metaBefore.deleteTokenHash, 'string');

  const deletePage = await worker.fetch(
    new Request(`https://example.test${saved.deleteUrl}`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  const deletePageHtml = await deletePage.text();
  assert.equal(deletePage.status, 200);
  assert.match(deletePageHtml, /刪除雲端作品/);
  assert.match(deletePageHtml, /確認刪除雲端作品/);
  assert.match(deletePageHtml, /method: 'DELETE'/);
  assert.equal(bucket.store.size, 2, 'opening the delete page must not delete the work');

  const invalidDeletePage = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}/delete?deleteToken=bad-token`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  const invalidDeletePageHtml = await invalidDeletePage.text();
  assert.equal(invalidDeletePage.status, 401);
  assert.match(invalidDeletePageHtml, /刪除授權無效/);

  const missingToken = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}`, { method: 'DELETE' }),
    galleryEnv(bucket)
  );
  assert.equal(missingToken.status, 401);
  assert.equal(bucket.store.size, 2);

  const badToken = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}?deleteToken=bad-token`, { method: 'DELETE' }),
    galleryEnv(bucket)
  );
  assert.equal(badToken.status, 401);
  assert.equal(bucket.store.size, 2);

  const deleted = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}?deleteToken=${encodeURIComponent(deleteToken)}`, { method: 'DELETE' }),
    galleryEnv(bucket)
  );
  const deletedBody = await deleted.json();
  assert.equal(deleted.status, 200);
  assert.equal(deletedBody.deleted, true);
  assert.equal(bucket.store.has(`gallery/${saved.id}`), false);
  assert.equal(bucket.store.has(`gallery-meta/${saved.id}.json`), false);

  const afterDelete = await worker.fetch(
    new Request(`https://example.test/gallery/${saved.id}`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  assert.equal(afterDelete.status, 404);
});

test('GET /share/:id hides prompts by default and only renders public prompts', async () => {
  const privateBucket = fakeBucket();
  const privateResponse = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'secret prompt', model: 'schnell', size: 'square', style: 'realistic', useCase: 'social' } }),
    galleryEnv(privateBucket)
  );
  const privateSaved = await privateResponse.json();
  const privateShare = await worker.fetch(
    new Request(`https://example.test/share/${privateSaved.id}`, { method: 'GET' }),
    galleryEnv(privateBucket)
  );
  const privateHtml = await privateShare.text();
  assert.equal(privateShare.status, 200);
  assert.match(privateHtml, /此作品未公開完整 prompt/);
  assert.match(privateHtml, /仍可套用公開設定/);
  assert.match(privateHtml, /Prompt：隱藏/);
  assert.match(privateHtml, /套用公開設定再生成/);
  assert.match(privateHtml, /複製模板設定/);
  assert.match(privateHtml, /model=schnell/);
  assert.match(privateHtml, /size=square/);
  assert.match(privateHtml, /style=realistic/);
  assert.match(privateHtml, /useCase=social/);
  assert.doesNotMatch(privateHtml, /secret prompt/);
  assert.doesNotMatch(privateHtml, /prompt=/);
  assert.match(privateHtml, /noindex,nofollow/);

  const publicBucket = fakeBucket();
  const publicResponse = await worker.fetch(
    signedGalleryRequest({
      image: TINY_PNG_DATA_URL,
      meta: {
        title: '測試作品標題',
        prompt: 'public <prompt>',
        promptPublic: true,
        visibility: 'public',
        seed: 9,
        mode: 'agent',
        model: 'schnell',
        size: 'landscape',
        style: 'cinematic',
        styleLabel: '電影感',
        useCase: 'ppt',
        useCaseLabel: '簡報插圖',
      },
    }),
    galleryEnv(publicBucket)
  );
  const publicSaved = await publicResponse.json();
  const publicShare = await worker.fetch(
    new Request(`https://example.test/share/${publicSaved.id}`, { method: 'GET' }),
    galleryEnv(publicBucket)
  );
  const publicHtml = await publicShare.text();
  assert.equal(publicShare.status, 200);
  assert.match(publicHtml, /測試作品標題/);
  assert.match(publicHtml, /public &lt;prompt&gt;/);
  assert.doesNotMatch(publicHtml, /public <prompt>/);
  assert.match(publicHtml, /複製 prompt 模板/);
  assert.match(publicHtml, /複製模板設定/);
  assert.match(publicHtml, /用這個 prompt 再生成/);
  assert.match(publicHtml, /prompt=public\+%3Cprompt%3E/);
  assert.match(publicHtml, /style=cinematic/);
  assert.match(publicHtml, /useCase=ppt/);
  assert.match(publicHtml, /智慧體模式/);
  assert.match(publicHtml, /風格：電影感/);
  assert.match(publicHtml, /用途：簡報插圖/);
  assert.match(publicHtml, /Prompt：公開/);
  assert.match(publicHtml, /index,follow/);
});

test('GET /share/:id does not leak sensitive metadata fields even if R2 metadata is polluted', async () => {
  const bucket = fakeBucket();
  const response = await worker.fetch(
    signedGalleryRequest({
      image: TINY_PNG_DATA_URL,
      meta: {
        title: '安全分享測試',
        prompt: 'visible public prompt',
        promptPublic: true,
        visibility: 'public',
        model: 'schnell',
        size: 'square',
      },
    }),
    galleryEnv(bucket)
  );
  const saved = await response.json();
  const metaKey = `gallery-meta/${saved.id}.json`;
  const stored = JSON.parse(bucket.store.get(metaKey).value);

  stored.deleteTokenHash = 'secret-delete-token-hash';
  stored.deleteUrl = `/gallery/${saved.id}/delete?deleteToken=raw-delete-token`;
  stored.metadata.providerPrompt = 'secret provider prompt';
  stored.metadata.negativePrompt = 'secret negative prompt';
  stored.metadata.apiKey = 'sk-live-secret-key';
  stored.metadata.nvidiaApiKey = 'nvapi-secret-key';
  stored.metadata.cloudDeleteUrl = `/gallery/${saved.id}/delete?deleteToken=cloud-delete-secret`;
  stored.metadata.deleteTokenHash = 'nested-delete-token-hash';
  stored.metadata.localImageData = 'data:image/png;base64,secret-local-image';
  bucket.store.set(metaKey, { value: JSON.stringify(stored), options: { httpMetadata: { contentType: 'application/json' } } });

  const share = await worker.fetch(
    new Request(`https://example.test/share/${saved.id}`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  const html = await share.text();

  assert.equal(share.status, 200);
  assert.match(html, /visible public prompt/);
  assert.match(html, /安全分享測試/);
  assert.doesNotMatch(html, /secret-delete-token-hash/);
  assert.doesNotMatch(html, /raw-delete-token/);
  assert.doesNotMatch(html, /cloud-delete-secret/);
  assert.doesNotMatch(html, /secret provider prompt/);
  assert.doesNotMatch(html, /secret negative prompt/);
  assert.doesNotMatch(html, /sk-live-secret-key/);
  assert.doesNotMatch(html, /nvapi-secret-key/);
  assert.doesNotMatch(html, /nested-delete-token-hash/);
  assert.doesNotMatch(html, /secret-local-image/);
  assert.doesNotMatch(html, /deleteToken/i);
  assert.doesNotMatch(html, /providerPrompt/);
  assert.doesNotMatch(html, /apiKey/);
});

test('POST /gallery requires a valid token when GALLERY_TOKEN_SECRET is set', async () => {
  const bucket = fakeBucket();
  const env = fakeEnv({ IMAGE_BUCKET: bucket, GALLERY_TOKEN_SECRET: 'test-secret' });

  const noToken = await worker.fetch(jsonRequest('/gallery', { image: TINY_PNG_DATA_URL }), env);
  assert.equal(noToken.status, 401);
  assert.equal((await noToken.json()).code, 'unauthorized');

  const badToken = await worker.fetch(
    new Request('https://example.test/gallery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gallery-Token': `${Date.now()}.deadbeef` },
      body: JSON.stringify({ image: TINY_PNG_DATA_URL }),
    }),
    env
  );
  assert.equal(badToken.status, 401);

  // A token minted by /generate (demo path, no NVIDIA key needed) is accepted.
  const gen = await worker.fetch(jsonRequest('/generate', { prompt: 'a cat' }), env);
  const genData = await gen.json();
  assert.equal(typeof genData.galleryToken, 'string');

  const withToken = await worker.fetch(
    new Request('https://example.test/gallery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gallery-Token': genData.galleryToken },
      body: JSON.stringify({ image: genData.image }),
    }),
    env
  );
  assert.equal(withToken.status, 201);
  assert.equal([...bucket.store.keys()].filter((key) => key.startsWith('gallery')).length, 2);
});

test('POST /gallery rejects tokens not bound to the posted image bytes', async () => {
  const bucket = fakeBucket();
  const env = galleryEnv(bucket);
  const otherImage = `data:image/png;base64,${Buffer.from('some other png bytes').toString('base64')}`;

  // A validly-signed token for a different image must not authorize this save.
  const mismatched = await worker.fetch(
    galleryRequestWithToken({ image: TINY_PNG_DATA_URL }, galleryTokenForImage(otherImage)),
    env
  );
  assert.equal(mismatched.status, 401);
  assert.equal((await mismatched.json()).code, 'unauthorized');

  // The token /generate returns is bound to the generated image, not any other.
  const gen = await worker.fetch(jsonRequest('/generate', { prompt: 'a cat' }), env);
  const genData = await gen.json();
  const wrongImage = await worker.fetch(
    galleryRequestWithToken({ image: TINY_PNG_DATA_URL }, genData.galleryToken),
    env
  );
  assert.equal(wrongImage.status, 401);
  assert.equal((await wrongImage.json()).code, 'unauthorized');
  assert.equal([...bucket.store.keys()].filter((key) => key.startsWith('gallery')).length, 0);
});

test('POST /gallery rejects legacy timestamp-only and expired image-bound tokens', async () => {
  const bucket = fakeBucket();
  const env = galleryEnv(bucket);

  const legacyTs = Date.now().toString();
  const legacySig = createHmac('sha256', TEST_GALLERY_SECRET).update(legacyTs).digest('hex');
  const legacy = await worker.fetch(
    galleryRequestWithToken({ image: TINY_PNG_DATA_URL }, `${legacyTs}.${legacySig}`),
    env
  );
  assert.equal(legacy.status, 401);
  assert.equal((await legacy.json()).code, 'unauthorized');

  const expiredTs = (Date.now() - 3 * 60 * 60 * 1000).toString();
  const expired = await worker.fetch(
    galleryRequestWithToken(
      { image: TINY_PNG_DATA_URL },
      galleryTokenForImage(TINY_PNG_DATA_URL, TEST_GALLERY_SECRET, expiredTs)
    ),
    env
  );
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).code, 'unauthorized');
  assert.equal(bucket.store.size, 0);
});

test('POST /generate/batch issues an image-bound galleryToken on each image item', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  try {
    const bucket = fakeBucket();
    const env = galleryEnv(bucket, { NVIDIA_API_KEY: 'test-key' });
    const response = await worker.fetch(
      jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 2 }),
      env
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.images.length, 2);
    assert.equal(Object.hasOwn(data, 'galleryToken'), false);
    for (const item of data.images) {
      assert.equal(typeof item.galleryToken, 'string');
      const saved = await worker.fetch(
        galleryRequestWithToken({ image: item.image }, item.galleryToken),
        env
      );
      assert.equal(saved.status, 201);
      const wrong = await worker.fetch(
        galleryRequestWithToken({ image: TINY_PNG_DATA_URL }, item.galleryToken),
        env
      );
      assert.equal(wrong.status, 401);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /gallery deletes the stored image and returns 502 when the metadata write fails', async () => {
  const bucket = fakeBucket();
  const realPut = bucket.put;
  bucket.put = async (key, value, options) => {
    if (key.startsWith('gallery-meta/')) throw new Error('r2 metadata write failed');
    return realPut(key, value, options);
  };

  const response = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'a cat' } }),
    galleryEnv(bucket)
  );
  const data = await response.json();
  assert.equal(response.status, 502);
  assert.equal(data.code, 'gallery_save_failed');
  assert.equal(bucket.store.size, 0, 'the orphaned image object must be deleted');
});

test('POST /gallery returns gallery_cleanup_failed and logs the orphan key when image cleanup also fails', async () => {
  const bucket = fakeBucket();
  const realPut = bucket.put;
  bucket.put = async (key, value, options) => {
    if (key.startsWith('gallery-meta/')) throw new Error('r2 metadata write failed');
    return realPut(key, value, options);
  };
  bucket.delete = async () => { throw new Error('r2 delete failed'); };

  const errors = [];
  const realError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const response = await worker.fetch(
      signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'a cat' } }),
      galleryEnv(bucket)
    );
    const data = await response.json();
    assert.equal(response.status, 502);
    assert.equal(data.code, 'gallery_cleanup_failed');
    const orphans = [...bucket.store.keys()].filter((key) => key.startsWith('gallery/'));
    assert.equal(orphans.length, 1, 'the image object remains when cleanup fails');
    assert.equal(bucket.store.has('gallery-meta/' + orphans[0].slice('gallery/'.length) + '.json'), false);
    assert.ok(
      errors.some((line) => line.includes(orphans[0])),
      'the orphaned image key must be logged via console.error'
    );
  } finally {
    console.error = realError;
  }
});

test('verifyGalleryToken always enforces the image binding', async () => {
  const { checkGalleryTokenSignature, issueGalleryToken, verifyGalleryToken } = await import('../src/gallery.js');
  const env = galleryEnv(fakeBucket());
  const token = await issueGalleryToken(env, TINY_PNG_DATA_URL);
  const imageBytes = Buffer.from(TINY_PNG_DATA_URL.split(',')[1], 'base64');

  assert.equal(typeof token, 'string');
  assert.equal(await checkGalleryTokenSignature(env, token), true);
  assert.equal(await verifyGalleryToken(env, token), false, 'omitted imageBytes must not bypass the binding');
  assert.equal(await verifyGalleryToken(env, token, undefined), false);
  assert.equal(await verifyGalleryToken(env, token, imageBytes), true);
  const otherBytes = Buffer.from('some other png bytes');
  assert.equal(await verifyGalleryToken(env, token, otherBytes), false);
});

test('GET /share/:id keeps custom width/height in the regenerate link', async () => {
  const bucket = fakeBucket();
  const saveResponse = await worker.fetch(
    signedGalleryRequest({
      image: TINY_PNG_DATA_URL,
      meta: { prompt: 'custom sized cat', promptPublic: true, model: 'schnell', size: 'custom', width: 640, height: 768 },
    }),
    galleryEnv(bucket)
  );
  const saved = await saveResponse.json();
  assert.equal(saveResponse.status, 201);
  const stored = JSON.parse(bucket.store.get(`gallery-meta/${saved.id}.json`).value);
  assert.equal(stored.metadata.width, 640);
  assert.equal(stored.metadata.height, 768);

  const share = await worker.fetch(
    new Request(`https://example.test/share/${saved.id}`, { method: 'GET' }),
    galleryEnv(bucket)
  );
  const html = await share.text();
  assert.equal(share.status, 200);
  assert.match(html, /size=custom/);
  assert.match(html, /width=640/);
  assert.match(html, /height=768/);
});

test('sanitizeGalleryMeta drops width/height outside the custom range', async () => {
  const { sanitizeGalleryMeta } = await import('../src/gallery.js');
  const out = sanitizeGalleryMeta({ size: 'custom', width: 100, height: 4000, model: 'schnell' });
  assert.equal(Object.hasOwn(out, 'width'), false);
  assert.equal(Object.hasOwn(out, 'height'), false);
  const ok = sanitizeGalleryMeta({ size: 'custom', width: 256, height: 1920 });
  assert.equal(ok.width, 256);
  assert.equal(ok.height, 1920);
});

test('POST /gallery accepts a realistic-size image larger than the generic 64KB JSON cap', async () => {
  const bucket = fakeBucket();
  // ~150KB of valid base64 (no interior padding) — matches a real 1024×1024
  // generation, which the old shared 64KB readJsonPayload cap rejected.
  const bigImage = 'data:image/png;base64,' + 'QUJD'.repeat(38400);

  const response = await worker.fetch(
    signedGalleryRequest({ image: bigImage, meta: { prompt: 'big qa image' } }),
    galleryEnv(bucket)
  );
  const data = await response.json();
  assert.equal(response.status, 201);
  assert.match(data.id, /\.png$/);
  assert.equal(bucket.store.size, 2);
});

test('GET /gallery/:id returns 404 for an unknown id', async () => {
  const response = await worker.fetch(
    new Request('https://example.test/gallery/does-not-exist.png', { method: 'GET' }),
    fakeEnv({ IMAGE_BUCKET: fakeBucket() })
  );
  const data = await response.json();
  assert.equal(response.status, 404);
  assert.equal(data.code, 'not_found');
});

test('POST /gallery rejects a non-data-URL image', async () => {
  const bucket = fakeBucket();
  const response = await worker.fetch(
    signedGalleryRequest({ image: 'https://example.test/not-allowed.png' }),
    galleryEnv(bucket)
  );
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.equal(data.code, 'bad_request');
});

test('disabled cloud gallery rejects saves while existing routes retain their contracts', async () => {
  const env = fakeEnv({ GALLERY_ENABLED: 'false', IMAGE_BUCKET: fakeBucket(), GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const saved = await worker.fetch(jsonRequest('/gallery', { image: 'data:image/png;base64,ZmFrZQ==' }), env);
  assert.equal(saved.status, 404);
  assert.equal((await saved.json()).code, 'gallery_disabled');
  const missingImage = await worker.fetch(new Request('https://example.test/gallery/old.png'), env);
  assert.equal(missingImage.status, 404);
  assert.equal((await missingImage.json()).code, 'not_found');
  const missingShare = await worker.fetch(new Request('https://example.test/share/old.png'), env);
  assert.equal(missingShare.status, 404);
  const listing = await worker.fetch(adminGet('/api/gallery'), env);
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).items, []);
  assert.equal(env.IMAGE_BUCKET.store.size, 0);
});

test('POST /generate/batch returns an images array of the requested count', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async function () {
    fetchCalls += 1;
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 3 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.images.length, 3);
    assert.equal(fetchCalls, 3);
    for (const item of data.images) {
      assert.equal(item.provider, 'nvidia');
      assert.equal(typeof item.seed, 'number');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate/batch returns demo images when no NVIDIA key is set', async () => {
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 2 }),
    fakeEnv()
  );
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.images.length, 2);
  assert.equal(data.images[0].provider, 'demo');
});

test('POST /generate/batch rejects an out-of-range count', async () => {
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 9 }),
    fakeEnv({ NVIDIA_API_KEY: 'test-key' })
  );
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.equal(data.code, 'bad_request');
  assert.match(data.error, /count/);
});

test('POST /generate/batch returns partial successes and records every image attempt', async () => {
  resetUsageMetrics();
  const ai = fakeAi([
    new Error('NSFW content detected'),
    { image: 'iVBORw0KGgo=' },
    { image: 'iVBORw0KGgo=' },
    { image: 'iVBORw0KGgo=' },
  ]);
  const env = fakeEnv({ AI: ai, GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 4 }),
    env
  );
  const data = await response.json();
  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

  assert.equal(response.status, 200);
  assert.equal(data.partial, true);
  assert.equal(data.images.length, 3);
  assert.equal(data.errors.length, 1);
  assert.equal(data.errors[0].index, 0);
  assert.equal(data.errors[0].code, 'content_filtered');
  assert.equal(ai.calls.length, 4);
  assert.equal(usage.totalRequests, 4);
  assert.equal(usage.successRequests, 3);
  assert.equal(usage.failedRequests, 1);
  assert.equal(usage.generatedImages, 3);
  assert.equal(usage.byProvider['workers-ai'].images, 3);
});

test('POST /generate/batch serializes provider calls limited to one in-flight request', async () => {
  const originalFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight > 1) {
      inFlight -= 1;
      return new Response(JSON.stringify({ error: 'synthetic provider capacity exceeded' }), { status: 429 });
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const response = await worker.fetch(
      jsonRequest('/generate/batch', { prompt: 'a cat', model: 'dev', size: 'square', count: 4, seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'synthetic-capacity-test', POLLINATIONS_FALLBACK_ENABLED: 'false' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.images.length, 4);
    assert.equal(data.errors.length, 0);
    assert.equal(maxInFlight, 1);
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate/batch returns non-2xx when every image fails', async () => {
  resetUsageMetrics();
  const ai = fakeAi([
    new Error('NSFW content detected'),
    new Error('NSFW content detected'),
  ]);
  const env = fakeEnv({ AI: ai, GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 2 }),
    env
  );
  const body = await response.json();
  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();

  assert.equal(response.status, 422);
  assert.equal(body.code, 'content_filtered');
  assert.equal(ai.calls.length, 2);
  assert.equal(usage.totalRequests, 2);
  assert.equal(usage.failedRequests, 2);
  assert.equal(usage.generatedImages, 0);
});

function fakeAi(result) {
  const calls = [];
  // Pass an array to script one outcome per call (e.g. fail once, then succeed).
  const queue = Array.isArray(result) ? [...result] : null;
  return {
    calls,
    async run(model, args) {
      let fields;
      if (args.multipart) {
        // Reconstruct the multipart form the Worker sent so tests can assert on fields.
        const req = new Request('https://fake.test', {
          method: 'POST',
          headers: { 'content-type': args.multipart.contentType },
          body: args.multipart.body,
          // Node's fetch Request requires duplex for stream bodies (workerd does not).
          duplex: 'half',
        });
        const form = await req.formData();
        fields = Object.fromEntries(form.entries());
      } else {
        fields = { ...args };
      }
      calls.push({ model, fields });
      const outcome = queue ? queue.shift() : result;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
}

test('POST /generate model=schnell uses Workers AI with size and a real seed', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'landscape', seed: 0 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'workers-ai');
  assert.equal(data.width, 1344);
  assert.equal(data.height, 768);
  assert.ok(data.seed >= 1, 'seed 0 must be replaced with a real random seed');
  assert.match(data.image, /^data:image\/png;base64,/);
  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].model, '@cf/black-forest-labs/flux-2-klein-4b');
  assert.equal(ai.calls[0].fields.prompt, 'a cat');
  assert.equal(ai.calls[0].fields.width, '1344');
  assert.equal(ai.calls[0].fields.height, '768');
  assert.equal(String(data.seed), ai.calls[0].fields.seed);
});

test('POST /generate model=schnell prefers NVIDIA dev over Workers AI when a key exists', async () => {
  const originalFetch = globalThis.fetch;
  let providerUrl;
  let providerPayload;
  globalThis.fetch = async function (url, init) {
    providerUrl = String(url);
    providerPayload = JSON.parse(init.body);
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 12345, steps: 15, cfgScale: 3.5 }),
      fakeEnv({ AI: ai, NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.match(providerUrl, /flux\.1-dev$/);
    assert.equal(data.provider, 'nvidia');
    assert.equal(data.model, 'dev');
    // The merged fast tier must honor the user's tuning fields.
    assert.equal(providerPayload.steps, 15);
    assert.equal(providerPayload.cfg_scale, 3.5);
    assert.equal(ai.calls.length, 0, 'Workers AI must not run when NVIDIA is available');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate rejects out-of-range steps and cfgScale with 400', async () => {
  for (const body of [
    { prompt: 'a cat', model: 'dev', size: 'square', steps: 0 },
    { prompt: 'a cat', model: 'dev', size: 'square', steps: 51 },
    { prompt: 'a cat', model: 'dev', size: 'square', cfgScale: 0.5 },
    { prompt: 'a cat', model: 'dev', size: 'square', cfgScale: 11 },
  ]) {
    const response = await worker.fetch(
      jsonRequest('/generate', body),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(data.code, 'bad_request');
  }
});

test('POST /generate model=schnell uses FLUX.1 schnell for the default square preset', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 12345 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.provider, 'workers-ai');
  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].model, '@cf/black-forest-labs/flux-1-schnell');
  assert.deepEqual(ai.calls[0].fields, { prompt: 'a cat', seed: 12345, steps: 4 });
});

test('POST /generate supports productized use-case size presets on Workers AI', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a mobile wallpaper', model: 'schnell', size: 'mobile_wallpaper', seed: 123 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(data.width, 768);
  assert.equal(data.height, 1664);
  assert.equal(ai.calls[0].fields.width, '768');
  assert.equal(ai.calls[0].fields.height, '1664');
});

test('POST /generate supports and validates custom dimensions on Workers AI', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const ok = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a custom poster', model: 'schnell', size: 'custom', width: 1152, height: 1536, seed: 123 }),
    fakeEnv({ AI: ai })
  );
  const okBody = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(okBody.width, 1152);
  assert.equal(okBody.height, 1536);
  assert.equal(ai.calls[0].fields.width, '1152');
  assert.equal(ai.calls[0].fields.height, '1536');

  const invalid = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a custom poster', model: 'schnell', size: 'custom', width: 1000, height: 1536, seed: 123 }),
    fakeEnv({ AI: fakeAi({ image: 'iVBORw0KGgo=' }) })
  );
  const invalidBody = await invalid.json();
  assert.equal(invalid.status, 400);
  assert.equal(invalidBody.code, 'bad_request');
  assert.match(invalidBody.error, /自訂尺寸寬高必須是 256 到 1920/);
});

test('POST /generate model=schnell keeps an explicit seed on Workers AI', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 12345 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(data.seed, 12345);
  assert.equal(ai.calls[0].fields.seed, 12345);
});

test('POST /generate model=schnell maps a Workers AI failure to a clean 502', async () => {
  const ai = fakeAi(new Error('model overloaded: internal binding rpc detail'));
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 502);
  assert.equal(data.code, 'workers_ai_error');
  // The raw provider error must stay server-side, not leak to the client.
  assert.ok(!data.error.includes('internal binding rpc detail'), 'raw error must not leak');
  assert.equal(ai.calls.length, 1, 'an uncancellable Workers AI run must never be retried');
});

test('POST /generate model=schnell does not retry even if a later call would succeed', async () => {
  const ai = fakeAi([new Error('model overloaded'), { image: 'iVBORw0KGgo=' }]);
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 42 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 502);
  assert.equal(data.code, 'workers_ai_error');
  assert.equal(ai.calls.length, 1);
});

test('POST /generate never crosses to NVIDIA after a Workers AI run starts', async () => {
  const originalFetch = globalThis.fetch;
  let nvidiaCalls = 0;
  globalThis.fetch = async function () {
    nvidiaCalls += 1;
    throw new Error('NVIDIA must not be called after Workers AI starts');
  };
  const ai = fakeAi(new Error('model overloaded'));

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'landscape', seed: 42 }),
      fakeEnv({ AI: ai })
    );
    const data = await response.json();
    assert.equal(response.status, 502);
    assert.equal(data.code, 'workers_ai_error');
    assert.equal(ai.calls.length, 1);
    assert.equal(nvidiaCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate model=schnell extracts alternate Workers AI response shapes', async () => {
  const longB64 = 'iVBORw0KGgoAAAANSUhEUg'.repeat(6);
  const ai = fakeAi({ images: [longB64] });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.provider, 'workers-ai');
  assert.match(data.image, /^data:image\/png;base64,/);
});

test('POST /generate model=schnell maps a Workers AI safety rejection to 422 without retry', async () => {
  const ai = fakeAi(new Error('InferenceUpstreamError: NSFW content detected in prompt'));
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 422);
  assert.equal(data.code, 'content_filtered');
  assert.equal(ai.calls.length, 1, 'a deterministic safety rejection must not be retried');
});

test('POST /generate model=schnell maps a CONTENT_FILTERED artifact from Workers AI to 422', async () => {
  const ai = fakeAi({ artifacts: [{ finishReason: 'CONTENT_FILTERED', base64: 'iVBORw0KGgo=' }] });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 422);
  assert.equal(data.code, 'content_filtered');
});

test('POST /generate model=schnell maps a Workers AI timeout to a clean 504', async () => {
  resetUsageMetrics();
  const ai = fakeAi(Object.assign(new Error('hang'), { name: 'TimeoutError' }));
  const env = fakeEnv({
    AI: ai,
    GALLERY_ADMIN_TOKEN: 'admin-secret',
    USAGE_ESTIMATED_COST_USD_PER_IMAGE: '0.01',
  });
  const response = await worker.fetch(
    jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
    env
  );
  const data = await response.json();
  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
  assert.equal(response.status, 504);
  assert.equal(data.code, 'timeout');
  assert.equal(ai.calls.length, 1);
  assert.equal(usage.totalAttempts, 1);
  assert.equal(usage.estimatedCostUsd, 0.01);
  assert.equal(usage.byProvider['workers-ai'].attempts, 1);
});

test('POST /generate/batch model=schnell runs every image on Workers AI', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 3 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.images.length, 3);
  assert.equal(ai.calls.length, 3);
  for (const item of data.images) {
    assert.equal(item.provider, 'workers-ai');
    assert.ok(item.seed >= 1, 'batch variation seeds must be real random seeds');
  }
  // Each call must carry the seed it reported back (reproducibility contract).
  const sentSeeds = ai.calls.map((c) => c.fields.seed).sort();
  const returnedSeeds = data.images.map((i) => i.seed).sort();
  assert.deepEqual(sentSeeds, returnedSeeds);
});

test('POST /generate/batch model=schnell keeps the explicit seed on the first image', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    jsonRequest('/generate/batch', { prompt: 'a cat', model: 'schnell', size: 'square', count: 2, seed: 777 }),
    fakeEnv({ AI: ai })
  );
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.images[0].seed, 777);
  assert.ok(data.images[1].seed >= 1);
});

test('POST /generate model=dev still uses NVIDIA even when Workers AI is bound', async () => {
  const originalFetch = globalThis.fetch;
  let nvidiaCalled = false;
  globalThis.fetch = async function () {
    nvidiaCalled = true;
    return new Response(JSON.stringify({ artifacts: [{ base64: 'iVBORw0KGgo=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const ai = fakeAi({ image: 'should-not-be-used' });

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'dev', size: 'square', seed: 1 }),
      fakeEnv({ AI: ai, NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, 'nvidia');
    assert.equal(nvidiaCalled, true);
    assert.equal(ai.calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate maps an upstream fetch timeout to a clean 504 timeout error', async () => {
  const originalFetch = globalThis.fetch;
  let sawSignal = false;
  globalThis.fetch = async (_url, init) => {
    sawSignal = Boolean(init && init.signal);
    throw new DOMException('The operation timed out.', 'TimeoutError');
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 504);
    assert.equal(data.code, 'timeout');
    assert.match(data.error, /逾時/);
    assert.equal(sawSignal, true, 'fetch must be called with an AbortSignal');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate flattens a FastAPI-style detail array from NVIDIA 422', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        detail: [
          { type: 'less_than_equal', loc: ['body', 'cfg_scale'], msg: 'Input should be less than or equal to 9', input: 10 },
          { type: 'greater_than_equal', loc: ['body', 'steps'], msg: 'Input should be greater than or equal to 5', input: 1 },
        ],
      }),
      { status: 422, headers: { 'Content-Type': 'application/json' } }
    );

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'dev', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 422);
    assert.equal(data.code, 'nvidia_error');
    assert.ok(!data.error.includes('[object Object]'), 'detail objects must be flattened');
    assert.match(data.error, /cfg_scale Input should be less than or equal to 9/);
    assert.match(data.error, /steps Input should be greater than or equal to 5/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate surfaces a clean nvidia_error when a 4xx body is not JSON', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('Payment Required - upgrade your plan', {
      status: 402,
      headers: { 'Content-Type': 'text/plain' },
    });

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 402);
    assert.equal(data.code, 'nvidia_error');
    assert.match(data.error, /Payment Required/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /generate maps a CONTENT_FILTERED placeholder to a 422 error', async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ artifacts: [{ finishReason: 'CONTENT_FILTERED' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'something blocked', model: 'schnell', size: 'square' }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key' })
    );
    const data = await response.json();
    assert.equal(response.status, 422);
    assert.equal(data.code, 'content_filtered');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- AI 改圖 /edit 路由 ----
function tinyPngBlob() {
  return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])], { type: 'image/png' });
}

function editRequest(prompt, imageCount) {
  const fd = new FormData();
  if (prompt !== undefined) fd.append('prompt', prompt);
  for (let i = 0; i < imageCount; i++) fd.append('images', tinyPngBlob(), `a${i}.png`);
  return new Request('https://example.test/edit', { method: 'POST', body: fd });
}

function aiEnv(runImpl) {
  return fakeEnv({ AI: { run: runImpl } });
}

// AI 綁定 stub：重建 AI.run 收到的 multipart body，記錄 model 與表單欄位，
// 讓測試能斷言真正送給 Workers AI 的 input_image_0..N 與 prompt。
function capturingEditAiEnv(captured, resultImageB64) {
  return aiEnv(async (model, args) => {
    captured.model = model;
    const req = new Request('https://x/', {
      method: 'POST',
      body: args.multipart.body,
      headers: { 'content-type': args.multipart.contentType },
      duplex: 'half',
    });
    const form = await req.formData();
    captured.fields = [...form.keys()].sort();
    captured.prompt = form.get('prompt');
    return { image: resultImageB64 };
  });
}

// 造一個 header 帶指定寬高的最小 PNG（供伺服器端 <512 尺寸嗅探測試）。
function pngBlobWithDims(width, height) {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0); // PNG signature
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8); // IHDR len + 'IHDR'
  bytes[16] = (width >>> 24) & 0xff; bytes[17] = (width >>> 16) & 0xff; bytes[18] = (width >>> 8) & 0xff; bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff; bytes[21] = (height >>> 16) & 0xff; bytes[22] = (height >>> 8) & 0xff; bytes[23] = height & 0xff;
  return new Blob([bytes], { type: 'image/png' });
}

function editRequestWithBlobs(prompt, blobs) {
  const fd = new FormData();
  fd.append('prompt', prompt);
  blobs.forEach((b, i) => fd.append('images', b, `a${i}.png`));
  return new Request('https://example.test/edit', { method: 'POST', body: fd });
}

test('POST /edit without a Workers AI binding returns a clean 503', async () => {
  const response = await worker.fetch(editRequest('make it green', 1), fakeEnv());
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'missing_api_key');
});

test('POST /edit forwards prompt + input_image_0.. field names to Workers AI', async () => {
  const captured = {};
  const base64 = Buffer.from('\x89PNG\r\n\x1a\n' + '0'.repeat(60), 'binary').toString('base64');
  const response = await worker.fetch(
    editRequest('put the cat into image 1', 2),
    capturingEditAiEnv(captured, base64)
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(captured.model, '@cf/black-forest-labs/flux-2-klein-4b');
  // 核心契約：欄位名必須是 input_image_0/input_image_1（不是 images 或其他前綴），且帶 prompt。
  assert.deepEqual(captured.fields, ['input_image_0', 'input_image_1', 'prompt']);
  assert.equal(captured.prompt, 'put the cat into image 1');
  assert.equal(body.provider, 'workers-ai');
  assert.equal(body.image_count, 2);
  assert.ok(body.image.startsWith('data:image/'));
});

test('POST /edit maps a Workers AI timeout to a clean 504', async () => {
  let calls = 0;
  const response = await worker.fetch(
    editRequest('edit', 1),
    aiEnv(async () => { calls++; throw Object.assign(new Error('hang'), { name: 'TimeoutError' }); })
  );
  assert.equal(response.status, 504);
  assert.equal((await response.json()).code, 'timeout');
  assert.equal(calls, 1);
});

test('POST /edit maps a Workers AI content-filter error to 422 without retrying', async () => {
  let calls = 0;
  const response = await worker.fetch(
    editRequest('edit', 1),
    aiEnv(async () => { calls++; throw new Error('NSFW content detected'); })
  );
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, 'content_filtered');
  assert.equal(calls, 1); // deterministic safety rejection -> no retry
});

test('POST /edit never retries an uncancellable Workers AI error', async () => {
  let calls = 0;
  const response = await worker.fetch(
    editRequest('edit', 1),
    aiEnv(async () => { calls++; throw new Error('transient'); })
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'workers_ai_error');
  assert.equal(calls, 1);
});

test('POST /edit rejects an oversized (>12MB) image with 400 and never calls AI', async () => {
  let called = false;
  const big = new Blob([new Uint8Array(12 * 1024 * 1024 + 1)], { type: 'image/png' });
  const response = await worker.fetch(
    editRequestWithBlobs('edit', [big]),
    aiEnv(async () => { called = true; return { image: 'x' }; })
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'bad_request');
  assert.equal(called, false);
});

test('POST /edit rejects an empty (size 0) image with 400', async () => {
  const empty = new Blob([], { type: 'image/png' });
  const response = await worker.fetch(
    editRequestWithBlobs('edit', [empty]),
    aiEnv(async () => ({ image: 'x' }))
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'bad_request');
});

test('POST /edit rejects an image whose header dimensions are >= 512 (server-side <512 contract)', async () => {
  let called = false;
  const response = await worker.fetch(
    editRequestWithBlobs('edit', [pngBlobWithDims(600, 400)]),
    aiEnv(async () => { called = true; return { image: 'x' }; })
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'bad_request');
  assert.equal(called, false);
});

test('POST /edit rejects a non-image provider response instead of wrapping it as success', async () => {
  const response = await worker.fetch(
    editRequest('edit', 1),
    aiEnv(async () => ({ image: 'error' })) // short non-base64 token, not a real image
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'bad_provider_response');
});

test('POST /edit rejects a base64 non-image provider payload with 502', async () => {
  // Long valid-base64 junk passes the length heuristic but fails the strict
  // mime sniff; it must not be wrapped into data:image/png and called success.
  const response = await worker.fetch(
    editRequest('edit', 1),
    aiEnv(async () => ({ image: 'QUFB'.repeat(30) }))
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'bad_provider_response');
});

test('POST /edit rejects a blank prompt with 400', async () => {
  const response = await worker.fetch(editRequest('   ', 1), aiEnv(() => ({ image: 'x' })));
  assert.equal(response.status, 400);
});

test('POST /edit rejects more than 4 images with 400', async () => {
  const response = await worker.fetch(editRequest('edit', 5), aiEnv(() => ({ image: 'x' })));
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'bad_request');
});

test('POST /edit rejects zero images with 400', async () => {
  const response = await worker.fetch(editRequest('edit', 0), aiEnv(() => ({ image: 'x' })));
  assert.equal(response.status, 400);
});

test('POST /edit rejects a declared Content-Length above the 50 MiB cap with 413 before reading', async () => {
  let called = false;
  const request = new Request('https://example.test/edit', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----x',
      'content-length': String(MAX_EDIT_BODY_BYTES + 1),
    },
    body: 'not the real body',
  });
  const response = await worker.fetch(
    request,
    aiEnv(async () => { called = true; return { image: 'x' }; })
  );
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'payload_too_large');
  assert.equal(called, false);
});

test('POST /edit stops streaming an unbounded body once it passes the cap', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024);
  const body = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const request = new Request('https://example.test/edit', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=----x' },
    body,
    duplex: 'half',
  });
  assert.equal(request.headers.get('content-length'), null);

  const response = await worker.fetch(request, aiEnv(() => ({ image: 'x' })));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'payload_too_large');
  // Reading cancels near the cap instead of draining all 100 MiB.
  assert.ok(pulled < 80, `read ${pulled} chunks`);
});

test('JSON routes reject non-object bodies with 400 bad_request', async () => {
  const bodies = [null, [], 42, 'hello', true];
  const paths = ['/prompt/transform', '/prompt/complete', '/prompt/enhance', '/generate', '/generate/batch'];
  for (const path of paths) {
    for (const body of bodies) {
      const response = await worker.fetch(jsonRequest(path, body), fakeEnv());
      const data = await response.json();
      assert.equal(response.status, 400, `${path} body=${JSON.stringify(body)}`);
      assert.equal(data.code, 'bad_request', `${path} body=${JSON.stringify(body)}`);
    }
  }
});


test('GET /api/health reports whether Vision QA is enabled', async () => {
  const off = await (await worker.fetch(new Request('http://worker.test/api/health'), fakeEnv({}))).json();
  assert.equal(off.visionQa, false);
  const on = await (
    await worker.fetch(new Request('http://worker.test/api/health'), fakeEnv({ VISION_QA_ENABLED: 'true' }))
  ).json();
  assert.equal(on.visionQa, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// Fail-closed rate limiting tests (Issue #11 – P1 remediation)
// Covers: missing limiter binding, limiter exception, production mode flag,
// combined dependency failures across /generate, /generate/batch, /edit routes.
// ─────────────────────────────────────────────────────────────────────────────

function productionEnv(extra = {}) {
  return fakeEnv({
    ENVIRONMENT: 'production',
    NVIDIA_API_KEY: 'sk-fake-key-for-test',
    ...extra,
  });
}

async function assertProductionAbuseGateRejectsBeforeProvider(request, expectedCode, extra = {}) {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const originalFetch = globalThis.fetch;
  let providerFetchCalls = 0;
  globalThis.fetch = async () => {
    providerFetchCalls += 1;
    throw new Error('provider call should be blocked by the abuse gate');
  };

  try {
    const env = productionEnv({ AI: ai, GEMINI_API_KEY: 'test-gemini-key', ...extra });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, expectedCode);
    assert.equal(ai.calls.length, 0, 'must not call Workers AI when an abuse control fails');
    assert.equal(providerFetchCalls, 0, 'must not call a fetch-based provider when an abuse control fails');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function makeGenerateRequest() {
  return jsonRequest('/generate', {
    prompt: 'a red cat on a table',
    model: 'schnell',
    style: 'realistic',
    size: 'square',
  });
}

function makeBatchRequest() {
  return jsonRequest('/generate/batch', {
    prompt: 'a red cat on a table',
    model: 'schnell',
    style: 'realistic',
    size: 'square',
    count: 2,
  });
}

function makeEditRequest() {
  const form = new FormData();
  form.set('prompt', 'change background to beach');
  form.set('turnstileToken', '');
  const blank = new Blob([new Uint8Array(10)], { type: 'image/png' });
  form.set('image', blank, 'test.png');
  return new Request('http://worker.test/edit', { method: 'POST', body: form });
}

const serverFundedRoutes = [
  { name: 'POST /generate', makeRequest: makeGenerateRequest },
  { name: 'POST /generate/batch', makeRequest: makeBatchRequest },
  { name: 'POST /edit', makeRequest: makeEditRequest },
  {
    name: 'POST /prompt/transform (Gemini)',
    makeRequest: () => jsonRequest('/prompt/transform', { source: '一隻可愛柴犬在月球上', style: 'auto' }),
  },
  {
    name: 'POST /prompt/complete (Gemini)',
    makeRequest: () => jsonRequest('/prompt/complete', { source: '女生雨中', style: 'cinematic' }),
  },
  {
    name: 'POST /prompt/enhance (Gemini)',
    makeRequest: () => jsonRequest('/prompt/enhance', { prompt: 'a cat', effect: '更夢幻' }),
  },
];

// ── Missing limiter binding ───────────────────────────────────────────────────

test('all server-funded routes fail closed before provider calls when the limiter is missing', async (t) => {
  for (const route of serverFundedRoutes) {
    await t.test(route.name, async () => {
      await assertProductionAbuseGateRejectsBeforeProvider(
        route.makeRequest(),
        'rate_limiter_unavailable',
      );
    });
  }
});

// ── Limiter binding throws ────────────────────────────────────────────────────

function throwingLimiter() {
  return {
    limit() {
      throw new Error('Workers RateLimit binding internal error');
    },
  };
}

function rejectingLimiter() {
  return {
    async limit() {
      throw new Error('Workers RateLimit binding rejected');
    },
  };
}

test('all server-funded routes fail closed before provider calls when the limiter throws or rejects', async (t) => {
  const failureModes = [
    { name: 'synchronous throw', createLimiter: throwingLimiter },
    { name: 'asynchronous rejection', createLimiter: rejectingLimiter },
  ];

  for (const route of serverFundedRoutes) {
    for (const failureMode of failureModes) {
      await t.test(route.name + ': ' + failureMode.name, async () => {
        await assertProductionAbuseGateRejectsBeforeProvider(
          route.makeRequest(),
          'rate_limiter_error',
          { GENERATE_RATE_LIMITER: failureMode.createLimiter() },
        );
      });
    }
  }
});

test('POST /generate fail-closed when environment mode is missing or unknown', async () => {
  for (const environment of [undefined, 'staging']) {
    await assertProductionAbuseGateRejectsBeforeProvider(
      makeGenerateRequest(),
      'rate_limiter_unavailable',
      { ENVIRONMENT: environment },
    );
  }
});

test('POST /generate keeps pass-through with server-funded provider only in explicit development mode', async () => {
  const ai = fakeAi({ image: 'iVBORw0KGgo=' });
  const response = await worker.fetch(
    makeGenerateRequest(),
    fakeEnv({ ENVIRONMENT: 'development', AI: ai }),
  );
  assert.equal(response.status, 200);
  assert.equal(ai.calls.length, 1);
});

// ── Dev mode keeps pass-through (no regression) ───────────────────────────────

test('POST /generate keeps pass-through when GENERATE_RATE_LIMITER is absent in dev mode', async () => {
  // Explicit development mode keeps local requests usable without the binding.
  // Without provider keys, there's also no
  // live billing risk, so the worker proceeds past rate limit to serve the request.
  const env = fakeEnv({ ENVIRONMENT: 'development' });
  const response = await worker.fetch(makeGenerateRequest(), env);
  // Should NOT be 503 – pass-through means the request proceeds normally.
  // Without API keys it will fail at the provider step (not rate limit), which is a different code.
  assert.notEqual(response.status, 503);
  const body = await response.json().catch(() => ({}));
  assert.notEqual(body.code, 'rate_limiter_unavailable');
  assert.notEqual(body.code, 'rate_limiter_error');
});

test('POST /generate keeps pass-through when GENERATE_RATE_LIMITER throws in dev mode', async () => {
  const env = fakeEnv({ ENVIRONMENT: 'development', GENERATE_RATE_LIMITER: throwingLimiter() });
  const response = await worker.fetch(makeGenerateRequest(), env);
  assert.notEqual(response.status, 503);
  const body = await response.json().catch(() => ({}));
  assert.notEqual(body.code, 'rate_limiter_error');
});

// ── Production fails closed even when provider credentials are absent ─────────

test('all production routes fail closed when the limiter is missing or fails, even without provider credentials', async (t) => {
  const failures = [
    { name: 'missing binding', setBinding: (env) => { delete env.GENERATE_RATE_LIMITER; }, code: 'rate_limiter_unavailable' },
    { name: 'throwing binding', setBinding: (env) => { env.GENERATE_RATE_LIMITER = throwingLimiter(); }, code: 'rate_limiter_error' },
  ];
  const originalFetch = globalThis.fetch;
  let providerFetchCalls = 0;
  globalThis.fetch = async () => {
    providerFetchCalls += 1;
    throw new Error('provider call should be blocked by the production abuse gate');
  };

  try {
    for (const route of serverFundedRoutes) {
      for (const failure of failures) {
        await t.test(route.name + ': ' + failure.name + ' without provider credentials', async () => {
          const env = fakeEnv({ ENVIRONMENT: 'production' });
          delete env.NVIDIA_API_KEY;
          delete env.GEMINI_API_KEY;
          delete env.AI;
          failure.setBinding(env);

          const response = await worker.fetch(route.makeRequest(), env);
          assert.equal(response.status, 503);
          assert.equal((await response.json()).code, failure.code);
          assert.equal(providerFetchCalls, 0, 'must not call a fetch-based provider when the limiter is unavailable');
        });
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Malformed limiter outcome ────────────────────────────────────────────────
// A binding that resolves without throwing but returns an unexpected shape
// (not {success:true} / {success:false}) must still fail closed in production:
// the rate-limit decision cannot be trusted, so server-funded work is blocked.

test('POST /generate fail-closed (503) when the limiter returns a malformed outcome in production', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'rate_limiter_error',
    { GENERATE_RATE_LIMITER: { limit: async () => ({}) } },
  );
});

test('POST /generate fail-closed (503) when the limiter resolves to null in production', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'rate_limiter_error',
    { GENERATE_RATE_LIMITER: { limit: async () => null } },
  );
});

test('POST /generate keeps pass-through on a malformed limiter outcome in dev mode', async () => {
  const env = fakeEnv({ ENVIRONMENT: 'development', GENERATE_RATE_LIMITER: { limit: async () => ({}) } });
  const response = await worker.fetch(makeGenerateRequest(), env);
  assert.notEqual(response.status, 503);
  const body = await response.json().catch(() => ({}));
  assert.notEqual(body.code, 'rate_limiter_error');
});

// ── Turnstile required but misconfigured ────────────────────────────────────

test('POST /generate fail-closed (503) when Turnstile is required but the site key is missing', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'turnstile_unconfigured',
    {
      GENERATE_RATE_LIMITER: { limit: async () => ({ success: true }) },
      TURNSTILE_REQUIRED: 'true',
      TURNSTILE_SECRET_KEY: 'test-secret',
      // TURNSTILE_SITE_KEY intentionally absent.
    },
  );
});

test('POST /generate fail-closed (503) when Turnstile is required but the secret is missing', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'turnstile_unconfigured',
    {
      GENERATE_RATE_LIMITER: { limit: async () => ({ success: true }) },
      TURNSTILE_REQUIRED: 'true',
      TURNSTILE_SITE_KEY: '0x_site',
      // TURNSTILE_SECRET_KEY intentionally absent.
    },
  );
});

// ── Combined dependency failures ────────────────────────────────────────────
// When several protection dependencies fail together, the request must still be
// rejected before any provider call, and the first failing layer is reported.

test('POST /generate rejects before provider call when limiter throws AND Turnstile is unconfigured', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'rate_limiter_error',
    {
      GENERATE_RATE_LIMITER: throwingLimiter(),
      TURNSTILE_REQUIRED: 'true',
      // Turnstile secret + site key both missing.
    },
  );
});

test('POST /generate rejects before provider call when limiter is absent AND Turnstile is unconfigured', async () => {
  await assertProductionAbuseGateRejectsBeforeProvider(
    makeGenerateRequest(),
    'rate_limiter_unavailable',
    {
      TURNSTILE_REQUIRED: 'true',
      // No GENERATE_RATE_LIMITER and no Turnstile secret/site key.
    },
  );
});

// ── Usage telemetry records the real failure code ───────────────────────────

test('POST /gallery is fail-closed when the limiter is absent in production', async () => {
  // The gate must run before the R2 write, otherwise an unprotected deployment
  // can still be used to fill the gallery bucket.
  const bucket = fakeBucket();
  const env = productionEnv({ IMAGE_BUCKET: bucket, GALLERY_TOKEN_SECRET: TEST_GALLERY_SECRET });
  const response = await worker.fetch(
    signedGalleryRequest({ image: TINY_PNG_DATA_URL, meta: { prompt: 'a cat' } }),
    env,
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'rate_limiter_unavailable');
  assert.equal(bucket.store.size, 0, 'must not write to R2 when the abuse gate rejects');
});

test('fail-closed prompt-route events record their real status and error code', async () => {
  // /prompt/* use recordPromptEvent rather than recordUsageEvent; both must log
  // the fail-closed 503 instead of a hardcoded 429 rate_limited.
  resetUsageMetrics();
  const env = productionEnv({ GEMINI_API_KEY: 'test-gemini-key', GALLERY_ADMIN_TOKEN: 'admin-secret' });
  for (const route of ['/prompt/transform', '/prompt/complete', '/prompt/enhance']) {
    const body = route === '/prompt/enhance'
      ? { prompt: 'a cat', effect: '更夢幻' }
      : route === '/prompt/complete'
        ? { prompt: '一張貓的圖' }
        : { prompt: 'a cat' };
    const response = await worker.fetch(jsonRequest(route, body), env);
    assert.equal(response.status, 503, `${route} must fail closed`);
  }

  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
  assert.equal(usage.byErrorCode.rate_limiter_unavailable, 3);
  assert.equal(usage.byErrorCode.rate_limited || 0, 0);
  for (const route of ['prompt_transform', 'prompt_complete', 'prompt_enhance']) {
    assert.equal(usage.byRoute[route].failures, 1, `${route} must record its fail-closed rejection`);
  }
});

test('fail-closed rate-limit events record their real error code in usage metrics', async () => {
  resetUsageMetrics();
  const env = productionEnv({ GALLERY_ADMIN_TOKEN: 'admin-secret' });
  const response = await worker.fetch(makeGenerateRequest(), env);
  assert.equal(response.status, 503);

  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
  assert.equal(usage.byErrorCode.rate_limiter_unavailable, 1);
  assert.equal(usage.byErrorCode.rate_limited || 0, 0);
  assert.equal(usage.byRoute.generate.failures, 1);
});

test('fail-closed batch and edit events record their real status and error code', async () => {
  // /generate/batch and /edit run the same gate as /generate, so their usage
  // events must carry the fail-closed 503 rather than a hardcoded 429.
  resetUsageMetrics();
  const env = productionEnv({ GALLERY_ADMIN_TOKEN: 'admin-secret', AI: fakeAi({ image: 'iVBORw0KGgo=' }) });
  for (const request of [makeBatchRequest(), editRequest('make it green', 1)]) {
    assert.equal((await worker.fetch(request, env)).status, 503);
  }

  const usage = await (await worker.fetch(adminGet('/api/usage'), env)).json();
  assert.equal(usage.byErrorCode.rate_limiter_unavailable, 2);
  assert.equal(usage.byErrorCode.rate_limited || 0, 0);
  assert.equal(usage.byRoute.generate_batch.failures, 1);
  assert.equal(usage.byRoute.edit.failures, 1);
});

test('keyed chain still wraps a Workers AI HttpError and falls back to Pollinations', async () => {
  const originalFetch = globalThis.fetch;
  const ai = fakeAi(new HttpError('rate limited', 429, 'rate_limited'));
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  globalThis.fetch = async function (url) {
    const target = typeof url === 'string' ? url : url.url;
    if (target.includes('image.pollinations.ai')) {
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const response = await worker.fetch(
      jsonRequest('/generate', { prompt: 'a cat', model: 'schnell', size: 'square', seed: 7 }),
      fakeEnv({ NVIDIA_API_KEY: 'test-key', AI: ai, POLLINATIONS_FALLBACK_ENABLED: 'true' })
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, 'pollinations');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edit still wraps a Workers AI HttpError as workers_ai_error', async () => {
  const response = await worker.fetch(
    editRequest('make it blue', 1),
    aiEnv(async () => {
      throw new HttpError('provider rejected request', 400, 'bad_request');
    })
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'workers_ai_error');
});
