import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { chromium } = createRequire(path.join(root, 'cloudflare/package.json'))('playwright');
const origin = 'http://localhost:49322';
const directory = path.join(root, 'app/static');

test('history references survive reload and keep the chosen parent across edits', { timeout: 90_000 }, async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.addInitScript(() => localStorage.setItem('aiImageTutorialSeen.v1', 'true'));
    const requests = [];
    let output;
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/health') {
        return route.fulfill({ json: { providers: { workersAI: true }, providerList: ['workers-ai'] } });
      }
      if (url.pathname === '/edit') {
        requests.push(route.request().postData());
        if (requests.length === 2) return route.fulfill({ status: 403, json: { error: 'Fixture refused' } });
        return route.fulfill({ json: { image: output, provider: 'workers-ai', model: 'fixture-model' } });
      }
      const file = path.resolve(directory, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, ''));
      if (!file.startsWith(directory + path.sep)) return route.abort();
      try {
        const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
        return await route.fulfill({ body: readFileSync(file), contentType: types[path.extname(file)] || 'application/octet-stream' });
      } catch {
        return route.fulfill({ status: 404 });
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(origin);
    output = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 12;
      const drawing = canvas.getContext('2d');
      const image = color => {
        drawing.fillStyle = color;
        drawing.fillRect(0, 0, 12, 12);
        return canvas.toDataURL();
      };
      ImageHistoryStore.saveRecords([
        { id: 'B', prompt: 'B', image: image('navy') },
        { id: 'A', prompt: 'A', image: image('red') },
      ]);
      return image('green');
    });
    await page.reload();
    const add = async id => {
      await page.locator('#tab-history').click();
      await page.evaluate(id => {
        ImageHistoryWall.openHistoryDetail(ImageHistoryStore.findRecordById(ImageHistoryStore.loadRecords(), id));
      }, id);
      await page.locator('#useHistoryEditReference').click();
      await page.locator('#editPrompt').waitFor();
    };
    const roles = page.locator('#editThumbs select');
    await add('A');
    await roles.first().selectOption('character');
    await add('B');
    await roles.nth(1).selectOption('composition');
    assert.equal(requests.length, 0);
    await page.reload();
    await roles.nth(1).waitFor();
    assert.deepEqual(await roles.evaluateAll(items => items.map(item => item.value)), ['character', 'composition']);
    assert.equal(requests.length, 0);
    const submit = async () => {
      await page.locator('#editPrompt').fill('change background');
      await page.locator('#editGo').click();
    };
    const awaitVersions = count => page.waitForFunction(count =>
      ImageHistoryStore.loadRecords().filter(record => record.sourceRecordId === 'A').length === count, count);
    await submit();
    await awaitVersions(1);
    await submit();
    await page.locator('#editStatus').filter({ hasText: 'Fixture refused' }).waitFor();
    await submit();
    await awaitVersions(2);
    const history = await page.evaluate(() => ImageHistoryStore.loadRecords());
    assert.deepEqual(history.filter(record => record.sourceRecordId === 'A').map(record => record.versionNumber), [3, 2]);
    assert.equal(history.find(record => record.id === 'A').prompt, 'A');
    assert.equal(requests.length, 3);
    assert.ok(requests.every(body => (body.match(/name="images"/g) || []).length === 2));

    await page.evaluate(output => {
      const store = ImageHistoryStore;
      store.saveRecords(store.updateRecord(store.loadRecords(), 'B', { image: output, localImageData: output }));
    }, output);
    await page.reload();
    await page.locator('#editThumbs').filter({ hasText: 'STALE_REFERENCE' }).waitFor();
    await submit();
    assert.equal(requests.length, 3);

    await page.evaluate(() => {
      const records = ImageHistoryStore.loadRecords().filter(record => record.id !== 'B');
      ImageHistoryStore.saveRecords(records);
    });
    await page.reload();
    await page.locator('#editThumbs').filter({ hasText: 'MISSING_REFERENCE' }).waitFor();
    await submit();
    assert.equal(requests.length, 3);
    await page.locator('#editThumbs .edit-thumb-remove').nth(1).click();
    await page.reload();
    await roles.first().waitFor();
    assert.equal(await roles.count(), 1);
    assert.equal(await roles.first().inputValue(), 'character');
  } finally {
    await browser.close();
  }
});
