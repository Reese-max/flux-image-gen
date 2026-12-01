import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deflateSync, crc32 } from 'node:zlib';
import worker from '../../cloudflare/src/index.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const box = { Blob, FormData };
runInNewContext(readFileSync(resolve(repo, 'app/static/image-edit.js'), 'utf8'), box);
const { buildEditFormData, composeEditPrompt } = box.ImageEdit;
const out = resolve(process.argv[2] || resolve(repo, 'output/research-23'));
mkdirSync(out, { recursive: true });
const w = 192, h = 144;
const hash = data => createHash('sha256').update(data).digest('hex');
function png(rectangles) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const match = rectangles.findLast(r => x >= r[0] && x < r[0]+r[2] && y >= r[1] && y < r[1]+r[3]);
    raw.set(match ? match[4] : [244,238,219], y * (w * 3 + 1) + 1 + x * 3);
  }
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const span = Buffer.alloc(4), crc = Buffer.alloc(4);
    span.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([span, body, crc]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h,4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',head), chunk('IDAT',deflateSync(raw)), chunk('IEND',Buffer.alloc(0))]);
}
const blue = [40,97,192], cyan = [60,150,170], red = [179,65,61], mark = [255,0,255];
const fixtures = [
  { id:'recolor', objects:[[24,49,28,30,blue],[82,49,28,30,blue],[140,49,28,30,blue]], target:0, roi:[24,49,28,30], text:'Recolor only the leftmost blue tile to orange. Preserve everything else.' },
  { id:'move', objects:[[32,74,24,24,red],[82,74,24,24,red],[132,74,24,24,red]], target:1, roi:[80,31,28,70], text:'Move only the middle red tile straight up by 40 pixels. Preserve everything else.' },
  { id:'local', objects:[[38,33,110,74,blue],[50,45,27,22,cyan],[110,73,27,22,cyan]], target:2, roi:[104,67,39,34], text:'Change only the lower-right cyan label on the blue panel to green. Preserve everything else.' },
];
const runs = [];
const mockUsageEvents = [];
const log = console.log;
const epoch = new Date().toISOString();
const disconnected = globalThis.fetch;
globalThis.fetch = () => { throw new Error('External network forbidden in this replay'); };
console.log = (...args) => mockUsageEvents.push(args);
try {
  for (const { id, objects, target, roi, text } of fixtures) {
    const [x,y,a,b] = objects[target];
    const original = png(objects);
    const markup = png([...objects, [x-4,y-4,a+8,2,mark], [x-4,y+b+2,a+8,2,mark], [x-4,y-2,2,b+4,mark], [x+a+2,y-2,2,b+4,mark]]);
    writeFileSync(resolve(out,id+'.png'),original);
    writeFileSync(resolve(out,id+'-markup.png'),markup);
    const options = { strength:'subtle', keep:['layout','palette'] };
    const samePrompt = composeEditPrompt(text, [{ role:'composition' }], options);
    assert.match(samePrompt, /參考圖用途：image 0 = 構圖參考/u);
    for (const arm of ['A','B','C']) {
      const files = arm === 'A' ? [original] : [original,markup];
      // B keeps the prompt identical to A. C separately measures the wire shape with production role composition.
      const prompt = arm === 'C' ? composeEditPrompt(text, [{ role:'composition' },{ role:'style' }], options) : samePrompt;
      const form = buildEditFormData(prompt, files.map(bytes => new Blob([bytes], { type:'image/png' })));
      const req = new Request('http://localhost/edit', { method:'POST', body:form });
      const mime = req.headers.get('content-type').split(';')[0];
      let capture;
      const response = await worker.fetch(req, { ENVIRONMENT:'development', AI: { async run(model, options) {
        const provider = await new Response(options.multipart.body, { headers:{'Content-Type':options.multipart.contentType} }).formData();
        const parts = await Promise.all(Array.from(provider, async ([name,value]) => typeof value === 'string'
          ? { name, value } : { name, filename:value.name, mime:value.type, bytes:value.size, sha256:hash(Buffer.from(await value.arrayBuffer())) }));
        capture = { model, parts };
        return { image:original.toString('base64') };
      } } });
      assert.equal(response.status,200);
      assert.equal(capture.model, '@cf/black-forest-labs/flux-2-klein-4b');
      assert.equal(capture.parts[0].value,prompt);
      assert.deepEqual(capture.parts.slice(1).map(p => [p.name,p.sha256]),files.map((f,i) => ['input_image_'+i,hash(f)]));
      const json = await response.json();
      assert.equal(json.image_count,files.length);
      runs.push({ id, arm, time:new Date().toISOString(), roi, sourceSha256:hash(original), markupSha256:hash(markup), http:{ status:response.status, method:'POST', mime, fields:[...form.keys()] }, capture, evidence:{ output:'mock passthrough', targetCompliance:null, nonTargetPreservation:null, retries:null, latencyMs:null, usage:null, cost:null } });
    }
  }
} finally { globalThis.fetch = disconnected; console.log = log; }
const receipt = JSON.stringify({ startedAt:epoch, repoSha:process.env.RESEARCH_SHA || execFileSync('git',['rev-parse','origin/main'],{cwd:repo,encoding:'utf8'}).trim(), node:process.version, providerCalls:0, mockBindingCalls:runs.length, mockUsageEvents:mockUsageEvents.map(([line])=>JSON.parse(line)), runs },null,2)+'\n';
writeFileSync(resolve(out, 'result.json'), receipt, 'utf8');
process.stdout.write(receipt);



