import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import middleware, { config } from '../middleware.js';
import statsHandler from '../api/stats.js';

function compileMatcher(pattern) {
  return new RegExp(`^${pattern}$`);
}

function makeRequest(pathname, { ua = '', method = 'GET', urlOverride = null } = {}) {
  const headers = new Headers();
  if (ua) headers.set('user-agent', ua);
  return {
    method,
    url: urlOverride ?? `https://www.krillion.click${pathname}`,
    headers
  };
}

function makeResMock() {
  const headers = {};
  let statusCode = 200;
  let body;
  return {
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    end() {
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers
  };
}

describe('middleware.js config.matcher', () => {
  const regex = compileMatcher(config.matcher[0]);

  it('matches HTML and clean page routes', () => {
    const matchedPaths = ['/', '/index.html', '/play', '/guide/tips', '/api-guide'];
    for (const p of matchedPaths) {
      assert.equal(regex.test(p), true, `Expected matcher to match "${p}"`);
    }
  });

  it('excludes robots.txt, sitemap*, indexnow*, favicon.ico, static assets, /api/*, and /__stats*', () => {
    const excludedPaths = [
      '/robots.txt',
      '/sitemap.xml',
      '/sitemap-0.xml',
      '/sub/sitemap.xml',
      '/Sitemap.xml',
      '/indexnow.txt',
      '/abc123-indexnow-key.txt',
      '/IndexNow',
      '/favicon.ico',
      '/today.txt',
      '/llms.txt',
      '/api',
      '/api/stats',
      '/api/__stats',
      '/__stats',
      '/__stats/',
      '/__stats.html',
      '/__stats/index.html',
      '/assets/index-abc.js',
      '/_next/static/chunk.js',
      '/style.css',
      '/app.js',
      '/logo.jpg',
      '/icon.svg',
      '/font.woff2',
      '/data.json',
      '/app.js.map',
      '/site.webmanifest'
    ];
    for (const p of excludedPaths) {
      assert.equal(regex.test(p), false, `Expected matcher to exclude "${p}"`);
    }
  });
});

describe('middleware.js runtime behavior', () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN
  };

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalEnv.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalEnv.url;
    if (originalEnv.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalEnv.token;
  });

  it('passes through synchronously with zero Redis calls for normal browser visitors', () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    };

    const waitUntilCalls = [];
    const req = makeRequest('/', {
      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36'
    });
    const event = { waitUntil: (p) => waitUntilCalls.push(p) };

    const result = middleware(req, event);

    assert.equal(result, undefined, 'middleware must return undefined synchronously (not a Promise)');
    assert.equal(fetchCalls, 0, 'normal visitor must trigger zero Redis requests');
    assert.equal(waitUntilCalls.length, 0, 'normal visitor must schedule zero waitUntil work');
  });

  it('skips unknown bots, non-GET methods, uppercase static paths, and missing Redis config', () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    };

    const waitUntilCalls = [];
    const event = { waitUntil: (p) => waitUntilCalls.push(p) };

    assert.equal(middleware(makeRequest('/', { ua: 'curl/8.4.0' }), event), undefined);
    assert.equal(middleware(makeRequest('/', { ua: 'Googlebot/2.1', method: 'POST' }), event), undefined);
    assert.equal(middleware(makeRequest('/SITEMAP.XML', { ua: 'Googlebot/2.1' }), event), undefined);
    assert.equal(middleware(makeRequest('/LOGO.JPG', { ua: 'Googlebot/2.1' }), event), undefined);
    assert.equal(middleware(makeRequest('/__stats', { ua: 'Googlebot/2.1' }), event), undefined);
    assert.equal(middleware(makeRequest('/', { ua: 'Googlebot/2.1', urlOverride: 'not-a-url' }), event), undefined);

    delete process.env.UPSTASH_REDIS_REST_URL;
    assert.equal(middleware(makeRequest('/', { ua: 'Googlebot/2.1' }), event), undefined);

    assert.equal(fetchCalls, 0);
    assert.equal(waitUntilCalls.length, 0);
  });

  it('uses event.waitUntil (not request.waitUntil) with O(1) Redis pipeline for known bots', async () => {
    const fetchCalls = [];
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return new Response(JSON.stringify([{ result: 1 }, { result: 1 }, { result: 1 }, { result: 'OK' }]), {
        status: 200
      });
    };

    let requestWaitUntilCalled = false;
    const req = makeRequest('/', {
      ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
    });
    req.waitUntil = () => {
      requestWaitUntilCalled = true;
    };

    const eventWaitUntilPromises = [];
    const event = {
      waitUntil(promise) {
        eventWaitUntilPromises.push(promise);
      }
    };

    const result = middleware(req, event);

    assert.equal(result, undefined, 'middleware must pass through synchronously without awaiting');
    assert.equal(requestWaitUntilCalled, false, 'must NOT call request.waitUntil');
    assert.equal(eventWaitUntilPromises.length, 1, 'must attach background task to event.waitUntil');

    await Promise.all(eventWaitUntilPromises);

    assert.equal(fetchCalls.length, 1, 'must issue only a single Redis HTTP call');
    assert.equal(fetchCalls[0].url, 'https://redis.example.test/pipeline');
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer test-token');

    const commands = JSON.parse(fetchCalls[0].init.body);
    assert.equal(commands.length, 4);
    assert.equal(commands[0][0], 'HSETNX');
    assert.equal(commands[0][1], 'krillion_bot_meta');
    assert.equal(commands[0][2], 'googlebot:firstSeen');
    assert.equal(commands[1][0], 'HSETNX');
    assert.equal(commands[1][1], 'krillion_bot_meta');
    assert.equal(commands[1][2], 'googlebot:firstPageSeen');
    assert.equal(commands[2][0], 'HINCRBY');
    assert.equal(commands[2][1], 'krillion_bot_daily');
    assert.match(commands[2][2], /^googlebot:\d{2}-\d{2}$/);
    assert.equal(commands[2][3], 1);
    assert.equal(commands[3][0], 'SET');
    assert.equal(commands[3][1], 'krillion_bot_last_updated');
  });

  it('swallows Redis network errors inside waitUntil without throwing', async () => {
    globalThis.fetch = async () => {
      throw new Error('simulated upstash timeout');
    };

    const promises = [];
    const req = makeRequest('/index.html', { ua: 'GPTBot/1.0' });
    const result = middleware(req, { waitUntil: (p) => promises.push(p) });

    assert.equal(result, undefined);
    assert.equal(promises.length, 1);
    await assert.doesNotReject(() => promises[0]);
  });
});

describe('api/stats.js /__stats compatibility with lightweight middleware bot counters', () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN
  };

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalEnv.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalEnv.url;
    if (originalEnv.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalEnv.token;
  });

  it('GET /api/stats merges legacy krillion_crawler_analytics with lightweight bot hashes and omits visitorIps', async () => {
    const legacyBlob = {
      isConfigured: true,
      bots: {
        googlebot: {
          name: 'Googlebot',
          firstSeen: '12-01 08:00',
          actionNote: '（只读 robots.txt）',
          firstPageSeen: null,
          dailyPages: { '12-12': 2 }
        }
      },
      visitors: {
        Google: {
          firstVisitor: { time: '12-02 10:00', country: '美国', path: '首页' },
          dailyCounts: { '12-12': 4 }
        }
      },
      visitorIps: { 'Google:12-12': ['1.2.3.4'] },
      lastUpdated: '2026-12-12 09:00'
    };

    globalThis.fetch = async (url, init) => {
      assert.equal(url, 'https://redis.example.test/pipeline');
      const commands = JSON.parse(init.body);
      assert.deepEqual(commands, [
        ['GET', 'krillion_crawler_analytics'],
        ['HGETALL', 'krillion_bot_meta'],
        ['HGETALL', 'krillion_bot_daily'],
        ['GET', 'krillion_bot_last_updated']
      ]);
      return new Response(
        JSON.stringify([
          { result: JSON.stringify(legacyBlob) },
          // Flat array format from Redis RESP2
          {
            result: [
              'googlebot:firstSeen', '12-12 10:00',
              'googlebot:firstPageSeen', '12-12 10:00',
              'gptbot:firstSeen', '12-12 11:30',
              'gptbot:firstPageSeen', '12-12 11:30'
            ]
          },
          // Object format variant
          {
            result: {
              'googlebot:12-12': '3',
              'gptbot:12-12': '5'
            }
          },
          { result: '2026-12-12 11:30' }
        ]),
        { status: 200 }
      );
    };

    const req = { method: 'GET', headers: { 'user-agent': 'Mozilla/5.0 Chrome/128.0' } };
    const res = makeResMock();
    await statsHandler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.isConfigured, true);
    assert.equal(res.body.lastUpdated, '2026-12-12 11:30');
    assert.equal('visitorIps' in res.body, false, 'public GET /api/stats must not expose visitorIps');

    // Legacy googlebot preserved + incremented by 3
    assert.equal(res.body.bots.googlebot.firstSeen, '12-01 08:00');
    assert.equal(res.body.bots.googlebot.firstPageSeen, '12-12 10:00');
    assert.equal(res.body.bots.googlebot.dailyPages['12-12'], 5);

    // Brand-new gptbot synthesized cleanly with '同时'
    assert.equal(res.body.bots.gptbot.name, 'GPTBot');
    assert.equal(res.body.bots.gptbot.firstSeen, '12-12 11:30');
    assert.equal(res.body.bots.gptbot.firstPageSeen, '同时');
    assert.equal(res.body.bots.gptbot.dailyPages['12-12'], 5);

    // Visitors preserved
    assert.equal(res.body.visitors.Google.dailyCounts['12-12'], 4);
  });

  it('POST /api/stats track_visit prunes stale past-day visitorIps buckets', async () => {
    let savedPayload = null;
    const legacyBlob = {
      isConfigured: true,
      bots: {},
      visitors: {},
      visitorIps: {
        'Google:01-01': ['10.0.0.1', '10.0.0.2'],
        '直接访问:01-02': ['10.0.0.3']
      },
      lastUpdated: '2026-01-02 09:00'
    };

    globalThis.fetch = async (url, init) => {
      if (url.endsWith('/get/krillion_crawler_analytics')) {
        return new Response(JSON.stringify({ result: JSON.stringify(legacyBlob) }), { status: 200 });
      }
      if (url.endsWith('/set/krillion_crawler_analytics')) {
        savedPayload = JSON.parse(JSON.parse(init.body));
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const req = {
      method: 'POST',
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15',
        'x-forwarded-for': '203.0.113.9',
        'x-vercel-ip-country': 'US'
      },
      body: {
        action: 'track_visit',
        referrer: 'https://www.google.com/search?q=krillion',
        path: '/'
      }
    };
    const res = makeResMock();
    await statsHandler(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.ok(savedPayload, 'expected updated stats to be saved');
    const ipKeys = Object.keys(savedPayload.visitorIps);
    assert.equal(ipKeys.length, 1, 'stale past-day visitorIps keys must be pruned');
    assert.match(ipKeys[0], /^Google:\d{2}-\d{2}$/);
    assert.deepEqual(savedPayload.visitorIps[ipKeys[0]], ['203.0.113.9']);
  });

  it('POST /api/stats reset clears both legacy stats and lightweight bot keys', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify([{ result: 3 }]), { status: 200 });
    };

    const req = {
      method: 'POST',
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/128.0' },
      body: { action: 'reset' }
    };
    const res = makeResMock();
    await statsHandler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.stats.bots, {});
    assert.deepEqual(res.body.stats.visitors, {});
    assert.equal('visitorIps' in res.body.stats, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://redis.example.test/set/krillion_crawler_analytics');
    assert.equal(calls[1].url, 'https://redis.example.test/pipeline');
    assert.deepEqual(JSON.parse(calls[1].body), [
      ['DEL', 'krillion_bot_meta', 'krillion_bot_daily', 'krillion_bot_last_updated']
    ]);
  });
});
