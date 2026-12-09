/* ─────────────────────────────────────────────────────────────
   providers.js — 이미지 편집 API 어댑터
   ------------------------------------------------------------------
   계약:  editImage({ provider, model, apiKey, image:{bytes, mime}, prompt, options })
          → { b64, mime, model, provider, ms }
   모든 어댑터는 fetch() 로만 동작하며 Workers 런타임에서 그대로 실행된다.
   실패 시 ProviderError(code, message, status) 를 던진다.
   ───────────────────────────────────────────────────────────── */

export class ProviderError extends Error {
  constructor(code, message, status = 502, detail = '') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

const TIMEOUT_MS = 55_000;

function timeout(ms = TIMEOUT_MS) {
  // Workers/최신 브라우저 모두 AbortSignal.timeout 지원
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function readErr(res) {
  let body = '';
  try {
    body = (await res.text()).slice(0, 600);
  } catch (_) {}
  return body;
}

function b64FromBytes(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

async function bytesFromUrl(url) {
  const r = await fetch(url, { signal: timeout() });
  if (!r.ok) throw new ProviderError('download_failed', `결과 이미지 내려받기 실패 (HTTP ${r.status})`, 502, await readErr(r));
  const buf = new Uint8Array(await r.arrayBuffer());
  const mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
  return { b64: b64FromBytes(buf), mime };
}

function stripDataUrl(s) {
  if (typeof s !== 'string') return null;
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(s);
  if (m) return { mime: m[1], b64: m[2] };
  return null;
}

/** 임의 JSON에서 이미지(base64) 블록을 재귀적으로 찾는다.
 *  제공자 응답 스키마가 버전에 따라 달라져도 동작하도록 방어적으로 작성. */
export function findImageBlock(node, depth = 0) {
  if (!node || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = findImageBlock(v, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== 'object') return null;

  // Google: { inline_data | inlineData: { mime_type|mimeType, data } }
  const inline = node.inline_data || node.inlineData;
  if (inline && typeof inline.data === 'string' && inline.data.length > 256) {
    return { b64: inline.data, mime: inline.mime_type || inline.mimeType || 'image/png' };
  }
  // { type:'image', data:'...', mime_type:'image/png' }
  if (typeof node.data === 'string' && node.data.length > 256 &&
      typeof (node.mime_type || node.mimeType) === 'string' &&
      String(node.mime_type || node.mimeType).startsWith('image/')) {
    return { b64: node.data, mime: node.mime_type || node.mimeType };
  }
  // OpenAI: { b64_json }
  if (typeof node.b64_json === 'string' && node.b64_json.length > 256) {
    return { b64: node.b64_json, mime: 'image/png' };
  }
  // data URL 문자열
  if (typeof node.url === 'string') {
    const d = stripDataUrl(node.url);
    if (d) return d;
  }

  for (const k of Object.keys(node)) {
    const hit = findImageBlock(node[k], depth + 1);
    if (hit) return hit;
  }
  return null;
}

/* ── Google Gemini ──────────────────────────────────────────── */

async function geminiEdit({ model, apiKey, image, prompt, options = {} }) {
  const style = options.apiStyle || 'interactions';
  const b64 = image.b64 || b64FromBytes(image.bytes);
  const size = options.imageSize || '1K';
  const aspect = options.aspectRatio || '1:1';

  if (style === 'generateContent') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: timeout(),
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: image.mime, data: b64 } }] }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { aspectRatio: aspect, imageSize: size }
        }
      })
    });
    if (!res.ok) throw new ProviderError('provider_error', `Gemini 오류 (HTTP ${res.status})`, 502, await readErr(res));
    const json = await res.json();
    const hit = findImageBlock(json);
    if (!hit) throw new ProviderError('no_image', 'Gemini 응답에 이미지가 없습니다', 502, JSON.stringify(json).slice(0, 400));
    return hit;
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/interactions?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: timeout(),
    body: JSON.stringify({
      model,
      input: [
        { type: 'text', text: prompt },
        { type: 'image', data: b64, mime_type: image.mime }
      ],
      response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: aspect, image_size: size }
    })
  });
  if (!res.ok) throw new ProviderError('provider_error', `Gemini 오류 (HTTP ${res.status})`, 502, await readErr(res));
  const json = await res.json();
  const hit = findImageBlock(json);
  if (!hit) throw new ProviderError('no_image', 'Gemini 응답에 이미지가 없습니다', 502, JSON.stringify(json).slice(0, 400));
  return hit;
}

/* ── OpenAI Images /edits ───────────────────────────────────── */

async function openaiEdit({ model, apiKey, image, prompt, options = {} }) {
  const send = async (withFormat) => {
    const form = new FormData();
    form.append('model', model);
    form.append('image', new Blob([image.bytes], { type: image.mime }), 'face.jpg');
    form.append('prompt', prompt);
    form.append('n', '1');
    form.append('size', options.size || '1024x1024');
    if (options.quality) form.append('quality', options.quality);
    if (withFormat) form.append('output_format', 'jpeg');
    return fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: timeout()
    });
  };

  let res = await send(true);
  if (res.status === 400) {
    const body = await res.text();
    // output_format 미지원/파라미터 오류면 한 번만 빼고 재시도
    if (/output_format|unknown_parameter|unsupported/i.test(body)) {
      res = await send(false);
    } else {
      throw new ProviderError('provider_error', `OpenAI 오류 (HTTP 400)`, 502, body.slice(0, 600));
    }
  }
  if (!res.ok) throw new ProviderError('provider_error', `OpenAI 오류 (HTTP ${res.status})`, 502, await readErr(res));

  const json = await res.json();
  const item = json && json.data && json.data[0];
  if (item && typeof item.b64_json === 'string') return { b64: item.b64_json, mime: 'image/png' };
  if (item && typeof item.url === 'string') return await bytesFromUrl(item.url);
  const hit = findImageBlock(json);
  if (!hit) throw new ProviderError('no_image', 'OpenAI 응답에 이미지가 없습니다', 502, JSON.stringify(json).slice(0, 400));
  return hit;
}

/* ── fal.ai (동기 엔드포인트 fal.run) ───────────────────────── */

async function falEdit({ model, apiKey, image, prompt, options = {} }) {
  const dataUrl = `data:${image.mime};base64,${image.b64 || b64FromBytes(image.bytes)}`;
  const base = {
    prompt,
    num_images: 1,
    output_format: 'jpeg',
    resolution: options.imageSize || '1K',
    aspect_ratio: options.aspectRatio || '1:1'
  };

  const call = async (payload) => fetch(`https://fal.run/${model}`, {
    method: 'POST',
    headers: { Authorization: `Key ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: timeout()
  });

  let res = await call({ ...base, image_urls: [dataUrl] });
  if (res.status === 422) {
    const body = await res.text();
    // 스키마 차이 방어: 단일 이미지 필드명으로 재시도
    if (/image_urls|image_url/i.test(body)) {
      res = await call({ ...base, image_url: dataUrl });
    } else {
      throw new ProviderError('provider_error', 'fal 오류 (HTTP 422)', 502, body.slice(0, 600));
    }
  }
  if (!res.ok) throw new ProviderError('provider_error', `fal 오류 (HTTP ${res.status})`, 502, await readErr(res));

  const json = await res.json();
  const url = json && json.images && json.images[0] && (json.images[0].url || json.images[0]);
  if (typeof url === 'string') return await bytesFromUrl(url);
  const hit = findImageBlock(json);
  if (!hit) throw new ProviderError('no_image', 'fal 응답에 이미지가 없습니다', 502, JSON.stringify(json).slice(0, 400));
  return hit;
}

/* ── Replicate ─────────────────────────────────────────────── */

async function replicateEdit({ model, apiKey, image, prompt, options = {} }) {
  const dataUrl = `data:${image.mime};base64,${image.b64 || b64FromBytes(image.bytes)}`;
  const res = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      Prefer: 'wait=60'
    },
    signal: timeout(),
    body: JSON.stringify({
      input: {
        prompt,
        image_input: [dataUrl],
        resolution: options.imageSize || '1K',
        aspect_ratio: 'match_input_image',
        output_format: 'jpg'
      }
    })
  });
  if (!res.ok) throw new ProviderError('provider_error', `Replicate 오류 (HTTP ${res.status})`, 502, await readErr(res));
  const json = await res.json();
  const out = Array.isArray(json.output) ? json.output[0] : json.output;
  if (typeof out === 'string') return await bytesFromUrl(out);
  const hit = findImageBlock(json);
  if (!hit) throw new ProviderError('no_image', 'Replicate 응답에 이미지가 없습니다', 502, JSON.stringify(json).slice(0, 400));
  return hit;
}

/* ── 공개 진입점 ────────────────────────────────────────────── */

const ADAPTERS = {
  gemini: geminiEdit,
  openai: openaiEdit,
  fal: falEdit,
  replicate: replicateEdit
};

export async function editImage({ provider, model, apiKey, image, prompt, options }) {
  const fn = ADAPTERS[provider];
  if (!fn) throw new ProviderError('bad_provider', `지원하지 않는 provider: ${provider}`, 400);
  if (!apiKey) throw new ProviderError('no_key', 'API 키가 설정되지 않았습니다', 500);
  const t0 = Date.now();
  const hit = await fn({ model, apiKey, image, prompt, options });
  return { ...hit, provider, model, ms: Date.now() - t0 };
}

/** 공식 가격표 기반 1장당 USD (2026-12-09 확인값). env PRICE_PER_IMAGE_USD 로 덮어쓸 수 있다. */
export const PRICE_USD = {
  'gemini:gemini-nano-banana-3': 0.0336,
  'gemini:gemini-nano-banana-2.1': 0.0336,
  'gemini:gemini-3.1-flash-lite-image': 0.0336,
  'gemini:gemini-3.1-flash-image': 0.067,
  'gemini:gemini-3-pro-image': 0.134,
  'gemini:gemini-2.5-flash-image': 0.039,
  'openai:gpt-image-2': 0.053, // medium, 1024x1024
  'fal:fal-ai/nano-banana-2/edit': 0.08,
  'fal:fal-ai/nano-banana-pro/edit': 0.15,
  'fal:fal-ai/nano-banana/edit': 0.0398,
  'fal:fal-ai/flux-pro/kontext': 0.04,
  'fal:openai/gpt-image-2/edit': 0.061,
  'replicate:google/nano-banana-2': 0.067
};

export function priceOf(provider, model) {
  return PRICE_USD[`${provider}:${model}`] ?? 0.067;
}
