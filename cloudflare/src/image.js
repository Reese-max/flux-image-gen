// Image generation: NVIDIA FLUX call with transient retry, provider-response
// image extraction, and request validators. Faithful port of app/image_service.py
// (incl. the CONTENT_FILTERED guard).
import {
  IMAGE_FETCH_TIMEOUT_MS,
  IMAGE_MAX_ATTEMPTS,
  IMAGE_RETRY_BACKOFF_MS,
  MAX_PROVIDER_OUTPUT_BYTES,
  MAX_BATCH_COUNT,
  MAX_EDIT_IMAGES,
  MAX_EDIT_IMAGE_BYTES,
  MAX_SEED,
  MINIMAX_API_URL,
  MINIMAX_FETCH_TIMEOUT_MS,
  MODEL_ENDPOINTS,
  POLLINATIONS_BASE_URL,
  POLLINATIONS_FETCH_TIMEOUT_MS,
  PROVIDER_OUTPUT_TIMEOUT_MS,
  RETRYABLE_IMAGE_STATUS,
  SIZE_MAP,
  WORKERS_AI_EDIT_MODEL,
  WORKERS_AI_FETCH_TIMEOUT_MS,
  WORKERS_AI_FAST_MODEL,
  WORKERS_AI_SIZED_MODEL,
  sleep,
} from "./constants.js";
import { HttpError, readLimitedText } from "./http.js";

function withProviderAttempts(target, attempts) {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return target;
  Object.defineProperty(target, "providerAttempts", {
    value: Math.max(0, Math.round(Number(attempts) || 0)),
    configurable: true,
  });
  return target;
}

// NVIDIA may return HTTP 200 + a black placeholder with finishReason CONTENT_FILTERED.
function isContentFiltered(data) {
  const arts = data && data.artifacts;
  if (!Array.isArray(arts)) return false;
  return arts.some((a) => {
    const r = a && (a.finishReason || a.finish_reason);
    return typeof r === "string" && r.trim().toUpperCase() === "CONTENT_FILTERED";
  });
}

function looksLikeImageString(v) {
  if (typeof v !== "string") return false;
  if (v.startsWith("data:image/") || v.startsWith("http://") || v.startsWith("https://")) return true;
  const c = v.trim();
  if (c.length <= 80) return false;
  return /^[A-Za-z0-9+/=_-]+$/.test(c.slice(0, 120));
}

function isValidBase64(v) {
  if (typeof v !== "string") return false;
  const c = v.trim();
  return c.length > 0 && /^[A-Za-z0-9+/=\s]+$/.test(c);
}

function findImageCandidate(data) {
  if (typeof data === "string") return looksLikeImageString(data) ? data : null;
  if (Array.isArray(data)) {
    for (const it of data) {
      const f = findImageCandidate(it);
      if (f) return f;
    }
    return null;
  }
  if (!data || typeof data !== "object") return null;
  for (const k of ["base64", "b64_json"]) {
    if (typeof data[k] === "string" && isValidBase64(data[k])) return data[k];
  }
  for (const k of ["image", "url", "image_url"]) {
    if (typeof data[k] === "string" && looksLikeImageString(data[k])) return data[k];
  }
  for (const k of ["artifacts", "images", "data", "output"]) {
    const f = findImageCandidate(data[k]);
    if (f) return f;
  }
  return null;
}

// Sniff the image signature from base64 bytes; returns null when the bytes are
// not a known image signature (or fail to decode). Used to gate the provider's
// { image } fast path so a non-image token isn't wrapped into a broken data URL
// and reported as success (mirrors Python's strict base64.b64decode + sniff).
function detectImageMimeStrict(b64) {
  let bytes;
  try {
    const bin = atob(b64.slice(0, 16));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return null;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return "image/webp";
  return null;
}

// Sniff intrinsic pixel dimensions from an image header (PNG/GIF/JPEG). Returns
// { width, height } or null for formats we don't parse (fail open — CF handles).
// Used to enforce the FLUX.2 klein <512x512 input contract server-side, matching
// the Python backend's _resize_for_edit (the Worker runtime has no image lib).
function readImageDimensions(u8) {
  if (!u8 || u8.length < 24) return null;
  // PNG: 8-byte signature, then IHDR with width@16 / height@20 (big-endian).
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
    const width = (u8[16] << 24) | (u8[17] << 16) | (u8[18] << 8) | u8[19];
    const height = (u8[20] << 24) | (u8[21] << 16) | (u8[22] << 8) | u8[23];
    return { width: width >>> 0, height: height >>> 0 };
  }
  // GIF: 'GIF8', then width@6 / height@8 (little-endian).
  if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) {
    return { width: u8[6] | (u8[7] << 8), height: u8[8] | (u8[9] << 8) };
  }
  // JPEG: FFD8, then walk marker segments to the SOF frame header.
  if (u8[0] === 0xff && u8[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < u8.length) {
      if (u8[offset] !== 0xff) { offset++; continue; }
      const marker = u8[offset + 1];
      // SOF0..SOF15 carry the frame size, except DHT(C4)/JPG(C8)/DAC(CC) and RSTn/SOI/EOI.
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = (u8[offset + 5] << 8) | u8[offset + 6];
        const width = (u8[offset + 7] << 8) | u8[offset + 8];
        return { width, height };
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segmentLength = (u8[offset + 2] << 8) | u8[offset + 3];
      if (segmentLength < 2) return null;
      offset += 2 + segmentLength;
    }
  }
  return null;
}

function decodeBase64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function inspectGeneratedImage(image, expectedWidth, expectedHeight) {
  const issues = [];
  let score = 100;
  const result = {
    checked: false,
    mime: null,
    byteSize: null,
    width: null,
    height: null,
    expectedWidth,
    expectedHeight,
    issues,
    visualQualityScore: score,
  };
  if (typeof image !== "string" || !image) {
    issues.push("圖片資料為空");
    result.visualQualityScore = 0;
    return result;
  }
  if (image.startsWith("http://") || image.startsWith("https://")) {
    issues.push("遠端圖片 URL 未做內嵌品質檢查");
    result.visualQualityScore = 82;
    return result;
  }
  const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!match) {
    issues.push("圖片格式不是可檢查的 data URL");
    result.visualQualityScore = 45;
    return result;
  }
  result.checked = true;
  result.mime = match[1];
  let bytes;
  try {
    bytes = decodeBase64ToBytes(match[2]);
  } catch {
    issues.push("圖片 base64 無法解碼");
    result.visualQualityScore = 20;
    return result;
  }
  result.byteSize = bytes.length;
  if (bytes.length < 256) {
    issues.push("圖片資料過小，可能是損壞或佔位圖");
    score -= 35;
  }
  const dims = readImageDimensions(bytes);
  if (dims) {
    result.width = dims.width;
    result.height = dims.height;
    if (dims.width !== expectedWidth || dims.height !== expectedHeight) {
      issues.push(`圖片實際尺寸 ${dims.width}×${dims.height} 與要求 ${expectedWidth}×${expectedHeight} 不一致`);
      score -= 18;
    }
  } else {
    issues.push("無法讀取圖片實際尺寸");
    score -= 15;
  }
  result.visualQualityScore = Math.max(0, Math.min(100, score));
  return result;
}

function extractImage(data, providerLabel = "NVIDIA") {
  const candidate = findImageCandidate(data);
  if (!candidate) throw new HttpError(`${providerLabel} 回應中找不到圖片資料`, 502, "bad_provider_response");
  if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
    return candidate;
  }
  if (candidate.startsWith("data:image/")) {
    const match = candidate.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
    if (!match || !detectImageMimeStrict(match[1])) {
      throw new HttpError(`${providerLabel} 回應的圖片資料不是有效的圖片`, 502, "bad_provider_response");
    }
    return candidate;
  }
  const mime = detectImageMimeStrict(candidate);
  if (!mime) {
    throw new HttpError(`${providerLabel} 回應的圖片資料不是有效的圖片`, 502, "bad_provider_response");
  }
  return `data:${mime};base64,` + candidate;
}

function sniffImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
      && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

async function resolveProviderOutput(image, providerEndpoint) {
  if (!image.startsWith("http://") && !image.startsWith("https://")) {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(image);
    if (!match) throw new HttpError("Provider 圖片格式不受支援", 502, "bad_provider_response");
    const encoded = match[2].replace(/\s+/g, "");
    const validBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2,3}={0,2})?$/.test(encoded);
    if (!validBase64 || encoded.length > 4 * Math.ceil(MAX_PROVIDER_OUTPUT_BYTES / 3)
        || detectImageMimeStrict(encoded) !== match[1].toLowerCase()) {
      throw new HttpError("Provider 圖片資料格式不正確或超出限制", 502, "bad_provider_response");
    }
    return image;
  }

  let url;
  try {
    const target = new URL(image);
    const source = new URL(providerEndpoint);
    if (target.protocol !== "https:" || source.protocol !== "https:" || target.username || target.password
        || source.username || source.password || target.origin !== source.origin) {
      throw new Error("provider output origin is not allowed");
    }
    url = target.href;
  } catch {
    throw new HttpError("Provider 回傳的圖片網址不受支援", 502, "bad_provider_response");
  }

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Accept: "image/gif,image/jpeg,image/png,image/webp", "Accept-Encoding": "identity" },
      redirect: "error",
      signal: AbortSignal.timeout(PROVIDER_OUTPUT_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError("Provider 圖片資料無法讀取", 502, "bad_provider_response");
  }

  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  const contentLength = response.headers.get("content-length");
  if (!response.ok || !allowedTypes.has(contentType)
      || (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_PROVIDER_OUTPUT_BYTES))) {
    try { if (response.body) await response.body.cancel(); } catch { /* response was rejected before reading */ }
    throw new HttpError("Provider 圖片資料無效或超出限制", 502, "bad_provider_response");
  }

  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    throw new HttpError("Provider 圖片資料無效或超出限制", 502, "bad_provider_response");
  }
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_PROVIDER_OUTPUT_BYTES) {
        await reader.cancel();
        throw new Error("provider output exceeds the size limit");
      }
      chunks.push(part.value);
    }
  } catch {
    throw new HttpError("Provider 圖片資料無效或超出限制", 502, "bad_provider_response");
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (sniffImageMime(bytes) !== contentType) {
    throw new HttpError("Provider 圖片資料格式不正確", 502, "bad_provider_response");
  }
  return `data:${contentType};base64,` + bytesToBase64(bytes.buffer);
}

// Workers AI has no artifacts/finishReason on the error path; a flagged prompt
// surfaces as a thrown AiError whose message mentions the safety filter.
function isWorkersAiContentFilterError(e) {
  return /nsfw|content[ _-]?(safety|filter|moderat)|flagged/i.test(String((e && e.message) || e));
}

// workerd's binding error has no stable status shape, so accept the common
// carriers (status/statusCode props, a numeric code, or a bare "429" in the
// message). The keyless tier uses this to surface a real provider 429 as
// rate_limited instead of the generic 502 workers_ai_error.
function workersAiErrorStatus(e) {
  if (!e || typeof e !== "object") return null;
  const status = Number(e.status ?? e.statusCode ?? e.code);
  if (Number.isFinite(status) && status >= 400 && status < 600) return status;
  return /\b429\b/.test(String(e.message || "")) ? 429 : null;
}

function workersAiErrorRetryAfter(e) {
  if (!e || typeof e !== "object") return null;
  const raw =
    e.retry_after ??
    e.retryAfter ??
    (e.headers && typeof e.headers.get === "function" ? e.headers.get("retry-after") : null);
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? Math.max(1, parsed) : null;
}

function makeDemoImageDataUrl() {
  return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
}

export function getNvidiaApiKey(env) {
  return String((env && env.NVIDIA_API_KEY) || "").trim();
}

export function getMinimaxApiKey(env) {
  return String((env && env.MINIMAX_API_KEY) || "").trim();
}

// MiniMax requires width/height in 512..2048, divisible by 8. Scale up so the
// short side reaches 512, cap the long side at 2048, round to a multiple of 8,
// then clamp into range. Mirrors app/image_service.py::minimax_dimensions.
export function minimaxDimensions(width, height) {
  let factor = Math.max(1, 512 / Math.min(width, height));
  if (Math.max(width, height) * factor > 2048) factor = 2048 / Math.max(width, height);
  const mapSide = (v) => Math.min(2048, Math.max(512, Math.round((v * factor) / 8) * 8));
  return [mapSide(width), mapSide(height)];
}

export function validatePrompt(prompt) {
  const cleaned = String(prompt || "").split(/\s+/).filter(Boolean).join(" ");
  if (!cleaned) throw new HttpError("請先輸入描述文字", 400, "bad_request");
  if (cleaned.length > 10000) throw new HttpError("描述文字太長，請縮短到 10000 字以內", 400, "bad_request");
  return cleaned;
}

// Mirrors the FastAPI twin's dev-tier tuning bounds. NVIDIA flux.1-dev's
// measured limits (2026-07-21): steps >= 5, cfg_scale > 1 and <= 9.
export function validateSteps(steps) {
  if (steps === undefined || steps === null || steps === "") return null;
  if (typeof steps !== "number" || !Number.isInteger(steps) || steps < 5 || steps > 50) {
    throw new HttpError("steps 必須是 5 到 50 之間的整數", 400, "bad_request");
  }
  return steps;
}

export function validateCfgScale(cfgScale) {
  if (cfgScale === undefined || cfgScale === null || cfgScale === "") return null;
  if (typeof cfgScale !== "number" || !Number.isFinite(cfgScale) || cfgScale < 1.5 || cfgScale > 9) {
    throw new HttpError("cfg_scale 必須介於 1.5 到 9", 400, "bad_request");
  }
  return cfgScale;
}

export function validateSeed(seed) {
  if (seed === undefined || seed === null || seed === "") return 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new HttpError("seed 必須是 0 到 2147483647 之間的整數", 400, "bad_request");
  }
  return seed;
}

export function validateBatchCount(count) {
  if (count === undefined || count === null) return 1;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_BATCH_COUNT) {
    throw new HttpError(`count 必須是 1 到 ${MAX_BATCH_COUNT} 之間的整數`, 400, "bad_request");
  }
  return count;
}

export function validateCustomDimension(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 256 || n > 1920 || n % 64 !== 0) {
    throw new HttpError("自訂尺寸寬高必須是 256 到 1920 之間，且為 64 的倍數", 400, "bad_request");
  }
  return n;
}

export function randomImageSeed() {
  return Math.floor(Math.random() * MAX_SEED) + 1;
}

// One AI.run attempt. AI.run cannot be cancelled, so callers must not replay it.
function runWorkersAiOnce(env, { prompt, width, height, seed }) {
  // FLUX.1 schnell's documented Workers AI input is JSON. It is only used for
  // the UI's default 1024px square preset, whose output size matches its default.
  if (width === 1024 && height === 1024) {
    return env.AI.run(WORKERS_AI_FAST_MODEL, { prompt, seed, steps: 4 });
  }

  // klein takes multipart form input even for a text-only prompt and preserves
  // all existing landscape, portrait, wallpaper, and custom-size behaviour.
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", String(width));
  form.append("height", String(height));
  form.append("seed", String(seed));
  const formResponse = new Response(form);
  return env.AI.run(WORKERS_AI_SIZED_MODEL, {
    multipart: {
      body: formResponse.body,
      contentType: formResponse.headers.get("content-type"),
    },
  });
}

// The fast tier uses Cloudflare Workers AI: its default square output is
// FLUX.1 schnell, while non-square requests use FLUX.2 klein for dimensions.
// Kept behind an env.AI check so tests and AI-less deploys fall back to NVIDIA.
// The wait is bounded for the client, but the uncancellable provider run is never retried.
async function generateWithWorkersAi(env, { prompt, model, width, height, seed }) {
  // UI contract: seed 0 (or blank) means "random variation". klein treats every
  // seed literally, so 0 would pin the output; substitute a real random seed
  // and return it for reproducibility.
  const effectiveSeed = seed === 0 ? randomImageSeed() : seed;

  // AI.run cannot be cancelled. Retrying or crossing providers after it starts
  // can bill twice while the timed-out run keeps executing, so one request gets
  // exactly one Workers AI run.
  let data;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("workers ai timeout"), { name: "TimeoutError" })),
      WORKERS_AI_FETCH_TIMEOUT_MS
    );
  });
  try {
    const run = runWorkersAiOnce(env, { prompt, width, height, seed: effectiveSeed });
    run.catch(() => {}); // the loser of the race must not become an unhandled rejection
    data = await Promise.race([run, timeout]);
  } catch (e) {
    console.error("Workers AI 生圖失敗（attempt 1/1）", e);
    if (isWorkersAiContentFilterError(e)) {
      throw new HttpError("此描述觸發 Workers AI 內容安全過濾，無法生成圖片，請換個描述再試", 422, "content_filtered");
    }
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new HttpError("Workers AI 產圖逾時，請稍後再試", 504, "timeout");
    }
    const wrapped = new HttpError("Workers AI 生圖失敗，請稍後再試", 502, "workers_ai_error");
    // Preserve the provider's own status and retry hint on the wrapped error so
    // the keyless tier can surface a real 429 as rate_limited. The keyed
    // fallback chain ignores these fields and keeps its existing behaviour.
    const providerStatus = workersAiErrorStatus(e);
    if (providerStatus != null) wrapped.providerStatus = providerStatus;
    const providerRetryAfter = workersAiErrorRetryAfter(e);
    if (providerRetryAfter != null) wrapped.providerRetryAfter = providerRetryAfter;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }

  if (isContentFiltered(data)) {
    throw new HttpError("此描述觸發 Workers AI 內容安全過濾，無法生成圖片，請換個描述再試", 422, "content_filtered");
  }
  // Documented binding shape is { image: "<base64>" }; short images fail the
  // shared length heuristic, so keep this direct path before extractImage.
  const direct = data && typeof data.image === "string" ? data.image.trim() : "";
  const directMime = direct && isValidBase64(direct) ? detectImageMimeStrict(direct) : null;
  const image = await resolveProviderOutput(directMime ? `data:${directMime};base64,` + direct : extractImage(data, "Workers AI"),
    "https://api.cloudflare.com");
  return {
    image,
    provider: "workers-ai",
    model,
    width,
    height,
    seed: effectiveSeed,
    imageQuality: inspectGeneratedImage(image, width, height),
    providerProvenance: { model_id: width === 1024 && height === 1024 ? WORKERS_AI_FAST_MODEL : WORKERS_AI_SIZED_MODEL,
      steps: width === 1024 && height === 1024 ? 4 : null, cfg_scale: null },
  };
}

// Encode a (possibly large) image buffer to base64 without spreading the whole
// byte array into a single call (that overflows the call stack). Chunk it.
function bytesToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Third tier: keyless Pollinations flux endpoint returns raw image bytes. Only
// reached after NVIDIA and Workers AI both fail on infrastructure — see
// generateOneImage. Never carries a content filter, so callers must gate it on
// shouldFallbackToWorkersAi (5xx/timeout) exactly like the Workers AI hop.
async function generateWithPollinations({ prompt, width, height, seed }) {
  const effectiveSeed = seed === 0 ? randomImageSeed() : seed;
  const url =
    `${POLLINATIONS_BASE_URL}/${encodeURIComponent(prompt)}` +
    `?width=${width}&height=${height}&seed=${effectiveSeed}&model=flux&nologo=true`;
  let resp;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(POLLINATIONS_FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw e && (e.name === "TimeoutError" || e.name === "AbortError")
      ? new HttpError("Pollinations 產圖逾時，請稍後再試", 504, "timeout")
      : new HttpError("Pollinations 連線失敗，請稍後再試", 502, "pollinations_error");
  }
  if (!resp.ok) {
    throw new HttpError("Pollinations HTTP " + resp.status, resp.status, "pollinations_error");
  }
  const contentType = resp.headers.get("content-type") || "image/jpeg";
  const image = `data:${contentType};base64,` + bytesToBase64(await resp.arrayBuffer());
  return {
    image,
    provider: "pollinations",
    model: "flux",
    width,
    height,
    seed: effectiveSeed,
    imageQuality: inspectGeneratedImage(image, width, height),
    providerProvenance: { model_id: "flux", steps: null, cfg_scale: null },
  };
}

// MiniMax image-01: POSTs {model, prompt, width, height, response_format:"base64",
// n:1[, seed]} and returns base64 JPEG bytes in data.image_base64[0]. Success
// requires HTTP 200 AND base_resp.status_code === 0. Serves both speed tiers.
// Error mapping (base_resp.status_code, or the HTTP status when the body is not
// JSON): 1002/HTTP 429 -> rate_limited; 1026/1027 -> content_filtered;
// 1004/2049 -> provider_auth_failed; anything else / 5xx / timeout / non-image
// bytes -> minimax_error / bad_provider_response. Mirrors MiniMaxProvider in
// app/image_service.py. The key never appears in any error message.
async function generateWithMinimax(env, { prompt, model, width, height, seed }) {
  const key = getMinimaxApiKey(env);
  if (!key) throw new HttpError("缺少 MINIMAX_API_KEY", 503, "missing_api_key");
  const [mmWidth, mmHeight] = minimaxDimensions(width, height);
  const body = { model: "image-01", prompt, width: mmWidth, height: mmHeight, response_format: "base64", n: 1 };
  if (seed) body.seed = seed;

  let resp;
  try {
    resp = await fetch(MINIMAX_API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(MINIMAX_FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw e && (e.name === "TimeoutError" || e.name === "AbortError")
      ? new HttpError("MiniMax 產圖逾時，請稍後再試", 502, "minimax_error")
      : new HttpError("MiniMax 連線失敗，請稍後再試", 502, "minimax_error");
  }

  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  const baseCode =
    data && data.base_resp && typeof data.base_resp.status_code === "number"
      ? data.base_resp.status_code
      : null;

  if (resp.status === 429 || baseCode === 1002) {
    const ra = parseInt(resp.headers.get("retry-after") || "", 10);
    const err = new HttpError("叫用太頻繁，請稍後再試", 429, "rate_limited");
    if (!Number.isNaN(ra)) err.retry_after = Math.max(1, ra);
    throw err;
  }
  if (baseCode === 1026 || baseCode === 1027) {
    throw new HttpError("此描述觸發 MiniMax 內容安全過濾，無法生成圖片，請換個描述再試", 422, "content_filtered");
  }
  if (baseCode === 1004 || baseCode === 2049) {
    throw new HttpError("MiniMax 認證失敗，請檢查金鑰設定", 502, "provider_auth_failed");
  }
  if (!resp.ok || (baseCode !== null && baseCode !== 0)) {
    throw new HttpError("MiniMax 生圖失敗，請稍後再試", 502, "minimax_error");
  }
  if (!data) {
    throw new HttpError("MiniMax 回應不是有效 JSON", 502, "bad_provider_response");
  }

  const dataNode = data && typeof data.data === "object" && data.data !== null ? data.data : {};
  const list = Array.isArray(dataNode.image_base64) ? dataNode.image_base64 : [];
  const b64 = typeof list[0] === "string" ? list[0].trim() : "";
  const detected = b64 && isValidBase64(b64) ? detectImageMimeStrict(b64) : null;
  const mime = detected === "image/jpeg" || detected === "image/png" || detected === "image/webp" ? detected : null;
  if (!mime) {
    throw new HttpError("MiniMax 回應的圖片資料格式不正確", 502, "bad_provider_response");
  }
  const image = `data:${mime};base64,` + b64;
  return {
    image,
    provider: "minimax",
    model,
    width: mmWidth,
    height: mmHeight,
    seed,
    imageQuality: inspectGeneratedImage(image, mmWidth, mmHeight),
    providerProvenance: { model_id: "image-01", steps: null, cfg_scale: null },
  };
}

async function generateWithNvidia(env, { prompt, model, width, height, seed, steps, cfgScale }, { provider = "nvidia", maxAttempts = IMAGE_MAX_ATTEMPTS } = {}) {
  const key = getNvidiaApiKey(env);
  const base = (env.NVIDIA_BASE_URL || "https://ai.api.nvidia.com/v1/genai").replace(/\/+$/, "");
  const endpoint = `${base}/${MODEL_ENDPOINTS[model]}`;
  const body = { prompt, width, height, seed };
  if (model === "dev") {
    body.cfg_scale = cfgScale ?? 5;
    body.steps = steps ?? 30;
  }

  let resp = null;
  let lastError = null;
  let providerAttempts = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      providerAttempts += 1;
      resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      resp = null;
      lastError =
        e && (e.name === "TimeoutError" || e.name === "AbortError")
          ? new HttpError("NVIDIA 產圖逾時，請稍後再試", 504, "timeout")
          : new HttpError(`NVIDIA 連線失敗：${e}`, 502, "network_error");
    }
    if (resp && !RETRYABLE_IMAGE_STATUS.has(resp.status)) {
      break;
    }
    if (resp) {
      let msg;
      try {
        const d = await resp.json();
        msg = d.error || d.message || `NVIDIA HTTP ${resp.status}`;
      } catch {
        msg = `NVIDIA HTTP ${resp.status}`;
      }
      lastError = new HttpError(msg, resp.status, "nvidia_error");
    }
    if (attempt + 1 >= maxAttempts) {
      throw withProviderAttempts(lastError, providerAttempts);
    }
    await sleep(IMAGE_RETRY_BACKOFF_MS * (attempt + 1));
  }

  if (resp.status === 429) {
    const ra = parseInt(resp.headers.get("retry-after") || "", 10);
    const err = new HttpError("叫用太頻繁，請稍後再試", 429, "rate_limited");
    if (!Number.isNaN(ra)) err.retry_after = Math.max(1, ra);
    throw withProviderAttempts(err, providerAttempts);
  }
  if (resp.status >= 400) {
    // Read the body ONCE as text, then try JSON. resp.json() followed by another
    // body read throws "body already used" and turned NVIDIA errors into 1101s.
    let msg = `NVIDIA HTTP ${resp.status}`;
    let raw = "";
    try {
      raw = (await readLimitedText(resp, 600)).trim();
    } catch {
      // keep the generic message
    }
    if (raw) {
      try {
        const d = JSON.parse(raw);
        // detail can be a FastAPI-style array of {loc, msg} objects; plain
        // string interpolation would render "[object Object]".
        const detail = Array.isArray(d.detail)
          ? d.detail.map((item) => (item && item.msg ? `${(item.loc || []).slice(-1)[0] || ""} ${item.msg}`.trim() : String(item))).join("；")
          : d.detail;
        msg = d.error || d.message || (detail ? `NVIDIA HTTP ${resp.status}: ${detail}` : msg);
      } catch {
        msg = raw;
      }
    }
    throw withProviderAttempts(new HttpError(msg, resp.status, "nvidia_error"), providerAttempts);
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw withProviderAttempts(new HttpError("NVIDIA 回應格式不正確", 502, "bad_provider_response"), providerAttempts);
  }
  if (isContentFiltered(data)) {
    throw withProviderAttempts(
      new HttpError("此描述觸發 NVIDIA 內容安全過濾，無法生成圖片，請換個描述再試", 422, "content_filtered"),
      providerAttempts
    );
  }
  let image;
  try {
    image = await resolveProviderOutput(extractImage(data), base);
  } catch (error) {
    throw withProviderAttempts(error, providerAttempts);
  }
  return withProviderAttempts(
    { image, provider, model, width, height, seed, imageQuality: inspectGeneratedImage(image, width, height),
      providerProvenance: { model_id: MODEL_ENDPOINTS[model], steps: body.steps ?? null, cfg_scale: body.cfg_scale ?? null } },
    providerAttempts
  );
}

// Only provider-infrastructure failures (timeout / network / 5xx) are worth
// retrying on a different provider. Content filtering (422) and rate limits
// (429) are request-level: falling back would just fail again (Workers AI's
// filter is stricter), so those errors propagate unchanged.
function shouldFallbackToWorkersAi(error) {
  if (error && error.code === "bad_provider_response") return false;
  const status = error && typeof error.status === "number" ? error.status : 0;
  return status >= 500;
}

// NVIDIA circuit breaker: once an infra failure (5xx/timeout) is seen, mark the
// provider "down" for a cooldown so subsequent requests skip the ~60s dark-provider
// timeout and go straight to the fallback chain. Backed by the Workers Cache API,
// which auto-expires the entry per max-age (cooldown over = match returns
// undefined = half-open: the next request re-probes NVIDIA). Best-effort: any
// cache error (and the test runtime where `caches` is undefined) degrades to the
// circuit being closed, so behaviour and existing tests are unaffected.
const NVIDIA_CIRCUIT_COOLDOWN_S = 180;
const nvidiaCircuitKey = new Request("https://circuit.internal/nvidia-down");

async function isNvidiaCircuitOpen() {
  if (typeof caches === "undefined" || !caches.default) return false;
  try {
    const hit = await caches.default.match(nvidiaCircuitKey);
    return !!hit;
  } catch {
    return false;
  }
}

async function tripNvidiaCircuit() {
  if (typeof caches === "undefined" || !caches.default) return;
  try {
    await caches.default.put(
      nvidiaCircuitKey,
      new Response("down", { headers: { "Cache-Control": "max-age=" + NVIDIA_CIRCUIT_COOLDOWN_S } })
    );
  } catch {
    // best-effort: a failed trip just means the next request re-probes NVIDIA
  }
}

// The MiniMax -> Workers AI -> Pollinations tail of the fallback chain, shared by
// the normal provider-failed path and the circuit-open skip path. A MiniMax
// content filter (422) / rate limit (429) does NOT fall through. `minimaxFailed`
// skips the MiniMax hop when MiniMax itself was the provider that just failed.
async function generateWithFallbackChain(env, { prompt, model, width, height, seed }, { hasWorkersAi, pollinationsEnabled, minimaxFailed = false }) {
  if (getMinimaxApiKey(env) && !minimaxFailed) {
    try {
      return await generateWithMinimax(env, { prompt, model, width, height, seed });
    } catch (mmErr) {
      if (!shouldFallbackToWorkersAi(mmErr)) throw mmErr;
    }
  }
  if (hasWorkersAi) {
    try {
      return await generateWithWorkersAi(env, { prompt, model, width, height, seed });
    } catch (waErr) {
      if (pollinationsEnabled && shouldFallbackToWorkersAi(waErr)) {
        return await generateWithPollinations({ prompt, width, height, seed });
      }
      throw waErr;
    }
  }
  if (pollinationsEnabled) {
    return await generateWithPollinations({ prompt, width, height, seed });
  }
  throw new HttpError("目前沒有可用的生圖服務，請稍後再試", 503, "no_provider");
}

// Generate ONE image. Returns a plain result object, or throws HttpError on a
// provider/validation failure. Shared by /generate and /generate/batch.
export async function generateOneImage(env, { prompt, model, size, width, height, seed, steps, cfgScale }) {
  if (size === "custom") {
    width = validateCustomDimension(width);
    height = validateCustomDimension(height);
  } else {
    [width, height] = SIZE_MAP[size];
  }
  const hasWorkersAi = !!(env && env.AI && typeof env.AI.run === "function");
  // Third-tier Pollinations fallback (keyless). Gated by env flag; when on, a
  // dark NVIDIA/Workers AI provider fails over here on infrastructure errors only.
  const pollinationsEnabled =
    String((env && env.POLLINATIONS_FALLBACK_ENABLED) || "").trim().toLowerCase() === "true";
  const nvidiaKey = getNvidiaApiKey(env);
  const minimaxKey = getMinimaxApiKey(env);
  // Fast tier prefers NVIDIA (schnell maps to flux.1-dev below), then MiniMax (both
  // tiers), because the Workers AI models apply a stricter content filter; Workers AI
  // is the fallback for key-less deploys AND when NVIDIA is unavailable (see below).
  if (model === "schnell" && !nvidiaKey && !minimaxKey && hasWorkersAi) {
    try {
      return await generateWithWorkersAi(env, { prompt, model, width, height, seed });
    } catch (waErr) {
      // Keyless tier: the provider's own 429 surfaces as rate_limited so the
      // client can honour retry_after. The keyed chain intentionally keeps the
      // generic workers_ai_error wrap for the same provider failure.
      if (waErr && waErr.providerStatus === 429) {
        const rateLimited = new HttpError("叫用太頻繁，請稍後再試", 429, "rate_limited");
        if (waErr.providerRetryAfter != null) rateLimited.retry_after = waErr.providerRetryAfter;
        throw rateLimited;
      }
      // Workers AI infrastructure failure on the keyless path takes the same
      // fallback tail as the keyed chain: Pollinations when enabled.
      if (pollinationsEnabled && shouldFallbackToWorkersAi(waErr)) {
        return await generateWithPollinations({ prompt, width, height, seed });
      }
      throw waErr;
    }
  }
  if (!nvidiaKey && !minimaxKey) {
    const image = makeDemoImageDataUrl();
    return { image, provider: "demo", model, width, height, seed, imageQuality: inspectGeneratedImage(image, width, height),
      providerProvenance: { model_id: "demo", steps: null, cfg_scale: null } };
  }
  // No NVIDIA key: MiniMax is the primary provider for BOTH tiers. Infra
  // failures move down the chain to Workers AI -> Pollinations; rate_limited /
  // content_filtered propagate unchanged.
  if (!nvidiaKey) {
    const minimaxHasFallback = hasWorkersAi || pollinationsEnabled;
    try {
      return await generateWithMinimax(env, { prompt, model, width, height, seed });
    } catch (error) {
      if (!shouldFallbackToWorkersAi(error) || !minimaxHasFallback) throw error;
      return await generateWithFallbackChain(
        env,
        { prompt, model, width, height, seed },
        { hasWorkersAi, pollinationsEnabled, minimaxFailed: true }
      );
    }
  }
  const hasFallback = hasWorkersAi || pollinationsEnabled || Boolean(minimaxKey);
  // Circuit open + a fallback available: skip NVIDIA entirely (no ~60s dark-provider
  // timeout) and serve straight from the fallback chain. Without a fallback, skipping
  // would just fail, so keep hitting NVIDIA. Only infra failures (5xx/timeout) ever
  // trip the circuit — content_filtered (422) / rate_limited (429) never do.
  if (hasFallback && (await isNvidiaCircuitOpen())) {
    return await generateWithFallbackChain(env, { prompt, model, width, height, seed }, { hasWorkersAi, pollinationsEnabled });
  }
  const nvidiaModel = model === "schnell" ? "dev" : model;
  try {
    // When any fallback exists (Workers AI or Pollinations), one NVIDIA attempt is
    // enough: a dark provider (accepts the connection but never responds) then
    // costs ~60s instead of 120s before the fallback takes over.
    return await generateWithNvidia(
      env,
      { prompt, model: nvidiaModel, width, height, seed, steps, cfgScale },
      { maxAttempts: hasFallback ? 1 : IMAGE_MAX_ATTEMPTS }
    );
  } catch (error) {
    // content_filtered (422) / rate_limited (429) propagate untouched — never
    // fall back, never trip the circuit.
    if (!shouldFallbackToWorkersAi(error)) throw error;
    if (hasFallback) {
      // Infra failure with a fallback available: open the circuit so the next
      // requests skip NVIDIA during the cooldown, then serve this one via fallback.
      await tripNvidiaCircuit();
      return await generateWithFallbackChain(env, { prompt, model, width, height, seed }, { hasWorkersAi, pollinationsEnabled });
    }
    throw error;
  }
}

export function validateEditImages(images) {
  if (!Array.isArray(images) || images.length < 1 || images.length > MAX_EDIT_IMAGES) {
    throw new HttpError(`請上傳 1 到 ${MAX_EDIT_IMAGES} 張圖片`, 400, "bad_request");
  }
  for (const img of images) {
    if (!img || typeof img.size !== "number" || img.size <= 0) {
      throw new HttpError("上傳的圖片是空的或格式錯誤", 400, "bad_request");
    }
    if (img.size > MAX_EDIT_IMAGE_BYTES) {
      throw new HttpError(`單張圖片不可超過 ${Math.floor(MAX_EDIT_IMAGE_BYTES / (1024 * 1024))}MB`, 400, "bad_request");
    }
  }
  return images;
}

// AI 改圖：把 1-4 張使用者上傳圖 + 文字指令送到 Workers AI FLUX.2 klein
// (multipart input_image_0..3)。前端已把每張縮到 < 512x512。回 { image: base64 }。
export async function editImage(env, { prompt, images }) {
  if (!env || !env.AI || typeof env.AI.run !== "function") {
    throw new HttpError("AI 改圖尚未啟用（缺少 Workers AI 綁定）", 503, "missing_api_key");
  }
  validateEditImages(images);

  // Enforce the FLUX.2 klein <512x512 input contract server-side (parity with the
  // Python backend's _resize_for_edit), so a non-browser caller that skipped the
  // client-side canvas resize can't relay oversized images. Unknown formats fail
  // open (CF handles them). Checked once, before the provider call.
  for (const blob of images) {
    const dims = readImageDimensions(new Uint8Array(await blob.arrayBuffer()));
    if (dims && (dims.width >= 512 || dims.height >= 512)) {
      throw new HttpError("單張圖片尺寸須小於 512x512，請先縮圖再上傳", 400, "bad_request");
    }
  }

  let data;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("workers ai timeout"), { name: "TimeoutError" })),
      IMAGE_FETCH_TIMEOUT_MS
    );
  });
  try {
    const form = new FormData();
    form.append("prompt", prompt);
    images.forEach((blob, i) => form.append(`input_image_${i}`, blob, `input_image_${i}.png`));
    const formResponse = new Response(form);
    const run = env.AI.run(WORKERS_AI_EDIT_MODEL, {
      multipart: { body: formResponse.body, contentType: formResponse.headers.get("content-type") },
    });
    run.catch(() => {}); // the loser of the race must not become an unhandled rejection
    data = await Promise.race([run, timeout]);
  } catch (e) {
    console.error("Workers AI 改圖失敗（attempt 1/1）", e);
    if (isWorkersAiContentFilterError(e)) {
      throw new HttpError("此描述或圖片觸發 Workers AI 內容安全過濾，請換個描述或圖片再試", 422, "content_filtered");
    }
    throw e && (e.name === "TimeoutError" || e.name === "AbortError")
      ? new HttpError("AI 改圖逾時，請稍後再試", 504, "timeout")
      : new HttpError("AI 改圖失敗，請稍後再試", 502, "workers_ai_error");
  } finally {
    clearTimeout(timer);
  }

  const direct = data && typeof data.image === "string" ? data.image.trim() : "";
  const directMime = direct && isValidBase64(direct) ? detectImageMimeStrict(direct) : null;
  const image = await resolveProviderOutput(directMime ? `data:${directMime};base64,` + direct : extractImage(data, "Workers AI"),
    "https://api.cloudflare.com");
  return { image, provider: "workers-ai", model: WORKERS_AI_EDIT_MODEL, image_count: images.length,
    providerProvenance: { model_id: WORKERS_AI_EDIT_MODEL, steps: null, cfg_scale: null } };
}
