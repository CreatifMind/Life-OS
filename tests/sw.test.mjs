import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const swSource = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');

function createSwHarness({
  origin = 'https://life.example.com',
  fetchImpl,
  initialCaches = {},
  matchThrows = false,
} = {}) {
  const listeners = new Map();
  const cacheBuckets = new Map();

  for (const [name, entries] of Object.entries(initialCaches)) {
    cacheBuckets.set(name, new Map(Object.entries(entries)));
  }

  const putCalls = [];
  const fetchCalls = [];

  const cachesMock = {
    async keys() {
      return [...cacheBuckets.keys()];
    },
    async delete(name) {
      return cacheBuckets.delete(name);
    },
    async open(name) {
      if (!cacheBuckets.has(name)) {
        cacheBuckets.set(name, new Map());
      }
      const bucket = cacheBuckets.get(name);
      return {
        async put(request, response) {
          const url = typeof request === 'string' ? request : request.url;
          putCalls.push({ cacheName: name, url, response });
          bucket.set(url, response);
        },
      };
    },
    async match(request) {
      if (matchThrows) {
        throw new Error('CacheStorage unavailable');
      }
      const url = typeof request === 'string' ? request : request.url;
      for (const bucket of cacheBuckets.values()) {
        if (bucket.has(url)) {
          return bucket.get(url);
        }
      }
      return undefined;
    },
  };

  const selfMock = {
    location: new URL(`${origin}/sw.js`),
    skipWaiting: () => {},
    clients: { claim: () => {} },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
  };

  const fetchMock = async (request) => {
    fetchCalls.push(request);
    if (fetchImpl) {
      return fetchImpl(request);
    }
    return new Response('ok', { status: 200 });
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: fetchMock,
    URL,
    Response,
    Request,
    Headers,
  });

  vm.runInContext(swSource, context, { filename: 'public/sw.js' });

  async function dispatchFetch(request) {
    const handler = listeners.get('fetch');
    assert.ok(handler, 'fetch listener should be registered');
    let responsePromise = null;
    const waitUntilPromises = [];
    const event = {
      request,
      respondWith(promise) {
        responsePromise = promise;
      },
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    };
    handler(event);
    if (!responsePromise) {
      return { intercepted: false, response: undefined };
    }
    const response = await responsePromise;
    await Promise.all(waitUntilPromises);
    return { intercepted: true, response };
  }

  async function dispatchActivate() {
    const handler = listeners.get('activate');
    assert.ok(handler, 'activate listener should be registered');
    const waitUntilPromises = [];
    handler({
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    });
    await Promise.all(waitUntilPromises);
  }

  return {
    dispatchFetch,
    dispatchActivate,
    cacheBuckets,
    putCalls,
    fetchCalls,
  };
}

test('fetch handler ignores cross-origin, non-http(s), non-GET, and /api requests', async () => {
  const harness = createSwHarness();

  const ignoredRequests = [
    { method: 'GET', url: 'https://cdn.other-domain.com/app.js' },
    { method: 'GET', url: 'http://life.example.com/page' }, // different scheme/origin
    { method: 'GET', url: 'https://life.example.com:8443/page' }, // different port/origin
    { method: 'GET', url: 'chrome-extension://abcdefg/injected.js' },
    { method: 'GET', url: 'data:text/plain;base64,SGVsbG8=' },
    { method: 'GET', url: 'blob:https://life.example.com/1234-5678' },
    { method: 'GET', url: 'not-a-valid-url' },
    { method: 'POST', url: 'https://life.example.com/dashboard' },
    { method: 'GET', url: 'https://life.example.com/api/calendar' },
    { method: 'GET', url: 'https://life.example.com/api' },
  ];

  for (const req of ignoredRequests) {
    const result = await harness.dispatchFetch(req);
    assert.equal(result.intercepted, false, `expected ${req.method} ${req.url} to be ignored`);
  }

  assert.equal(harness.fetchCalls.length, 0);
  assert.equal(harness.putCalls.length, 0);
});

test('fetch handler caches 200 same-origin GET responses and skips non-200 or cors responses', async () => {
  const harness = createSwHarness({
    fetchImpl: async (req) => {
      if (req.url.endsWith('/ok')) {
        return new Response('<html>ok</html>', { status: 200 });
      }
      if (req.url.endsWith('/missing')) {
        return new Response('not found', { status: 404 });
      }
      // Simulated cross-origin redirect yielding a CORS response
      return {
        status: 200,
        type: 'cors',
        clone() {
          throw new Error('CORS response should not be cloned/cached');
        },
      };
    },
  });

  const okRes = await harness.dispatchFetch({ method: 'GET', url: 'https://life.example.com/ok' });
  assert.equal(okRes.intercepted, true);
  assert.equal(okRes.response.status, 200);
  assert.equal(harness.putCalls.length, 1);
  assert.equal(harness.putCalls[0].url, 'https://life.example.com/ok');

  const notFoundRes = await harness.dispatchFetch({
    method: 'GET',
    url: 'https://life.example.com/missing',
  });
  assert.equal(notFoundRes.intercepted, true);
  assert.equal(notFoundRes.response.status, 404);
  assert.equal(harness.putCalls.length, 1);

  const corsRes = await harness.dispatchFetch({
    method: 'GET',
    url: 'https://life.example.com/redirected-cors',
  });
  assert.equal(corsRes.intercepted, true);
  assert.equal(corsRes.response.status, 200);
  assert.equal(harness.putCalls.length, 1);
});

test('fetch handler returns cached Response on offline hit', async () => {
  const cached = new Response('cached page', { status: 200 });
  const harness = createSwHarness({
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
    initialCaches: {
      'life-os-v5': {
        'https://life.example.com/': cached,
      },
    },
  });

  const result = await harness.dispatchFetch({ method: 'GET', url: 'https://life.example.com/' });
  assert.equal(result.intercepted, true);
  assert.equal(result.response, cached);
  assert.equal(await result.response.text(), 'cached page');
});

test('fetch handler returns 503 offline Response instead of undefined on cache miss', async () => {
  const harness = createSwHarness({
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });

  const result = await harness.dispatchFetch({
    method: 'GET',
    url: 'https://life.example.com/uncached-page',
  });
  assert.equal(result.intercepted, true);
  assert.ok(result.response instanceof Response, 'expected a Response instance on offline cache miss');
  assert.equal(result.response.status, 503);
  assert.equal(await result.response.text(), 'Offline');
});

test('fetch handler returns 503 offline Response if CacheStorage.match throws', async () => {
  const harness = createSwHarness({
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
    matchThrows: true,
  });

  const result = await harness.dispatchFetch({
    method: 'GET',
    url: 'https://life.example.com/uncached-page',
  });
  assert.equal(result.intercepted, true);
  assert.ok(result.response instanceof Response);
  assert.equal(result.response.status, 503);
});

test('activate cleans up previous cache versions including life-os-v4', async () => {
  const harness = createSwHarness({
    initialCaches: {
      'life-os-v4': { 'https://third-party.example/stale.js': new Response('stale') },
      'life-os-v5': { 'https://life.example.com/': new Response('fresh') },
    },
  });

  await harness.dispatchActivate();
  assert.equal(harness.cacheBuckets.has('life-os-v4'), false);
  assert.equal(harness.cacheBuckets.has('life-os-v5'), true);
});
