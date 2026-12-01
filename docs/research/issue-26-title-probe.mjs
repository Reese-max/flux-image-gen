import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const { chromium } = createRequire(resolve(repo, 'cloudflare/package.json'))('playwright');
const font = process.env.RESEARCH_FONT || 'C:/Windows/Fonts/NotoSansTC-VF.ttf';
const python = process.env.RESEARCH_PYTHON || 'python';
const folder = resolve(process.argv[2] || resolve(repo,'output/research-26'));
mkdirSync(folder, { recursive: true });
const sha = data => createHash('sha256').update(data).digest('hex');
const decode = url => Buffer.from(url.split(',')[1], 'base64');
const dims = png => [png.readUInt32BE(16),png.readUInt32BE(20)];
const original = readFileSync(resolve(repo,'tests/fixtures/provenance/C.jpg'));
const fixtureUrl = 'data:image/jpeg;base64,' + original.toString('base64');
const assets = new Map([
  ['/font.ttf', { path:font, contentType:'font/ttf' }],
  ['/static/vendor/c2pa.wasm', { path:resolve(repo,'app/static/vendor/c2pa.wasm'), contentType:'application/wasm' }],
  ['/static/vendor/c2pa-web.js', { path:resolve(repo,'app/static/vendor/c2pa-web.js'), contentType:'text/javascript' }],
]);
const fixtures = [['poster','明日開幕',480,600],['thumbnail','三分鐘看懂',640,360],['social','秋季限定',480,480]];
const origin = 'http://localhost:49126';
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ offline:true, acceptDownloads:true, serviceWorkers:'block' });
  const blocked = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === origin+'/') return route.fulfill({ body:'<!doctype html><meta charset="utf-8"><title>Research</title><div id="historyDetailModal" hidden><pre id="historyDetailProvenance"></pre></div><input type="checkbox" id="hidePromptInShare" checked>', contentType:'text/html' });
    const asset = url.origin === origin && assets.get(url.pathname);
    if (asset) return route.fulfill(asset);
    blocked.push(url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  async function load() {
    await page.goto(origin);
    for (const name of ['provenance-inspector', 'provenance', 'history-store', 'history-wall']) {
      await page.addScriptTag({ content:readFileSync(resolve(repo,'app/static/'+name+'.js'),'utf8') });
    }
  }
  await load();
  const rows = [];
  for (const [id,text,width,height] of fixtures) {
    const data = await page.evaluate(async ({id,text,width,height}) => {
      const face = await new FontFace('FixtureFont', 'url(/font.ttf)').load();
      document.fonts.add(face);
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const g = canvas.getContext('2d');
      g.fillStyle = '#143148'; g.fillRect(0,0,width,height);
      g.fillStyle = '#24a4a0'; g.fillRect(width/2,0,width/2,height/2);
      const base = canvas.toDataURL('image/png');
      g.fillStyle = '#fff';
      g.font = '40px FixtureFont';
      const missing = String.fromCodePoint(0x10ffff);
      const glyph = char => {
        const c = document.createElement('canvas'); c.width=66; c.height=66;
        const g = c.getContext('2d'); g.font='40px FixtureFont'; g.fillText(char,4,52);
        return c.toDataURL();
      };
      const checks = [...text].map(s => ({ char:s, width:g.measureText(s).width, differsFromMissing:glyph(s)!==glyph(missing), drawsInk:glyph(s)!==glyph('') }));
      const snapshot = g.getImageData(0,0,width,height);
      g.fillText(text.slice(0,-1)+'錯',24,height-36);
      const wrong = canvas.toDataURL('image/png');
      g.putImageData(snapshot,0,0);
      g.fillText(text,24,height-36);
      const derived = canvas.toDataURL('image/png');
      const history = ImageHistoryStore;
      const parent = history.normalizeRecord({id:id+'-base',image:base,prompt:'Synthetic background'});
      const child = history.createVersionRecord([parent], parent, {id:id+'-title',image:derived,prompt:text,width,height});
      history.saveRecords([child,parent,...history.loadRecords()]);
      const collection = history.exportRecordCollection(history.loadRecords().map(record=>ImageProvenance.exportBackupRecord(record)));
      const replay = history.findRecordById(history.normalizeRecordCollection(JSON.parse(JSON.stringify(collection))),child.id);
      return { base, wrong, derived, checks, replay:{ image:replay.image, exactText:replay.userPrompt, parent:replay.sourceRecordId, group:replay.versionGroupId, version:replay.versionNumber } };
    }, {id,text,width,height});
    const [download] = await Promise.all([page.waitForEvent('download'),page.evaluate(id => {
      const record = ImageHistoryStore.findRecordById(ImageHistoryStore.loadRecords(),id+'-title');
      ImageHistoryWall.downloadHistoryImage(record);
    },id)]);
    assert.equal(download.suggestedFilename(),'history_'+id+'-title.png');
    const downloaded = readFileSync(await download.path());
    const base = decode(data.base);
    const b = decode(data.derived);
    assert.deepEqual(downloaded,b);
    assert.deepEqual(dims(b),[width,height]);
    assert.notEqual(sha(b),sha(base));
    assert.notEqual(sha(b),sha(decode(data.wrong)));
    assert.ok(data.checks.every(x=>x.width>0&&x.differsFromMissing&&x.drawsInk));
    assert.deepEqual(data.replay,{image:data.derived,exactText:text,parent:id+'-base',group:id+'-base',version:2});
    writeFileSync(resolve(folder,id+'-background.png'),base);
    writeFileSync(resolve(folder,id+'-B.png'),b);
    const pillow = [
      'import sys, json, time', 'from PIL import Image, ImageDraw, ImageFont, __version__',
      'base, target, text, font = sys.argv[1:]', 'started = time.perf_counter()',
      'image = Image.open(base).convert("RGB")', 'draw = ImageDraw.Draw(image)',
      'face = ImageFont.truetype(font, 40)', 'draw.text((24, image.height - 36), text, fill="white", font=face, anchor="ls")',
      'image.save(target)', 'print(json.dumps({"pillow": __version__, "codepoints": list(map(ord, text)), "rasterMs": round((time.perf_counter()-started)*1000, 3)}))',
    ].join('\n');
    const external = resolve(folder,id+'-A.png');
    const aReceipt = JSON.parse(execFileSync(python,['-X','utf8','-c',pillow,resolve(folder,id+'-background.png'),external,text,font],{encoding:'utf8'}));
    const a = readFileSync(external);
    assert.deepEqual(dims(a),[width,height]);
    assert.deepEqual(aReceipt.codepoints,[...text].map(x=>x.codePointAt(0)));
    assert.notDeepEqual(a,base);
    rows.push({ id,text,dimensions:[width,height],format:'image/png',base:{sha256:sha(base)},controlWrong:{sha256:sha(decode(data.wrong))}, A:{ ...aReceipt,bytes:a.length,sha256:sha(a)}, B:{ bytes:b.length,sha256:sha(b),glyphs:data.checks,lineage:{...data.replay,image:undefined},downloadedSha256:sha(downloaded) } });
  }
  const credentials = await page.evaluate(async fixture => {
    const api = ImageProvenance, history = ImageHistoryStore;
    const source = await api.inspectCredentials(api.imageBlob(fixture));
    const img = new Image(); img.src=fixture; await img.decode();
    const c = document.createElement('canvas'); c.width=img.width; c.height=img.height;
    const g = c.getContext('2d'); g.drawImage(img,0,0); g.fillText('Derived',16,16);
    const png = c.toDataURL('image/png');
    const raw = await api.inspectCredentials(api.imageBlob(png));
    const transformed = await api.inspectCredentials(api.imageBlob(png),{transformed:true});
    const parent = history.normalizeRecord({id:'c2pa-source',image:fixture,prompt:'Synthetic C2PA fixture'});
    parent.provenance = await api.createReceipt(parent,{operation:'generate'});
    const child = history.createVersionRecord([parent],parent,{id:'c2pa-child',image:png,prompt:'Derived title'});
    const caseTopLevel = history.normalizeRecord({...child, credentialStatus:'unknown_after_transform'}).credentialStatus;
    const sourceSha = await api.sha256(api.imageBlob(fixture));
    const inputs = [{ original_sha256:sourceSha, submitted_sha256:sourceSha, original_credential_status:source.status, credential_status:source.status, transform:'none' }];
    child.provenance = await api.createReceipt(child,{operation:'edit',parent,inputs});
    history.saveRecords([child,parent,...history.loadRecords()]);
    const collection = history.exportRecordCollection([child,parent].map(record=>api.exportBackupRecord(record)));
    const imported = history.normalizeRecordCollection(JSON.parse(JSON.stringify(collection)));
    const reread = history.findRecordById(imported,child.id);
    const check = await api.verifyReceipt(reread);
    return { source:source.status, reencoded:raw.status, transformed:transformed.status, legacyField:caseTopLevel??null,
      normalized:reread.provenance.credential.status, verification:check, settingsMode:reread.provenance.settings.mode, sourceInput:reread.provenance.inputs[0],
      parentHashLinked:reread.provenance.parent_receipt_sha256===parent.provenance.receipt_sha256,
      sourceBytesUnchanged:imported.find(x=>x.id===parent.id).image===fixture };
  }, fixtureUrl);
  assert.equal(credentials.source,'present_untrusted');
  assert.equal(credentials.reencoded,'absent');
  assert.equal(credentials.normalized,'unknown_after_transform');
  assert.equal(credentials.legacyField,null);
  assert.ok(credentials.sourceBytesUnchanged && credentials.parentHashLinked);
  await load();
  const reloadEntries = await page.evaluate(()=>ImageHistoryStore.loadRecords().map(r=>[r.id,r.userPrompt]));
  assert.equal(reloadEntries.length,8);
  for (const row of rows) assert.ok(reloadEntries.some(([id,text])=>id===row.id+'-title'&&text===row.text));
  const afterReload = await page.evaluate(async () => {
    const child = ImageHistoryStore.findRecordById(ImageHistoryStore.loadRecords(),'c2pa-child');
    const result = await ImageProvenance.verifyReceipt(child);
    ImageHistoryWall.reloadHistoryAfterRecordUpdate();
    ImageHistoryWall.openHistoryDetail(child);
    return { result, sourceInput:child.provenance.inputs[0] };
  });
  await page.getByText(/轉換後未知／可能已剝除/u).waitFor();
  const badge = await page.locator('#historyDetailProvenance').textContent();
  assert.deepEqual(afterReload.result, {status:'hash_verified',credential_status:'unknown_after_transform'});
  assert.deepEqual(afterReload.sourceInput,credentials.sourceInput);
  assert.equal(afterReload.sourceInput.original_credential_status,'present_untrusted');
  const [single] = await Promise.all([page.waitForEvent('download'),page.evaluate(()=>ImageHistoryWall.exportHistoryJson())]);
  const exported = JSON.parse(readFileSync(await single.path(),'utf8'));
  assert.equal(exported.prompt,'[private]');
  assert.equal(exported.sourceRecordId,'c2pa-source');
  assert.equal(exported.provenance.credential.status,'unknown_after_transform');
  assert.deepEqual(exported.provenance.inputs,[afterReload.sourceInput]);
  assert.deepEqual(blocked,[]);
  assert.deepEqual(pageErrors,[]);
  console.log(JSON.stringify({ time:new Date().toISOString(), repoSha:execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(), node:process.version,browser:browser.version(),fontSha256:sha(readFileSync(font)), C2PALocalFixtureSha256:sha(original), rows, credentials,reloadEntries, afterReload, badge, singleExport:{ filename:single.suggestedFilename(), parent:exported.sourceRecordId, prompt:exported.prompt, credential:exported.provenance.credential.status, downloadedSha256:sha(readFileSync(await single.path())) }, providerCalls:0, transformations:0, blocked, pageErrors },null,2));
} finally { await browser.close(); }


