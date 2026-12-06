const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const historyWallJsPath = path.resolve(__dirname, '../../app/static/history-wall.js');
const historyWallJsSource = fs.readFileSync(historyWallJsPath, 'utf8');
const historyStoreJsSource = fs.readFileSync(path.resolve(__dirname, '../../app/static/history-store.js'), 'utf8');

function setupEnvironment(options = {}) {
  const listeners = {};
  const elements = {};
  const timers = [];
  const revoked = [];
  const createdUrls = [];
  const statuses = [];
  const toasts = [];
  const anchors = [];
  const timerDelays = [];

  const record = {
    id: 'rec-1',
    prompt: '貓咪在花園',
    providerPrompt: 'a cat in a garden',
    image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
    provider: 'nvidia',
    size: 'square',
    seed: 42,
    steps: 10,
    cfgScale: 3
  };
  const records = options.records || [record];
  let stored = JSON.stringify(records);

  const document = {
    getElementById: (id) => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => {
      if (tag === 'a') {
        if (options.fault === 'anchor') { throw new Error('test anchor failure'); }
        const anchor = {
          href: '',
          download: '',
          parentNode: null,
          clicked: false,
          click() {
            if (options.fault === 'click') { throw new Error('test click failure'); }
            this.clicked = true;
          },
          remove() { this.parentNode = null; },
          addEventListener() {},
          setAttribute() {}
        };
        anchors.push(anchor);
        return anchor;
      }
      return {
        tagName: tag.toUpperCase(),
        children: [],
        firstChild: null,
        appendChild(child) { this.children.push(child); },
        removeChild() {},
        addEventListener() {},
        setAttribute() {},
        classList: { add() {}, remove() {}, toggle() {} }
      };
    },
    body: {
      appendChild(node) {
        if (options.fault === 'append') { throw new Error('test append failure'); }
        node.parentNode = this;
      },
      removeChild(node) {
        if (options.fault === 'remove') { throw new Error('test cleanup failure'); }
        if (node.parentNode === this) { node.parentNode = null; }
      }
    },
    addEventListener: (type, handler) => {
      listeners[type] = listeners[type] || [];
      listeners[type].push(handler);
    },
    dispatchEvent: (event) => Promise.all((listeners[event.type] || []).map(handler => handler(event)))
  };

  const window = {
    crypto: require('node:crypto').webcrypto,
    document,
    addEventListener() {},
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value; } },
    confirm: () => true,
    URL: {
      createObjectURL(blob) {
        if (options.fault === 'url') { throw new Error('test URL failure'); }
        const url = 'blob:fake-' + createdUrls.length;
        createdUrls.push({ url, blob });
        return url;
      },
      revokeObjectURL(url) { revoked.push(url); }
    },
    ImageHistoryStore: {
      loadRecords: () => records,
      findRecordById: (list, id) => list.find((item) => item && item.id === id) || null,
      normalizeRecord: (value) => value
    },
    ImageGenApp: {
      setStatus(text, cls) { statuses.push({ text, cls }); },
      showToast(text, cls) { toasts.push({ text, cls }); }
    }
  };
  elements.exportAllHistoryJson = {
    hidden: true,
    disabled: true,
    addEventListener(_type, handler) { this.handler = handler; },
    click() { this.handler(); }
  };
  elements.historyGrid = { firstChild: null, appendChild() {}, removeChild() {} };

  elements['historyDetailModal'] = {
    hidden: true,
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {}
  };

  const context = vm.createContext({
    window,
    document,
    navigator: {},
    performance: { now: () => Date.now() },
    console,
    Blob,
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    atob,
    btoa,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout: (fn, delay) => { timers.push(fn); timerDelays.push(delay); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {}
  });
  context.globalThis = window;

  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../app/static/provenance.js'), 'utf8'), context);
  if (options.useRealStore) { vm.runInContext(historyStoreJsSource, context); }
  vm.runInContext(historyWallJsSource, context, { filename: historyWallJsPath });
  (listeners['DOMContentLoaded'] || []).forEach((handler) => handler());

  function runDeferred() {
    while (timers.length) {
      timers.shift()();
    }
  }

  return { window, record, anchors, revoked, createdUrls, statuses, toasts, runDeferred, timerDelays, elements, context };
}

test('exportHistoryJson clicks an anchor and keeps the blob URL alive until the download starts', async () => {
  const { window, record, anchors, revoked, createdUrls, statuses, runDeferred } = setupEnvironment();

  window.ImageHistoryWall.openHistoryDetail(record);
  window.ImageHistoryWall.exportHistoryJson();

  assert.equal(anchors.length, 1, 'an anchor should be created for the download');
  const anchor = anchors[0];
  assert.equal(anchor.clicked, true, 'anchor.click() must trigger the download');
  assert.equal(anchor.download, 'history_rec-1.json');
  assert.ok(anchor.href.startsWith('blob:'), 'anchor should point at the blob URL');

  assert.equal(createdUrls.length, 1);
  const exported = JSON.parse(await createdUrls[0].blob.text());
  assert.equal(exported.id, 'rec-1');
  assert.equal(exported.prompt, '貓咪在花園');
  assert.equal(exported.providerPrompt, 'a cat in a garden');

  // Keep the URL alive across tasks to avoid a browser consumption race.
  // Current Chromium can also download the immediate-revoke control; this
  // lifecycle assertion does not establish the original deployed root cause.
  assert.deepEqual(revoked, [], 'blob URL must not be revoked in the same task as click()');
  runDeferred();
  assert.deepEqual(revoked, [createdUrls[0].url], 'blob URL should be revoked by the deferred cleanup');

  assert.ok(statuses.some((entry) => entry.cls === 'done'), 'a success status should be reported');
});

test('exportHistoryJson without a selected record warns and creates no download', () => {
  const { window, anchors, revoked, statuses } = setupEnvironment();

  window.ImageHistoryWall.exportHistoryJson();

  assert.equal(anchors.length, 0);
  assert.deepEqual(revoked, []);
  assert.ok(statuses.some((entry) => entry.cls === 'warn' && entry.text.includes('尚無可匯出')));
});

test('exportHistoryJson honours the confirm dialog cancellation', () => {
  const env = setupEnvironment();
  env.window.confirm = () => false;

  env.window.ImageHistoryWall.openHistoryDetail(env.record);
  env.window.ImageHistoryWall.exportHistoryJson();

  assert.equal(env.anchors.length, 0);
  assert.deepEqual(env.revoked, []);
  assert.ok(env.statuses.some((entry) => entry.cls === 'warn' && entry.text.includes('已取消匯出')));
  assert.ok(env.toasts.some((entry) => entry.cls === 'warn' && entry.text.includes('已取消匯出')));
});

for (const fault of ['serialize', 'url', 'anchor', 'append', 'click', 'remove']) {
  test('exportHistoryJson reports ' + fault + ' failures and reclaims any allocated URL', () => {
    const env = setupEnvironment({ fault });
    env.window.ImageHistoryWall.openHistoryDetail(env.record);
    if (fault === 'serialize') {
      vm.runInContext("JSON.stringify = function () { throw new Error('test serialize failure'); };", env.context);
    }
    let thrown;
    try { env.window.ImageHistoryWall.exportHistoryJson(); } catch (error) { thrown = error; }
    assert.deepEqual(env.revoked, [], 'cleanup remains deferred even when triggering fails');
    const allocated = ['anchor', 'append', 'click', 'remove'].includes(fault);
    assert.equal(env.createdUrls.length, allocated ? 1 : 0);
    assert.deepEqual(env.timerDelays, allocated ? [30000] : []);
    env.runDeferred();
    assert.deepEqual(env.revoked, env.createdUrls.map(item => item.url));
    assert.equal(thrown, undefined, 'download failures must not escape the UI handler');
    assert.ok(env.statuses.some(entry => entry.cls === 'fail'), 'the error must be reported');
    assert.ok(env.toasts.some(entry => entry.text.includes('失敗') || entry.text.includes('無法')), 'failure feedback must reach the history view via a toast');
    assert.ok(!env.statuses.some(entry => entry.cls === 'done'), 'a failed export must not report success');
  });
}

test('export-all button downloads every record and the backup survives a storage roundtrip', async () => {
  const seed = setupEnvironment().record;
  const records = [
    { ...seed, width: 1024, height: 768, tags: ['收藏'], favorite: true, versionGroupId: 'series-1', versionNumber: 1, createdAt: '2026-10-07T00:00:00Z' },
    { ...seed, id: 'rec-2', prompt: '版本二 🌿', negativePrompt: 'blur', sourceRecordId: 'rec-1', versionGroupId: 'series-1', versionNumber: 2, cloudShareUrl: '/s/test', cloudDeleteUrl: '/delete/test', createdAt: '2026-10-07T01:00:00Z' }
  ];
  const env = setupEnvironment({ records, useRealStore: true });
  const store = env.window.ImageHistoryStore;
  const expected = JSON.parse(JSON.stringify(store.loadRecords())).map(item => ({ ...item, cloudDeleteUrl: '' }));
  assert.equal(env.elements.exportAllHistoryJson.hidden, false);
  assert.equal(env.elements.exportAllHistoryJson.disabled, false);
  env.elements.exportAllHistoryJson.click();
  assert.equal(env.anchors.length, 1);
  assert.equal(env.anchors[0].clicked, true);
  assert.match(env.anchors[0].download, /^history_backup_\d{4}-\d{2}-\d{2}\.json$/);
  const text = await env.createdUrls[0].blob.text();
  const backup = JSON.parse(text);
  assert.equal(backup.schema, 'GenerationRecordCollection');
  assert.equal(backup.version, 2);
  assert.deepEqual(backup.records, expected);
  let restored = '';
  const cleanStorage = { getItem: () => restored, setItem: (_key, value) => { restored = value; } };
  store.saveRecords(store.parseRecords(text), cleanStorage);
  assert.deepEqual(JSON.parse(JSON.stringify(store.loadRecords(cleanStorage))), expected);
  const reexported = store.exportRecordCollection(store.loadRecords(cleanStorage));
  assert.deepEqual(JSON.parse(JSON.stringify(reexported.records)), backup.records);
  env.runDeferred();
  assert.deepEqual(env.revoked, [env.createdUrls[0].url]);
});

test('export-all backs up the latest persisted history after another tab changes it', async () => {
  const env = setupEnvironment({ useRealStore: true });
  const store = env.window.ImageHistoryStore;
  const prior = store.loadRecords();
  const latest = store.saveRecords([{ ...prior[0], id: 'created-in-other-tab' }, ...prior]);

  env.elements.exportAllHistoryJson.click();

  const backup = JSON.parse(await env.createdUrls[0].blob.text());
  assert.deepEqual(backup.records, JSON.parse(JSON.stringify(latest)));

  store.saveRecords([]);
  env.window.ImageHistoryWall.exportAllHistoryJson();
  assert.equal(env.createdUrls.length, 1, 'history cleared in another tab must not export a stale backup');
});

test('export-all honours cancellation and hides the button with no history', () => {
  const env = setupEnvironment({ useRealStore: true });
  env.window.confirm = () => false;
  env.elements.exportAllHistoryJson.click();
  assert.equal(env.createdUrls.length, 0);
  assert.ok(env.statuses.some(entry => entry.cls === 'warn' && entry.text.includes('已取消')));
  assert.ok(env.toasts.some(entry => entry.cls === 'warn' && entry.text.includes('已取消')));
  const empty = setupEnvironment({ records: [], useRealStore: true });
  assert.equal(empty.elements.exportAllHistoryJson.hidden, true);
  assert.equal(empty.elements.exportAllHistoryJson.disabled, true);
  empty.window.ImageHistoryWall.exportAllHistoryJson();
  assert.equal(empty.createdUrls.length, 0);
  assert.ok(empty.statuses.some(entry => entry.cls === 'warn' && entry.text.includes('尚無可匯出')));
});

test('all-history backup preserves receipts and safe UI data without exporting capability secrets', async () => {
  const seed = setupEnvironment().record;
  const env = setupEnvironment({ useRealStore: true, records: [{ ...seed,
    tags: ['收藏'], favorite: true, cloudDeleteUrl: '/gallery/item/delete?deleteToken=fixture-secret',
    cloudShareUrl: '/share/item?token=fixture-secret',
    providerPrompt: 'a cat Authorization: Bearer fixture-secret',
    imageUrl: 'https://provider.invalid/image?token=fixture-secret' }] });
  const store = env.window.ImageHistoryStore;
  const records = store.loadRecords();
  records[0].provenance = await env.window.ImageProvenance.createReceipt(records[0]);
  store.saveRecords(records);
  env.elements.exportAllHistoryJson.click();
  const payload = JSON.parse(await env.createdUrls[0].blob.text());
  assert.doesNotMatch(JSON.stringify(payload), /fixture-secret|deleteToken|Authorization: Bearer/);
  const restored = store.parseRecords(JSON.stringify(payload))[0];
  assert.deepEqual(JSON.parse(JSON.stringify(restored.tags)), ['收藏']);
  assert.equal(restored.favorite, true);
  assert.equal(restored.provenance.receipt_sha256, records[0].provenance.receipt_sha256);
  assert.equal((await env.window.ImageProvenance.verifyReceipt(restored)).status, 'hash_verified');
});

for (const variant of ['original', 'tampered', 'legacy', 'uncached']) {
  test('backup handles existing local original bytes for remote history: ' + variant, async () => {
    const seed = setupEnvironment().record;
    const env = setupEnvironment({ records: [], useRealStore: true });
    const store = env.window.ImageHistoryStore;
    const original = store.normalizeRecord(seed);
    const receipt = await env.window.ImageProvenance.createReceipt(original);
    const changed = Buffer.from(seed.image.split(',')[1], 'base64'); changed[changed.length - 1] ^= 1;
    const cached = variant === 'tampered' ? 'data:image/png;base64,' + changed.toString('base64') : seed.image;
    store.saveRecords([{ ...original, image: 'https://provider.invalid/image?token=fixture-cached-secret',
      imageUrl: 'https://provider.invalid/image?token=fixture-cached-secret',
      localImageData: variant === 'uncached' ? '' : cached,
      provenance: variant === 'legacy' ? undefined : receipt }]);
    env.elements.exportAllHistoryJson.click();
    if (variant === 'uncached') {
      assert.equal(env.createdUrls.length, 0);
      assert.ok(env.statuses.some(s => s.cls === 'fail' && s.text.includes('本機圖片')));
      return;
    }
    const backup = JSON.parse(await env.createdUrls[0].blob.text());
    assert.equal(backup.records[0].image, cached);
    assert.doesNotMatch(JSON.stringify(backup), /fixture-cached-secret|https:\/\/provider/);
    const restored = store.parseRecords(JSON.stringify(backup))[0];
    if (variant === 'legacy') { assert.equal(restored.provenance, undefined); }
    else {
      assert.equal(restored.provenance.receipt_sha256, receipt.receipt_sha256);
      const checked = await env.window.ImageProvenance.verifyReceipt(restored);
      assert.equal(checked.status, variant === 'tampered' ? 'modified' : 'hash_verified');
      if (variant === 'tampered') { assert.equal(checked.credential_status, 'invalid'); }
    }
  });
}

test('history writes preserve another tab’s artwork when toggling a favorite', () => {
  const env = setupEnvironment({ useRealStore: true });
  const store = env.window.ImageHistoryStore;
  const original = store.loadRecords()[0];
  const fromOtherTab = { ...original, id: 'other-tab', tags: ['keep'] };
  store.saveRecords([fromOtherTab, original]);

  env.window.ImageHistoryWall.toggleHistoryFavorite(original);
  assert.deepEqual(Array.from(store.loadRecords(), record => [record.id, record.favorite]), [
    ['other-tab', false], [original.id, true]
  ]);
});

test('history writes preserve the action shown on a stale favorite button', () => {
  const seed = setupEnvironment().record;
  for (const favorite of [false, true]) {
    const env = setupEnvironment({ useRealStore: true, records: [{ ...seed, favorite }] });
    const store = env.window.ImageHistoryStore;
    const original = store.loadRecords()[0];
    store.saveRecords(store.toggleFavorite([original], original.id));

    env.window.ImageHistoryWall.toggleHistoryFavorite(original);
    assert.equal(store.loadRecords()[0].favorite, !favorite);
  }
});

test('history writes preserve another tab’s additions and deletions when adding an artwork', async () => {
  const env = setupEnvironment({ useRealStore: true });
  const store = env.window.ImageHistoryStore;
  const fromOtherTab = { ...store.loadRecords()[0], id: 'other-tab', tags: ['keep'] };
  store.saveRecords([fromOtherTab]);
  const detail = { ...env.record, id: 'new-generation' };
  await env.context.document.dispatchEvent({ type: 'imagegen:generated', detail });

  const latest = store.loadRecords();
  assert.deepEqual(Array.from(latest, record => record.id), [detail.id, 'other-tab']);
  assert.ok(latest[0].provenance.receipt_sha256);
  assert.deepEqual(Array.from(latest[1].tags), ['keep']);
});

for (const mutation of ['delete', 'metadata', 'image', 'cache']) {
  test('pending receipt respects a newer persisted history change: ' + mutation, async () => {
    const seed = setupEnvironment().record;
    const env = setupEnvironment({ records: [], useRealStore: true });
    let release;
    env.window.C2paInspector = { inspect: () => new Promise(resolve => { release = resolve; }) };
    const detail = mutation === 'cache' ? { ...seed, image: 'https://provider.invalid/output', localImageData: seed.image } : seed;
    const work = env.context.document.dispatchEvent({ type: 'imagegen:generated', detail });
    while (!release) { await new Promise(setImmediate); }
    const store = env.window.ImageHistoryStore;
    const pending = store.loadRecords();
    assert.equal(pending.length, 1);
    if (mutation === 'delete') { store.saveRecords([]); }
    else if (mutation === 'metadata') {
      store.saveRecords([{ ...pending[0], favorite: true, tags: ['other-tab'] }, { ...pending[0], id: 'other-tab' }]);
    } else if (mutation === 'cache') { store.saveRecords([{ ...pending[0], localImageData: 'data:image/png;base64,AAAA' }]); }
    else { store.saveRecords([{ ...pending[0], image: 'data:image/png;base64,AAAA', localImageData: 'data:image/png;base64,AAAA' }]); }
    release({ status: 'absent' }); await work;
    const latest = store.loadRecords();
    if (mutation === 'delete') { assert.equal(latest.length, 0, 'another tab deletion must never be resurrected'); }
    if (mutation === 'metadata') {
      assert.equal(latest.length, 2);
      assert.equal(latest[0].favorite, true);
      assert.deepEqual(JSON.parse(JSON.stringify(latest[0].tags)), ['other-tab']);
      assert.ok(latest[0].provenance.receipt_sha256);
    }
    if (mutation === 'image') {
      assert.equal(latest[0].image, 'data:image/png;base64,AAAA');
      assert.equal(latest[0].provenance.receipt_sha256, '');
    }
    if (mutation === 'cache') {
      assert.equal(latest[0].image, 'https://provider.invalid/output');
      assert.equal(latest[0].localImageData, 'data:image/png;base64,AAAA');
      assert.equal(latest[0].provenance.receipt_sha256, '');
    }
  });
}
