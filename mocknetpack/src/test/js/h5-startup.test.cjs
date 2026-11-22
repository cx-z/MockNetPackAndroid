const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {webcrypto} = require('node:crypto');

// Execute the shipped scripts with controllable bridge replies and browser requests.
function page(native) {
  const messages = [], sent = [], listeners = new Map(), timers = new Map();
  const transfers = new Map();
  let clock = Date.now();
  let timerID = 0;
  class XHR extends EventTarget {
    constructor() { super(); this.readyState = 0; this.responseType = ''; }
    open(method, url) { this.url = url; this.readyState = 1; }
    setRequestHeader() {}
    getAllResponseHeaders() { return 'content-type: application/json'; }
    send() { sent.push(this.url); if (!this.deferred) this.finish(); }
    finish() {
      this.status = 200; this.responseText = '{"ok":true}'; this.readyState = 4;
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    }
    abort() { this.dispatchEvent(new Event('abort')); }
  }
  const bridge = {postMessage(raw) {
    let message = JSON.parse(raw);
    if (Number.isInteger(message.part)) {
      if (message.part === 0) transfers.set(message.rpc, []);
      const parts = transfers.get(message.rpc);
      assert.equal(parts.length, message.part);
      parts.push(message.chunk);
      if (parts.length !== message.total) return;
      transfers.delete(message.rpc);
      message = {...message, payload: parts.join('')};
    }
    messages.push(message);
    if (message.kind === 'record' || message.kind === 'mockHit') {
      if (native) native.submit(message, value => reply(message, value));
      else queueMicrotask(() => reply(message, {accepted: true}));
    }
    if (message.kind === 'mock') queueMicrotask(() => reply(message,
      {receipt: 'receipt-1', ruleId: 'rule-1', status: 418, body: 'mocked', headers: {}, delayMs: 0}));
  }};
  function reply(message, value) {
    bridge.onmessage({data: JSON.stringify({document: message.document, rpc: message.rpc, value})});
  }
  const context = vm.createContext({
    Date: class extends Date { static now() { return clock; } },
    TextEncoder, TextDecoder, URL, URLSearchParams, Headers, Request, Response, Blob,
    FormData, ReadableStream, EventTarget, Event, DOMException, crypto: webcrypto,
    XMLHttpRequest: XHR,
    location: {protocol: 'https:'},
    document: {baseURI: 'https://shop.test/', readyState: 'loading', addEventListener() {}},
    performance: {now: () => clock - 1, timeOrigin: 1, getEntriesByType: () => []},
    fetch: (url) => { sent.push(url); return Promise.resolve(new Response('{"ok":true}')); },
    setTimeout: (fn, ms) => {
      const id = ++timerID; timers.set(id, {fn, ms, at: clock + ms});
      if (ms === 0) queueMicrotask(() => { if (timers.delete(id)) fn(); });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    addEventListener: (name, fn) => listeners.set(name, fn),
    __mockNetPackAndroidHTTP: bridge,
  });
  context.top = context;
  native?.pages.add(version => bridge.onmessage({data: JSON.stringify({document: messages[0].document, capacity: version})}));
  const source = ['bridge', 'capture', 'mock', 'diagnostics'].map(name =>
    fs.readFileSync(path.join(__dirname, '../../main/assets/mocknetpack', `http-${name}.js`), 'utf8')).join('\n');
  vm.runInContext(source, context);
  return {
    run: code => vm.runInContext(code, context), sent,
    records: () => messages.filter(m => m.kind === 'record').map(m => ({...m, sample: JSON.parse(m.payload)})),
    hellos: () => messages.filter(m => m.kind === 'hello'),
    replyHello: (index, value) => reply(messages.filter(m => m.kind === 'hello')[index],
      {limit: 1048576, token: 'session-1', startedAt: Date.now() - 1000, ...value}),
    mockHits: () => messages.filter(m => m.kind === 'mockHit'),
    hello: (value = {}) => reply(messages.findLast(m => m.kind === 'hello'),
      {limit: 1048576, token: 'session-1', startedAt: Date.now() - 1000, ...value}),
    refresh: () => bridge.onmessage({data: JSON.stringify({document: messages[0].document, refresh: true})}),
    disable: () => bridge.onmessage({data: JSON.stringify({document: messages[0].document, disable: true})}),
    hide: () => listeners.get('pagehide')(),
    restore: () => listeners.get('pageshow')({persisted: true}),
    advance: ms => {
      clock += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= clock && timers.delete(id)) timer.fn();
    },
    expire: ms => { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); } },
  };
}

async function settle() { for (let i = 0; i < 12; i++) await new Promise(setImmediate); }

// Model the real eight-slot budget with deferred worker completions, not send-and-ack success.
function admissionModel(occupied = 0) {
  const pages = new Set(), jobs = [], processed = [], consumed = new Set(), deferred = [];
  let revision = 0, maxOccupied = occupied, busy = 0;
  const notify = () => { revision++; for (const listener of pages) listener(revision); };
  return {
    pages, jobs, processed, deferred, deferBusy: false,
    get busy() { return busy; }, get maxOccupied() { return maxOccupied; },
    submit(message, reply) {
      if (occupied >= 8) {
        busy++;
        const value = {busy: true, capacity: revision};
        if (this.deferBusy) deferred.push(() => reply(value));
        else queueMicrotask(() => reply(value));
        return;
      }
      const identity = message.document + ':' + message.id;
      assert.ok(!consumed.has(identity), 'a sample identity must be consumed only once');
      consumed.add(identity); occupied++; maxOccupied = Math.max(maxOccupied, occupied);
      jobs.push(() => {
        processed.push({...message, sample: JSON.parse(message.payload)});
        occupied--; reply({accepted: true}); notify();
      });
    },
    releaseExternal() { assert.ok(occupied > jobs.length); occupied--; notify(); },
  };
}

async function processAll(native, count) {
  for (let i = 0; i < count + 20 && native.processed.length < count; i++) {
    await settle();
    const job = native.jobs.shift();
    assert.ok(job, 'retained samples must eventually reach a native worker');
    job();
  }
  await settle();
  assert.equal(native.processed.length, count);
  assert.ok(native.maxOccupied <= 8);
}

test('first seven XHRs run immediately and are reported once after the handshake', async () => {
  const p = page();
  p.run('for (let i = 0; i < 7; i++) { const x = new XMLHttpRequest(); x.open("POST", "/task/" + i); x.send("{}"); }');
  await settle();
  assert.equal(p.sent.length, 7);
  assert.equal(p.records().length, 0);
  p.hello(); await settle();
  assert.equal(p.records().length, 7);
  assert.equal(new Set(p.records().map(m => m.id)).size, 7);
  assert.ok(p.records().every(m => m.sample.responseBody.value === '{"ok":true}'));
  assert.ok(p.records().every(m => m.sample.requestBody.value === '{}'));
  p.refresh(); p.hello(); await settle();
  assert.equal(p.records().length, 7);
  assert.equal(p.sent.length, 7);
});

test('fetch finishing before hello and XHR finishing after hello retain their bodies', async () => {
  const p = page();
  await p.run('fetch("/early-fetch").then(r => r.text())');
  p.run('var late = new XMLHttpRequest(); late.deferred = true; late.open("GET", "/late-xhr"); late.send();');
  await settle(); p.hello(); await settle();
  p.run('late.finish()'); await settle();
  assert.equal(p.records().length, 2);
  assert.ok(p.records().every(m => m.token === 'session-1' && m.sample.responseBody.value === '{"ok":true}'));
});

test('pending platform compatibility preserves initial samples until token refresh', async () => {
  const p = page();
  p.hello({token: undefined, pending: true}); await settle();
  await p.run('fetch("/while-syncing")'); await settle();
  assert.equal(p.records().length, 0);
  p.refresh(); p.hello(); await settle();
  assert.equal(p.records().length, 1);
});

test('idle, disable, page departure and expiry discard initial samples', async () => {
  for (const stop of [p => p.hello({token: undefined}), p => p.disable(), p => p.hide(),
    p => p.expire(10000)]) {
    const p = page();
    await p.run('fetch("/must-discard")'); await settle();
    stop(p); await settle();
    p.refresh(); p.hello(); await settle();
    assert.equal(p.records().length, 0);
    assert.equal(p.sent.length, 1);
  }
});

test('samples preceding the confirmed session are discarded and initial storage is bounded', async () => {
  const p = page();
  p.run('for (let i = 0; i < 30; i++) { const x = new XMLHttpRequest(); x.open("GET", "/burst/" + i); x.send(); }');
  await settle(); p.hello(); await settle();
  assert.equal(p.sent.length, 30);
  assert.equal(p.records().length, 24);
  const q = page();
  await q.run('fetch("/before-session")'); await settle();
  q.hello({startedAt: Date.now() + 1000}); await settle();
  assert.equal(q.records().length, 0);
});

test('stop discards in-flight startup samples and does not restart initial buffering', async () => {
  const p = page();
  p.run('var old = new XMLHttpRequest(); old.deferred = true; old.open("GET", "/old"); old.send();');
  p.disable();
  p.run('old.finish(); fetch("/while-stopped")'); await settle();
  p.refresh(); p.hello({token: 'new-session'}); await settle();
  assert.equal(p.records().length, 0);
  await p.run('fetch("/new-session")'); await settle();
  assert.equal(p.records().length, 1);
  assert.equal(p.records()[0].token, 'new-session');
});

test('initial traffic stays real while subsequent traffic can still be mocked', async () => {
  const p = page();
  assert.equal(await p.run('fetch("https://shop.test/mocked").then(r => r.status)'), 200);
  await settle();
  p.hello({mockKeys: ['GET https://shop.test/mocked']}); await settle();
  assert.equal(await p.run('fetch("https://shop.test/mocked").then(r => r.status)'), 418);
  await settle();
  assert.equal(p.sent.length, 1);
  assert.equal(p.records().length, 1);
  assert.equal(p.mockHits().length, 1);
});

test('24 retained samples survive deferred processing; seven survive two competing native slots', async () => {
  for (const [count, occupied] of [[24, 0], [7, 2]]) {
    const native = admissionModel(occupied), p = page(native);
    p.run(`for (let i = 0; i < ${count}; i++) { const x = new XMLHttpRequest(); x.open('GET', '/task/' + i); x.send(); }`);
    await settle(); p.hello(); await settle();
    assert.equal(p.sent.length, count);
    assert.equal(p.records().length, 1, 'promotion must not flood native admission');
    assert.equal(native.processed.length, 0);
    await processAll(native, count);
    assert.equal(new Set(native.processed.map(m => m.id)).size, count);
  }
});

test('a full native budget retains the sample, including capacity notification before busy reply', async () => {
  const native = admissionModel(8); native.deferBusy = true;
  const p = page(native);
  await p.run('fetch("/retained")'); await settle(); p.hello(); await settle();
  assert.equal(native.jobs.length, 0);
  assert.equal(p.records().length, 1);
  native.releaseExternal();
  native.deferred.shift()(); await settle();
  assert.equal(native.jobs.length, 1);
  await processAll(native, 1);
  assert.equal(native.busy, 1);
  assert.equal(p.sent.length, 1);
});

test('ten WebViews share eight native slots without losing or duplicating their backlogs', async () => {
  const native = admissionModel();
  const pages = Array.from({length: 10}, () => page(native));
  for (const p of pages) {
    p.run('for (let i = 0; i < 7; i++) { const x = new XMLHttpRequest(); x.open("GET", "/task/" + i); x.send(); }');
    await settle(); p.hello();
  }
  await settle();
  assert.ok(native.busy > 0);
  await processAll(native, 70);
  assert.equal(new Set(native.processed.map(m => m.document + ':' + m.id)).size, 70);
  assert.ok(pages.every(p => p.sent.length === 7));
});

test('a delayed initial hello has ten-second grace, without automatically retrying a failed hello', async () => {
  const p = page();
  await p.run('fetch("/slow-hello")'); await settle();
  p.advance(2000); await settle();
  assert.equal(p.hellos().length, 1);
  p.hello(); await settle();
  assert.equal(p.records().length, 1);
  const q = page();
  q.expire(10000); await settle();
  assert.equal(q.hellos().length, 1);
});

test('busy samples cannot cross stop, session replacement or pagehide/BFCache restoration', async () => {
  for (const change of [p => p.disable(), p => p.hide()]) {
    const native = admissionModel(8), p = page(native);
    await p.run('fetch("/old")'); await settle(); p.hello(); await settle();
    change(p); await settle();
    native.releaseExternal(); await settle();
    p.restore(); p.hello({token: 'new-session'}); await settle();
    assert.equal(native.jobs.length, 0);
    await p.run('fetch("/new")'); await settle();
    await processAll(native, 1);
    assert.equal(native.processed[0].token, 'new-session');
    assert.ok(native.processed[0].sample.url.endsWith('/new'));
  }
});

test('stale hello cannot override a newer session; reused XHR retains each initial identity', async () => {
  const p = page();
  p.run('var x = new XMLHttpRequest(); x.open("GET", "/first"); x.send(); x.open("GET", "/second"); x.send();');
  await settle(); p.refresh(); p.hello({token: 'new'}); await settle();
  p.replyHello(0, {token: 'old'}); await settle();
  assert.equal(p.records().length, 2);
  assert.ok(p.records().every(m => m.token === 'new'));
});

test('startup bodies are capped at 64 KiB while normal-session sampling uses the negotiated limit', async () => {
  const p = page();
  p.run('var x = new XMLHttpRequest(); x.open("POST", "/large"); x.send("x".repeat(200000));');
  await settle(); p.hello(); await settle();
  assert.ok(Buffer.byteLength(p.records()[0].sample.requestBody.value) <= 65536);
  assert.ok(p.records()[0].sample.requestBody.value.includes('正文已截断'));
  p.run('var y = new XMLHttpRequest(); y.open("POST", "/normal"); y.send("y".repeat(200000));');
  await settle();
  assert.equal(p.records()[1].sample.requestBody.value.length, 200000);
});

test('an in-flight request promoted at hello can finish after the initial ten-second window', async () => {
  const p = page();
  p.run('var slow = new XMLHttpRequest(); slow.deferred = true; slow.open("GET", "/slow"); slow.send();');
  p.hello(); await settle();
  p.advance(20000); p.run('slow.finish()'); await settle();
  assert.equal(p.records().length, 1);
});

test('expired or failed sample RPCs are discarded without failure retries', async () => {
  const native = admissionModel(), p = page(native);
  p.hello(); await settle();
  await p.run('fetch("/native-stalled")'); await settle();
  assert.equal(p.records().length, 1);
  p.advance(10000); await settle();
  native.jobs.shift()(); await settle();
  assert.equal(p.records().length, 1);
});
