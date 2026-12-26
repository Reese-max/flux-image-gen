const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptPath = path.resolve(__dirname, '../../app/static/image-edit.js');

function loadImageEdit() {
  const source = fs.readFileSync(scriptPath, 'utf8');
  // 提供瀏覽器沒有、node 有的全域；不提供 document 讓 DOM 綁定自動略過。
  const context = vm.createContext({ FormData, Blob });
  vm.runInContext(source, context, { filename: scriptPath });
  assert.ok(context.ImageEdit, 'ImageEdit should be exposed on globalThis');
  return context.ImageEdit;
}

function assertDims(d, width, height) {
  // vm 回傳物件與測試在不同 realm，deepStrictEqual 會因 prototype 不同而失敗；逐欄位比較。
  assert.equal(d.width, width);
  assert.equal(d.height, height);
}

// 用假節點把整個改圖分頁跑起來；reply 是 /edit 下一次的回應。
function editPage() {
  const { createHash, webcrypto } = require('node:crypto');
  const emitted = [];
  const scrolled = [];
  const toasts = [];
  const nodes = new Map();
  function element() {
    return {
      value: '', textContent: '', innerHTML: '', disabled: false, children: [], handlers: {},
      getBoundingClientRect() { return { top: 2000, bottom: 2400 }; }, scrollIntoView() { scrolled.push(this); },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, style: { setProperty() {} },
      setAttribute() {}, removeAttribute() {}, closest() { return null; }, querySelector() { return null; }, focus() {},
      appendChild(child) { this.children.push(child); },
      addEventListener(name, callback) { this.handlers[name] = callback; },
      getContext() { return { drawImage() {} }; },
      toBlob(callback) { callback(new Blob(['submitted-png'])); },
    };
  }
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const output = 'data:image/png;base64,' + Buffer.from('edited-image').toString('base64');
  const hash = value => createHash('sha256').update(value).digest('hex');
  let urlCount = 0;
  const reply = {};
  const context = vm.createContext({
    Blob, FormData, Uint8Array, atob, crypto: webcrypto,
    URL: { createObjectURL: () => 'blob:edit-' + (++urlCount), revokeObjectURL() {} },
    navigator: { clipboard: { writeText: async () => {} } }, window: { addEventListener() {} },
    innerHeight: 844, matchMedia: query => ({ matches: query.includes('max-width') }),
    ImageGenApp: { showToast: (...args) => toasts.push(args) },
    CustomEvent: function (type, init) { this.type = type; this.detail = init.detail; },
    Image: class {
      constructor() { this.naturalWidth = 900; this.naturalHeight = 700; }
      set src(value) { queueMicrotask(() => this.onload()); }
    },
    document: {
      getElementById: byId, querySelectorAll: () => [], createElement: element,
      dispatchEvent(event) { emitted.push(event); },
    },
    ImageProvenance: {
      sha256: async blob => hash(Buffer.from(await blob.arrayBuffer())),
      inspectCredentials: async () => ({ status: 'absent' }),
    },
    ElapsedTimer: { start: () => ({ stop: () => '0.1' }) },
    FailureAdvice: { getAdvice: code => ({ title: 'advice for ' + code, steps: ['step'] }) },
    fetch: async url => {
      if (url !== '/edit') throw new Error('blocked by the CSP: ' + url.slice(0, 30));
      return { ok: true, status: 200, json: async () => ({ image: output, provider: 'workers-ai', model: 'actual-edit-model', providerProvenance: { model_id: 'actual-edit-model' } }), ...reply };
    },
  });
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), context, { filename: scriptPath });
  async function settle() {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  }
  return { context, byId, settle, emitted, scrolled, toasts, hash, reply };
}

test('edit toolkit emits one receipt-ready history event and preserves provenance when reusing its result', async () => {
  const { byId, settle, emitted, scrolled, toasts, hash } = editPage();
  byId('editGo').handlers.click();
  assert.deepEqual(scrolled, [byId('editStatus')], 'a refused submit must bring the off-screen reason into view');
  byId('editFiles').files = [new Blob(['original-image'])];
  byId('editFiles').handlers.change();
  await settle();
  byId('editPrompt').value = 'change the background';
  byId('editGo').handlers.click();
  assert.equal(scrolled.at(-1), byId('editStage'), 'a phone must follow the running edit');
  scrolled.length = 0;
  await settle();
  assert.deepEqual(scrolled, [byId('editStage')], 'a phone must end on the result');
  byId('editCopyPrompt').handlers.click();
  await settle();
  assert.deepEqual(toasts, [['已複製完整改圖指令', 'done']]);
  assert.equal(emitted.length, 1);
  const first = emitted[0].detail;
  assert.equal(emitted[0].type, 'imagegen:generated');
  assert.equal(first.prompt, 'change the background');
  assert.match(first.providerPrompt, /change the background/);
  assert.ok(first.tags.includes('AI 改圖'));
  assert.equal(first.model, 'actual-edit-model');
  assert.equal(first.operation, 'edit');
  assert.equal(first.provenanceInputs[0].original_sha256, hash('original-image'));
  assert.equal(first.provenanceInputs[0].submitted_sha256, hash('submitted-png'));
  assert.equal(first.providerProvenance.model_id, 'actual-edit-model');
  assert.match(byId('editDl').href, /^blob:/);
  byId('editCompare').handlers.click();
  assert.equal(emitted.length, 1, 'rendering the comparison must not duplicate history');
  byId('editReuse').handlers.click();
  await settle();
  byId('editGo').handlers.click();
  await settle();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].detail.provenanceInputs[0].original_sha256, hash('edited-image'));
  assert.equal(emitted[1].detail.provenanceInputs[0].submitted_sha256, hash('submitted-png'));
});

test('the outcome of an edit is brought into view, but never under the user', async () => {
  const { context, byId, settle, scrolled, reply } = editPage();
  const at = (id, top, bottom) => { byId(id).getBoundingClientRect = () => ({ top, bottom }); };
  async function edit() {
    byId('editGo').handlers.click();
    scrolled.length = 0; // 只看結束時的捲動
    await settle();
  }

  at('editStatus', 500, 530);
  byId('editGo').handlers.click();
  assert.deepEqual(scrolled, [], 'the reason is in view already');
  at('editGo', 480, 532);
  byId('editGo').classList.contains = name => name === 'is-floating';
  byId('editGo').handlers.click();
  assert.deepEqual(scrolled, [byId('editStatus')], 'a reason behind the floating button is not in view');

  byId('editFiles').files = [new Blob(['original-image'])];
  byId('editFiles').handlers.change();
  await settle();
  byId('editPrompt').value = 'change the background';

  context.document.activeElement = byId('editPrompt');
  await edit();
  assert.deepEqual(scrolled, [], 'the page must not move while the next prompt is being typed');
  context.document.activeElement = null;

  let comeBack;
  context.MutationObserver = class { constructor(callback) { comeBack = () => callback([], this); } observe() {} disconnect() {} };
  byId('panel-edit').hidden = true;
  await edit();
  assert.deepEqual(scrolled, []);
  comeBack();
  assert.deepEqual(scrolled, [byId('editStage')], 'the result of an edit that ended behind another tab is shown on return');
  byId('panel-edit').hidden = false;

  context.matchMedia = () => ({ matches: false });
  at('editStage', -100, 300);
  await edit();
  assert.deepEqual(scrolled, [], 'two columns: most of the result is in view');
  at('editStage', -300, 100);
  await edit();
  assert.deepEqual(scrolled, [byId('editStage')], 'two columns: a long editor pushed the result out of view');

  Object.assign(reply, { ok: false, status: 422, json: async () => ({ error: 'the real reason', code: 'prompt_blocked' }) });
  await edit();
  const advice = byId('editStage').children.at(-1);
  assert.deepEqual(advice.children.slice(0, 2).map(line => line.textContent), ['the real reason', 'advice for prompt_blocked']);
});

test('collapsed edit settings summary lists the pressed keep options and follows later toggles', () => {
  const nodes = new Map();
  const summaryText = { textContent: '' };
  function element(tag) {
    const el = {
      tag, value: '', textContent: '', disabled: false, children: [], childNodes: [], handlers: {}, parent: null,
      classList: { add() {}, remove() {}, toggle() {} }, style: { setProperty() {} },
      setAttribute() {}, removeAttribute() {}, closest() { return null; }, focus() {},
      querySelector(selector) { return tag === 'summary' && selector === 'span' ? summaryText : null; },
      querySelectorAll() { return []; },
      appendChild(child) { child.parent = this; this.children.push(child); this.childNodes.push(child); return child; },
      insertBefore(child) { return this.appendChild(child); },
      insertAdjacentElement(where, child) { return child; },
      addEventListener(name, callback) { this.handlers[name] = callback; },
      getContext() { return { drawImage() {} }; },
    };
    // renderKeepOptions 靠 innerHTML = '' 清掉舊按鈕再重畫。
    Object.defineProperty(el, 'innerHTML', { get() { return ''; }, set() { this.children = []; this.childNodes = []; } });
    return el;
  }
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, element('div'));
    return nodes.get(id);
  }
  const workspace = element('div');
  const preview = element('div');
  workspace.querySelector = selector => (selector === '.edit-preview-panel' ? preview : null);
  byId('editPanel').closest = selector => (selector === '.edit-workspace' ? workspace : null);
  byId('editPromptStyle').options = [{ textContent: '維持原風格' }];
  byId('editPromptStyle').selectedIndex = 0;
  const context = vm.createContext({
    Blob, FormData, Uint8Array, atob,
    URL: { createObjectURL: () => 'blob:edit', revokeObjectURL() {} },
    navigator: {}, window: { addEventListener() {} },
    document: {
      // 工作台尚未掛載時 #editReferenceStrip 不存在；其餘元素都用假節點。
      getElementById: id => (id === 'editReferenceStrip' ? null : byId(id)),
      querySelectorAll: () => [], createElement: element, head: element('head'),
    },
  });
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), context, { filename: scriptPath });

  // 模擬瀏覽器的冒泡：點到按鈕時，按鈕自己的 handler 先跑，再往上到 #editKeep 等祖先。
  function click(target) {
    for (let node = target; node; node = node.parent) {
      if (node.handlers.click) node.handlers.click({ target });
    }
  }
  const keepChip = label => byId('editKeep').children.find(chip => chip.textContent === label);

  assert.equal(summaryText.textContent, '維持原風格 · 適中', 'no keep option is pressed at startup');
  click(keepChip('臉部'));
  click(keepChip('構圖'));
  assert.equal(summaryText.textContent, '維持原風格 · 適中 · 保留臉部、構圖');
  click(keepChip('臉部'));
  assert.equal(summaryText.textContent, '維持原風格 · 適中 · 保留構圖');
  click(keepChip('構圖'));
  assert.equal(summaryText.textContent, '維持原風格 · 適中', 'releasing every keep option drops the 保留 part');
});

test('computeResizeDims shrinks large images to fit under the cap on the long edge', () => {
  const E = loadImageEdit();
  assertDims(E.computeResizeDims(1600, 900, 511), 511, 287);
  assertDims(E.computeResizeDims(900, 1600, 511), 287, 511);
});

test('computeResizeDims never upscales images already within the cap', () => {
  const E = loadImageEdit();
  assertDims(E.computeResizeDims(400, 300, 511), 400, 300);
  assertDims(E.computeResizeDims(511, 511, 511), 511, 511);
});

test('computeResizeDims keeps the long edge strictly under 512 for square-ish giants', () => {
  const E = loadImageEdit();
  const d = E.computeResizeDims(4096, 4096, 511);
  assert.ok(d.width < 512 && d.height < 512, `dims must be < 512, got ${JSON.stringify(d)}`);
});

test('validateEditSelection enforces the 1..MAX range', () => {
  const E = loadImageEdit();
  assert.equal(E.validateEditSelection(0).ok, false);
  assert.equal(E.validateEditSelection(E.MAX_EDIT_IMAGES + 1).ok, false);
  assert.equal(E.validateEditSelection(1).ok, true);
  assert.equal(E.validateEditSelection(E.MAX_EDIT_IMAGES).ok, true);
});

test('normalizeReferenceRole accepts known reference roles and falls back to style', () => {
  const E = loadImageEdit();
  assert.equal(E.normalizeReferenceRole('character'), 'character');
  assert.equal(E.normalizeReferenceRole('product'), 'product');
  assert.equal(E.normalizeReferenceRole('composition'), 'composition');
  assert.equal(E.normalizeReferenceRole('unknown'), 'style');
});

test('composeEditPrompt records reference roles for character consistency mode', () => {
  const E = loadImageEdit();
  const prompt = E.composeEditPrompt(
    '改成在咖啡廳看書',
    [{ role: 'character' }, { role: 'style' }],
    { mode: 'character' }
  );
  assert.match(prompt, /參考圖用途：image 0 = 角色參考；image 1 = 風格參考。/);
  assert.match(prompt, /角色一致模式：保持角色的臉部輪廓、髮型、服裝與主要特徵/);
  assert.match(prompt, /改成在咖啡廳看書/);
});

test('composeEditPrompt records product mode background and lighting guidance', () => {
  const E = loadImageEdit();
  const prompt = E.composeEditPrompt(
    '做成電商主圖',
    [{ role: 'product' }, { role: 'composition' }],
    {
      mode: 'product',
      background: 'pure white ecommerce background',
      lighting: 'bright clean commercial lighting',
    }
  );
  assert.match(prompt, /image 0 = 產品參考；image 1 = 構圖參考/);
  assert.match(prompt, /產品照模式：保持產品外觀、比例、Logo 位置與材質一致/);
  assert.match(prompt, /背景：pure white ecommerce background。/);
  assert.match(prompt, /光線：bright clean commercial lighting。/);
  assert.match(prompt, /做成電商主圖/);
});

test('buildEditFormData appends prompt once and one repeated images field per blob', () => {
  const E = loadImageEdit();
  const blobs = [
    new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
    new Blob([new Uint8Array([4, 5])], { type: 'image/png' }),
  ];
  const fd = E.buildEditFormData('make it green', blobs);
  assert.equal(fd.get('prompt'), 'make it green');
  assert.equal(fd.getAll('images').length, 2);
});

test('buildEditFormData coerces a null prompt to an empty string and tolerates no blobs', () => {
  const E = loadImageEdit();
  const fd = E.buildEditFormData(null, null);
  assert.equal(fd.get('prompt'), '');
  assert.equal(fd.getAll('images').length, 0);
});

test('mapEditResponse returns the image on a 200 with an image field', () => {
  const E = loadImageEdit();
  const r = E.mapEditResponse(true, 200, { image: 'data:image/png;base64,AAAA' });
  assert.equal(r.image, 'data:image/png;base64,AAAA');
  assert.equal(r.error, null);
});

test('mapEditResponse surfaces the backend error message verbatim (not a generic HTTP line)', () => {
  const E = loadImageEdit();
  const r = E.mapEditResponse(false, 503, { error: 'AI 改圖需要 Cloudflare Workers AI 設定' });
  assert.equal(r.image, null);
  assert.equal(r.error, 'AI 改圖需要 Cloudflare Workers AI 設定');
});

test('mapEditResponse falls back to a generic HTTP message when no error field is present', () => {
  const E = loadImageEdit();
  const r = E.mapEditResponse(false, 500, {});
  assert.equal(r.image, null);
  assert.match(r.error, /HTTP 500/);
});

test('mapEditResponse treats a 200 without an image as an error', () => {
  const E = loadImageEdit();
  const r = E.mapEditResponse(true, 200, {});
  assert.equal(r.image, null);
  assert.match(r.error, /HTTP 200/);
});

test('editAvailabilityFromHealth disables editing only when Workers AI is explicitly unavailable', () => {
  const E = loadImageEdit();
  const unavailable = E.editAvailabilityFromHealth({ providers: { workersAI: false } });
  const available = E.editAvailabilityFromHealth({ providers: { workersAI: true } });
  const unknown = E.editAvailabilityFromHealth({ providerStatus: 'offline' });

  assert.equal(unavailable.available, false);
  assert.match(unavailable.message, /尚未啟用 Workers AI 改圖/);
  assert.equal(available.available, true);
  assert.equal(available.message, '');
  assert.equal(unknown.available, null);
});

test('editAvailabilityFromHealth supports Worker providerList health responses', () => {
  const E = loadImageEdit();
  assert.equal(E.editAvailabilityFromHealth({ providerList: ['workers-ai'] }).available, true);
  assert.equal(E.editAvailabilityFromHealth({ providerList: ['nvidia'] }).available, false);
});

test('normalizeStrength keeps known levels and falls back to balanced', () => {
  const E = loadImageEdit();
  assert.equal(E.normalizeStrength('subtle'), 'subtle');
  assert.equal(E.normalizeStrength('bold'), 'bold');
  assert.equal(E.normalizeStrength('nope'), 'balanced');
  assert.equal(E.normalizeStrength(undefined), 'balanced');
});

test('normalizeKeepList drops unknown keys, dedupes, and uses a stable declared order', () => {
  const E = loadImageEdit();
  const keep = E.normalizeKeepList(['palette', 'ghost', 'face', 'face']);
  assert.deepEqual(Array.from(keep), ['face', 'palette']);
  assert.deepEqual(Array.from(E.normalizeKeepList(null)), []);
});

test('composeEditPrompt appends the strength clause and the keep list', () => {
  const E = loadImageEdit();
  const prompt = E.composeEditPrompt('換成雨夜街道', [{ role: 'style' }], {
    mode: 'general',
    strength: 'subtle',
    keep: ['layout', 'face'],
  });
  assert.match(prompt, /修改幅度：微調。/);
  assert.match(prompt, /務必保留：人物臉部特徵與表情、原本的構圖與主體位置。/);
  assert.match(prompt, /換成雨夜街道/);
});

test('composeEditPrompt defaults to the balanced strength and omits an empty keep list', () => {
  const E = loadImageEdit();
  const prompt = E.composeEditPrompt('換背景', [], {});
  assert.match(prompt, /修改幅度：適中。/);
  assert.equal(/務必保留/.test(prompt), false);
});

test('presetsForMode returns per-mode quick commands and falls back to general', () => {
  const E = loadImageEdit();
  assert.ok(E.presetsForMode('product').length > 0);
  assert.ok(E.presetsForMode('product').every((p) => p.label && p.text));
  assert.equal(E.presetsForMode('nope').length, E.presetsForMode('general').length);
});

test('buildEditRecord produces a history record tagged as an AI edit', () => {
  const E = loadImageEdit();
  const record = E.buildEditRecord('data:image/png;base64,AAAA', '換背景', 'final prompt', {
    provider: 'workers-ai',
    modeLabel: '產品照',
  });
  assert.equal(record.image, 'data:image/png;base64,AAAA');
  assert.equal(record.thumbnail, record.image);
  assert.equal(record.prompt, '換背景');
  assert.equal(record.providerPrompt, 'final prompt');
  assert.equal(record.provider, 'workers-ai');
  assert.equal(record.model, 'edit');
  assert.deepEqual(Array.from(record.tags), ['AI 改圖', '產品照']);
});

test('mapEditResponse surfaces the provider on success and an advice code on failure', () => {
  const E = loadImageEdit();
  const ok = E.mapEditResponse(true, 200, { image: 'data:image/png;base64,AAAA', provider: 'workers-ai' });
  const bad = E.mapEditResponse(false, 429, { error: '太頻繁', code: 'rate_limited' });
  assert.equal(ok.provider, 'workers-ai');
  assert.equal(ok.code, '');
  assert.equal(bad.code, 'rate_limited');
  assert.equal(E.mapEditResponse(false, 500, {}).code, 'unknown');
});

test('the edit button floats as soon as less than half of it is in view', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../app/static/app.js'), 'utf8');
  const code = source.match(/\(function floatEditActionWhenOutOfView\(\)\{[\s\S]*?\n\}\)\(\);/)[0];
  const classes = new Set();
  let top = 200;
  const button = {
    disabled: false, getAttribute: () => null, getBoundingClientRect: () => ({ top, bottom: top + 48, height: 48 }),
    classList: { contains: (c) => classes.has(c), remove: (c) => classes.delete(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
  };
  const listeners = {};
  const on = (type, fn) => { listeners[type] = fn; };
  let enabledAgain;
  vm.runInNewContext(code, {
    MutationObserver: class { constructor(fn) { enabledAgain = fn; } observe() {} },
    window: { innerHeight: 1024, matchMedia: () => ({ matches: true }), addEventListener: on },
    document: { activeElement: null, addEventListener: on, getElementById: (id) => ({ 'panel-edit': { hidden: false }, editGo: button })[id] || null },
  });
  for (const [y, floats] of [[200, false], [-37, true], [-20, false], [1013, true], [990, false], [-60, true]]) {
    top = y;
    listeners.scroll();
    assert.equal(classes.has('is-floating'), floats, `top ${y}`);
  }
  button.disabled = true;
  listeners.scroll();
  button.disabled = false;
  assert.equal(classes.has('is-floating'), false);
  enabledAgain();
  assert.equal(classes.has('is-floating'), true, 'the button comes back without a scroll event');
});
