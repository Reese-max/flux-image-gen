import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { chromium } = createRequire(resolve('cloudflare/package.json'))('playwright');
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const origin = 'http://localhost:49122/';
  let blockedRequests = 0;
  await context.route('**/*', route => {
    if (route.request().url() === origin) return route.fulfill({ body: '<!doctype html><title>Research</title>', contentType: 'text/html' });
    blockedRequests++;
    return route.abort();
  });
  const page = await context.newPage();
  async function open() {
    await page.goto(origin);
    for (const name of ['history-store', 'image-edit']) {
      await page.addScriptTag({ content: readFileSync('app/static/' + name + '.js', 'utf8') });
    }
  }
  async function phase(first) {
    return page.evaluate(async first => {
      const { ImageHistoryStore: history, ImageEdit: edit } = window;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d');
      const raster = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 32, 32); return canvas.toDataURL(); };
      const blob = async url => (await fetch(url)).blob();
      const hash = async value => value && Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await value.arrayBuffer())), n => n.toString(16).padStart(2, '0')).join('');
      const open = indexedDB.open('issue-22-research', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('fixture');
      const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
      const use = (mode, call) => new Promise((done, fail) => {
        const tx = db.transaction('fixture', mode);
        const req = call(tx.objectStore('fixture'));
        tx.oncomplete = () => done(req.result);
        tx.onabort = () => fail(tx.error);
      });
      const parent = first ? history.normalizeRecord({ id: 'A', prompt: 'A', image: raster('#b65343') }) : history.findRecordById(history.loadRecords(), 'A');
      if (first) {
        const a = await blob(parent.image);
        const b = await blob(raster('#335782'));
        const row = { refs: [{ id: 'A', role: 'character', blob: a, hash: await hash(a) }, { id: 'B', role: 'composition', blob: b, hash: await hash(b) }] };
        await use('readwrite', store => store.put(row, 'tray'));
        const c = history.createVersionRecord([parent], parent, { id: 'C', prompt: 'Edit C', image: raster('#b28a55') });
        const d = history.createVersionRecord([c, parent], parent, { id: 'D', prompt: 'Edit D', image: raster('#9377a1') });
        history.saveRecords([d, c, parent]);
      }
      const tray = await use('readonly', store => store.get('tray'));
      async function receipt() {
        const images = [];
        for (const ref of tray.refs) {
          const actual = await hash(ref.blob);
          if (!actual) return { status: 'MISSING_REFERENCE' };
          if (actual !== ref.hash) return { status: 'STALE_REFERENCE' };
          images.push({ id: ref.id, role: ref.role, sha256: actual });
        }
        const prompt = edit.composeEditPrompt('Keep the subject in the frame.', tray.refs);
        const form = edit.buildEditFormData(prompt, tray.refs.map(ref => ref.blob));
        return { status: 'AVAILABLE', images, fields: [...form.keys()], prompt, submitted: await Promise.all(form.getAll('images').map(hash)) };
      }
      const requests = await Promise.all(Array.from({ length: first ? 2 : 1 }, receipt));
      const records = history.loadRecords();
      const lineage = records.map(({ id, sourceRecordId, versionGroupId, versionNumber }) => ({ id, sourceRecordId, versionGroupId, versionNumber }));
      if (first) { db.close(); return { requests, lineage, parentHash: await hash(await blob(parent.image)) }; }
      const b = tray.refs[1].blob;
      tray.refs[1].blob = await blob(raster('#80426a'));
      const stale = await receipt();
      tray.refs[1].blob = null;
      const missing = await receipt();
      tray.refs[1].blob = b;
      await use('readwrite', store => store.delete('tray'));
      const removed = (await use('readonly', store => store.get('tray'))) === undefined;
      db.close();
      return { requests, lineage, parentHash: await hash(await blob(parent.image)), stale, missing, removed, historyCount: history.loadRecords().length };
    }, first);
  }
  await open();
  const initial = await phase(true);
  await open();
  const reloaded = await phase(false);
  assert.deepEqual(initial.requests, [reloaded.requests[0], reloaded.requests[0]]);
  for (const req of initial.requests) assert.deepEqual(req.images.map(x => x.sha256), req.submitted);
  assert.equal(initial.parentHash, reloaded.parentHash);
  assert.equal(initial.parentHash, initial.requests[0].images[0].sha256);
  assert.deepEqual(reloaded.lineage, initial.lineage);
  assert.deepEqual(reloaded.lineage.map(x => [x.id, x.sourceRecordId, x.versionGroupId, x.versionNumber]), [['D','A','A',3],['C','A','A',2],['A','','A',1]]);
  assert.equal(reloaded.stale.status, 'STALE_REFERENCE');
  assert.equal(reloaded.missing.status, 'MISSING_REFERENCE');
  assert.ok(reloaded.removed && reloaded.historyCount === 3);
  assert.equal(blockedRequests, 0);
  console.log(JSON.stringify({ time: new Date().toISOString(), repoSha: execFileSync('git', ['rev-parse','HEAD'], { encoding:'utf8' }).trim(), node: process.version, browser: browser.version(), initial, reloaded, blockedRequests, providerCalls: 0 }, null, 2));
} finally {
  await browser.close();
}

