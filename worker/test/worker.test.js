/* face-quote AI 워커 테스트 — Deno (실행: deno test --allow-net= --allow-env)
   외부 네트워크 없이 fetch 를 모킹해서 라우팅·검증·쿼터·어댑터를 실제 코드로 확인한다. */

import { buildPrompt, normalizeTreatments, TREATMENT_KEYS } from '../src/prompt.js';
import { findImageBlock, editImage, priceOf, ProviderError } from '../src/providers.js';
import { Quota, dayKeyDubai, nextResetIso, hashIp } from '../src/quota.js';
import worker, { snapAspect, imageDims, resolveAspect } from '../src/index.js';
import { analyzeImage, normalizeAnalysis, buildAnalyzePrompt, AnalyzeError, AREA_KEYS } from '../src/vision.js';
import { sanitizeText, sanitizeDeep, findBanned } from '../src/legal.js';

/* ── 아주 작은 assert ───────────────────────────────────────── */
let passed = 0;
const fails = [];
function ok(cond, msg) {
  if (cond) { passed++; return; }
  fails.push(msg);
  throw new Error('ASSERT: ' + msg);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${e.message}`);
    fails.push(name);
  }
}

/* ── 가짜 이미지 바이트 ─────────────────────────────────────── */
const raw = new Uint8Array(400);
for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) % 256;
let bin = '';
for (const b of raw) bin += String.fromCharCode(b);
const IMG_B64 = btoa(bin);
const IMG_DATAURL = `data:image/jpeg;base64,${IMG_B64}`;

/* ── 1. 프롬프트 빌더 ───────────────────────────────────────── */
console.log('\n[prompt.js]');
await test('선택한 시술만 프롬프트에 들어간다', () => {
  const p = buildPrompt({ treatments: ['eye_fat', 'botox3'] });
  ok(/under-eye/i.test(p), '눈밑 지시 포함');
  ok(/forehead/i.test(p), '이마 지시 포함');
  ok(!/nasolabial/i.test(p), '선택 안 한 팔자 지시는 없어야 함');
  ok(/same face, same bone structure/i.test(p), '신원 유지 규칙 포함');
  ok(/no text, no logo, no watermark/i.test(p), '출력 금지 규칙 포함');
});

await test('중복 제거·미지원 키 무시·최대 5개', () => {
  eq(normalizeTreatments(['eye_fat', 'eye_fat', 'bogus', 'pico'], 5), ['eye_fat', 'pico'], '정규화');
  eq(normalizeTreatments(TREATMENT_KEYS, 5).length, 5, '최대 5개');
  eq(normalizeTreatments([]), [], '빈 배열');
  eq(normalizeTreatments(null), [], 'null');
});

await test('상충 조합 규칙이 추가된다', () => {
  const p = buildPrompt({ treatments: ['eye_fat', 'eye_filler'] });
  ok(/reduce the fat-pad bulge first/i.test(p), '눈밑 상충 규칙');
});

await test('강도 3단계 문구가 다르다', () => {
  const a = buildPrompt({ treatments: ['pico'], intensity: 'subtle' });
  const b = buildPrompt({ treatments: ['pico'], intensity: 'strong' });
  ok(a !== b, '문구 차이');
  ok(/20-25%/.test(a) && /80-95%/.test(b), '수치 포함');
  ok(/obvious at a glance/i.test(b), 'strong 은 1초 식별 요구');
  ok(/one second/i.test(b), '한눈에');
});

await test('기본 강도는 strong', () => {
  const p = buildPrompt({ treatments: ['eye_fat'] });
  ok(/80-95%/.test(p), 'intensity 생략 시 strong');
});

await test('신원 고정 항목이 모두 들어간다', () => {
  const p = buildPrompt({ treatments: ['ulthera'] });
  for (const re of [/Eyebrows/i, /Nose:/i, /Lips:/i, /Facial hair/i, /Hair:/i, /head angle/i, /same bone structure/i, /same clothing/i]) {
    ok(re.test(p), `항목 누락: ${re}`);
  }
});

await test('비율이 프롬프트에 반영된다', () => {
  const p = buildPrompt({ treatments: ['pico'], aspectRatio: '3:4' });
  ok(/Output aspect ratio: 3:4/.test(p), '3:4');
  ok(/do not zoom, crop, re-frame, mirror/i.test(p), '구도 고정 지시');
});

await test('시술 0개면 예외', () => {
  let threw = false;
  try { buildPrompt({ treatments: [] }); } catch (_) { threw = true; }
  ok(threw, 'no_treatments 예외');
});

await test('리프팅 시술이면 윤곽 변화 블록이 들어간다', () => {
  const p = buildPrompt({ treatments: ['ulthera', 'inmode'] });
  ok(/LOWER-FACE LIFT/.test(p), '리프팅 블록');
  ok(/narrower/.test(p) && /double-chin|under the chin/.test(p), '윤곽·이중턱 지시');
  ok(/MEASURABLE MINIMUM/.test(p), '최소 변화 체크리스트');
  ok(/submental: the fullness under the chin/.test(p), '인모드 최소 변화');
  const q = buildPrompt({ treatments: ['pico'] });
  ok(!/LOWER-FACE LIFT/.test(q), '리프팅 아닌 시술에는 없음');
  ok(/tone: redness and scattered spots cleared/.test(q), '피코 최소 변화');
});

await test('14종 모두 고유 효과 문구를 가진다', () => {
  for (const k of TREATMENT_KEYS) {
    const p = buildPrompt({ treatments: [k] });
    ok(new RegExp('^1\\. ' + k.replace('_', ' ') + ' — area:', 'm').test(p), '항목 누락: ' + k);
    ok(/MEASURABLE MINIMUM[\s\S]*\n- /.test(p), '최소 변화 누락: ' + k);
  }
});

/* ── 2. 응답 파서 ───────────────────────────────────────────── */
console.log('\n[providers.js]');
await test('Gemini 응답에서 이미지 추출 (inline_data)', () => {
  const hit = findImageBlock({ steps: [{ content: [{ type: 'image', inline_data: { mime_type: 'image/png', data: IMG_B64 } }] }] });
  eq(hit && hit.mime, 'image/png', 'mime');
  eq(hit.b64, IMG_B64, 'data');
});

await test('Gemini 응답에서 이미지 추출 (type:image + data)', () => {
  const hit = findImageBlock({ steps: [{ content: [{ type: 'image', data: IMG_B64, mime_type: 'image/jpeg' }] }] });
  eq(hit && hit.b64, IMG_B64, 'data');
});

await test('OpenAI 응답에서 이미지 추출 (b64_json)', () => {
  const hit = findImageBlock({ data: [{ b64_json: IMG_B64 }] });
  eq(hit && hit.b64, IMG_B64, 'data');
});

await test('이미지 없으면 null', () => {
  eq(findImageBlock({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }), null, 'null');
});

await test('단가표', () => {
  eq(priceOf('gemini', 'gemini-3.1-flash-image'), 0.067, 'gemini 3.1 flash image');
  eq(priceOf('gemini', 'gemini-nano-banana-3'), 0.0336, 'nano banana 3');
  eq(priceOf('openai', 'gpt-image-2'), 0.053, 'gpt-image-2 medium');
  eq(priceOf('unknown', 'x'), 0.067, '기본값');
});

/* ── 3.5 비율 처리 ─────────────────────────────────────────── */
console.log('\n[aspect]');
function pngBytes(w, h, size = 160) {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}
function jpegBytes(w, h) {
  // SOI + APP0(JFIF) + SOF0
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

await test('PNG 헤더에서 크기 읽기', () => {
  eq(imageDims(pngBytes(1536, 2048)), { w: 1536, h: 2048 }, 'png');
});

await test('JPEG SOF 에서 크기 읽기', () => {
  eq(imageDims(jpegBytes(1200, 1600)), { w: 1200, h: 1600 }, 'jpeg');
});

await test('비율 스냅', () => {
  eq(snapAspect(0.75), '3:4', '0.75');
  eq(snapAspect(1), '1:1', '1.0');
  eq(snapAspect(1.33), '4:3', '4:3');
  eq(snapAspect(0.56), '9:16', '9:16');
  eq(snapAspect(0.74), '3:4', '3:4 근사');
});

await test('비율 결정 우선순위', () => {
  const p = pngBytes(1536, 2048);
  eq(resolveAspect('1:1', p, 'auto'), '1:1', '클라이언트 값 우선');
  eq(resolveAspect(null, p, 'auto'), '3:4', '사진 비율');
  eq(resolveAspect(null, p, '16:9'), '16:9', '고정 설정');
  eq(resolveAspect(null, new Uint8Array(0), 'auto'), '3:4', '읽기 실패 시 기본');
  eq(resolveAspect('bogus', p, 'auto'), '3:4', '잘못된 값 무시');
});

/* ── 3. 어댑터 (fetch 모킹) ─────────────────────────────────── */
const realFetch = globalThis.fetch;
function mockFetch(handler) {
  globalThis.fetch = async (url, init) => handler(String(url), init || {});
}
function restoreFetch() { globalThis.fetch = realFetch; }

await test('Gemini interactions 요청 형식', async () => {
  let seen = null;
  mockFetch((url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ steps: [{ content: [{ type: 'image', inline_data: { mime_type: 'image/jpeg', data: IMG_B64 } }] }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  try {
    const out = await editImage({
      provider: 'gemini', model: 'gemini-3.1-flash-image', apiKey: 'K',
      image: { bytes: raw, b64: IMG_B64, mime: 'image/jpeg' }, prompt: 'P', options: { imageSize: '1K', aspectRatio: '1:1' }
    });
    ok(seen.url.includes('/v1beta/interactions?key=K'), '엔드포인트');
    const body = JSON.parse(seen.init.body);
    eq(body.model, 'gemini-3.1-flash-image', 'model');
    eq(body.input[0].type, 'text', 'text part');
    eq(body.input[1].type, 'image', 'image part');
    eq(body.input[1].data, IMG_B64, 'base64 재인코딩 없이 그대로 전달');
    eq(body.response_format.image_size, '1K', 'image_size');
    eq(out.b64, IMG_B64, '결과');
    eq(out.provider, 'gemini', 'provider');
  } finally { restoreFetch(); }
});

await test('Gemini generateContent 스타일', async () => {
  let seen = null;
  mockFetch((url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: IMG_B64 } }] } }] }), { status: 200 });
  });
  try {
    const out = await editImage({
      provider: 'gemini', model: 'm', apiKey: 'K', image: { bytes: raw, mime: 'image/jpeg' },
      prompt: 'P', options: { apiStyle: 'generateContent' }
    });
    ok(seen.url.includes(':generateContent?key=K'), '엔드포인트');
    const body = JSON.parse(seen.init.body);
    eq(body.generationConfig.responseModalities, ['IMAGE'], 'responseModalities');
    eq(out.b64, IMG_B64, '결과');
  } finally { restoreFetch(); }
});

await test('OpenAI edits 멀티파트 요청', async () => {
  let seen = null;
  mockFetch((url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ data: [{ b64_json: IMG_B64 }] }), { status: 200 });
  });
  try {
    const out = await editImage({
      provider: 'openai', model: 'gpt-image-2', apiKey: 'K', image: { bytes: raw, mime: 'image/jpeg' },
      prompt: 'P', options: { size: '1024x1024', quality: 'medium' }
    });
    eq(seen.url, 'https://api.openai.com/v1/images/edits', '엔드포인트');
    eq(seen.init.headers.Authorization, 'Bearer K', '인증');
    ok(seen.init.body instanceof FormData, 'FormData 본문');
    eq(seen.init.body.get('model'), 'gpt-image-2', 'model');
    eq(seen.init.body.get('quality'), 'medium', 'quality');
    eq(out.b64, IMG_B64, '결과');
  } finally { restoreFetch(); }
});

await test('OpenAI output_format 400 이면 한 번 재시도', async () => {
  let calls = 0;
  mockFetch((url, init) => {
    calls++;
    if (calls === 1) return new Response('{"error":{"message":"unknown parameter: output_format"}}', { status: 400 });
    return new Response(JSON.stringify({ data: [{ b64_json: IMG_B64 }] }), { status: 200 });
  });
  try {
    const out = await editImage({
      provider: 'openai', model: 'gpt-image-2', apiKey: 'K', image: { bytes: raw, mime: 'image/jpeg' }, prompt: 'P', options: {}
    });
    eq(calls, 2, '두 번 호출');
    eq(out.b64, IMG_B64, '결과');
  } finally { restoreFetch(); }
});

await test('fal: image_urls 로 보내고 URL 결과를 받아 base64 로', async () => {
  let submit = null;
  mockFetch((url, init) => {
    if (url === 'https://fal.run/fal-ai/nano-banana-2/edit') {
      submit = JSON.parse(init.body);
      return new Response(JSON.stringify({ images: [{ url: 'https://cdn.test/out.jpg' }] }), { status: 200 });
    }
    if (url === 'https://cdn.test/out.jpg') {
      return new Response(raw, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return new Response('nope', { status: 404 });
  });
  try {
    const out = await editImage({
      provider: 'fal', model: 'fal-ai/nano-banana-2/edit', apiKey: 'F', image: { bytes: raw, mime: 'image/jpeg' },
      prompt: 'P', options: { imageSize: '1K' }
    });
    eq(submit.image_urls[0], IMG_DATAURL, 'data URL 전송');
    eq(submit.resolution, '1K', 'resolution');
    eq(out.b64, IMG_B64, '결과 base64');
    eq(out.mime, 'image/jpeg', '결과 mime');
  } finally { restoreFetch(); }
});

await test('Replicate: Prefer: wait + image_input', async () => {
  let seen = null;
  mockFetch((url, init) => {
    if (url.includes('api.replicate.com')) {
      seen = { url, init };
      return new Response(JSON.stringify({ output: 'https://cdn.test/r.jpg' }), { status: 201 });
    }
    return new Response(raw, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  });
  try {
    await editImage({
      provider: 'replicate', model: 'google/nano-banana-2', apiKey: 'R', image: { bytes: raw, mime: 'image/jpeg' }, prompt: 'P', options: {}
    });
    eq(seen.init.headers.Prefer, 'wait=60', 'Prefer 헤더');
    eq(JSON.parse(seen.init.body).input.image_input[0], IMG_DATAURL, 'image_input');
  } finally { restoreFetch(); }
});

await test('제공자 오류는 ProviderError 로', async () => {
  mockFetch(() => new Response('boom', { status: 500 }));
  try {
    let err = null;
    try {
      await editImage({ provider: 'gemini', model: 'm', apiKey: 'K', image: { bytes: raw, mime: 'image/jpeg' }, prompt: 'P', options: {} });
    } catch (e) { err = e; }
    ok(err instanceof ProviderError, 'ProviderError');
    eq(err.code, 'provider_error', 'code');
  } finally { restoreFetch(); }
});

/* ── 4. 쿼터 (Durable Object) ───────────────────────────────── */
console.log('\n[quota.js]');
function fakeState() {
  const m = new Map();
  return { storage: { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); } }, _m: m };
}
const doReq = (q, path, body) =>
  q.fetch(new Request('https://quota' + path, body ? { method: 'POST', body: JSON.stringify(body) } : {}));

await test('1인 2회까지 허용, 3회째 거부', async () => {
  const q = new Quota(fakeState(), {});
  const r1 = await (await doReq(q, '/reserve', { ip: 'a', freePerDay: 2, globalBudget: 60, priceUsd: 0.067 })).json();
  const r2 = await (await doReq(q, '/reserve', { ip: 'a', freePerDay: 2, globalBudget: 60, priceUsd: 0.067 })).json();
  const r3 = await (await doReq(q, '/reserve', { ip: 'a', freePerDay: 2, globalBudget: 60, priceUsd: 0.067 })).json();
  ok(r1.ok && r2.ok, '앞 2회 허용');
  eq([r1.remaining, r2.remaining], [1, 0], 'remaining 감소');
  eq(r3.ok, false, '3회째 거부');
  eq(r3.reason, 'quota', '사유');
});

await test('전체 일일 상한(globalBudget)', async () => {
  const q = new Quota(fakeState(), {});
  const a = await (await doReq(q, '/reserve', { ip: 'a', freePerDay: 5, globalBudget: 2, priceUsd: 0.067 })).json();
  const b = await (await doReq(q, '/reserve', { ip: 'b', freePerDay: 5, globalBudget: 2, priceUsd: 0.067 })).json();
  const c = await (await doReq(q, '/reserve', { ip: 'c', freePerDay: 5, globalBudget: 2, priceUsd: 0.067 })).json();
  ok(a.ok && b.ok, '2장까지');
  eq(c.ok, false, '3장째 거부');
  eq(c.reason, 'budget', '사유');
});

await test('지출 상한(USD)', async () => {
  const q = new Quota(fakeState(), {});
  const a = await (await doReq(q, '/reserve', { ip: 'a', freePerDay: 5, globalBudget: 100, priceUsd: 0.067, spendCapUsd: 0.1 })).json();
  const b = await (await doReq(q, '/reserve', { ip: 'b', freePerDay: 5, globalBudget: 100, priceUsd: 0.067, spendCapUsd: 0.1 })).json();
  ok(a.ok, '1장 허용');
  eq(b.ok, false, '상한 초과 거부');
  eq(b.reason, 'spend', '사유');
});

await test('실패 시 환불', async () => {
  const q = new Quota(fakeState(), {});
  await doReq(q, '/reserve', { ip: 'a', freePerDay: 2, globalBudget: 60, priceUsd: 0.067 });
  const r = await (await doReq(q, '/refund', { ip: 'a', freePerDay: 2, priceUsd: 0.067 })).json();
  eq(r.remaining, 2, '환불 후 remaining');
  eq(r.usedTotal, 0, '총계 복구');
});

await test('peek 는 상태를 바꾸지 않는다', async () => {
  const q = new Quota(fakeState(), {});
  const p = await (await doReq(q, '/peek', { ip: 'a', freePerDay: 2 })).json();
  eq(p.remaining, 2, 'remaining');
  eq(p.usedTotal, 0, '미증가');
});

await test('날짜 키·리셋 시각', () => {
  ok(/^\d{4}-\d{2}-\d{2}$/.test(dayKeyDubai()), 'dayKey 형식');
  const r = new Date(nextResetIso()).getTime();
  ok(r > Date.now() && r - Date.now() <= 86400000, '리셋은 24시간 이내');
});

await test('IP 해시는 원문을 담지 않는다', async () => {
  const h = await hashIp('1.2.3.4', 'salt');
  ok(/^[0-9a-f]{16}$/.test(h), '16자 hex');
  ok(!h.includes('1.2.3.4'), '원문 없음');
  const h2 = await hashIp('1.2.3.4', 'other');
  ok(h !== h2, '솔트에 따라 달라짐');
});

/* ── 5. 워커 엔드투엔드 (모킹) ──────────────────────────────── */
console.log('\n[index.js]');

function makeEnv(overrides = {}) {
  const state = fakeState();
  const quota = new Quota(state, {});
  const env = {
    PROVIDER: 'gemini',
    MODEL: 'gemini-3.1-flash-image',
    GOOGLE_API_KEY: 'test-key',
    IMAGE_SIZE: '1K',
    ASPECT_RATIO: 'auto',
    GEMINI_API_STYLE: 'generateContent',
    DEFAULT_INTENSITY: 'strong',
    FREE_PER_DAY: '2',
    GLOBAL_DAILY_BUDGET: '60',
    DAILY_SPEND_CAP_USD: '4',
    PRICE_PER_IMAGE_USD: '0.067',
    MAX_INPUT_BYTES: '2500000',
    MAX_BODY_BYTES: '8000000',
    ALLOWED_ORIGINS: 'https://uae-desk.github.io',
    IP_SALT: 'salt',
    QUOTA: {
      idFromName: () => 'global',
      get: () => ({ fetch: (u, init) => quota.fetch(new Request(u, init)) })
    },
    ...overrides
  };
  return { env, quota };
}

function post(body, headers = {}) {
  return new Request('https://worker.test/api/simulate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://uae-desk.github.io', 'cf-connecting-ip': '1.2.3.4', ...headers },
    body: JSON.stringify(body)
  });
}

const GOOD_BODY = { image: IMG_DATAURL, mime: 'image/jpeg', treatments: ['eye_fat', 'botox3'], consent: true };

await test('정상 1회: 200 + dataURL + remaining 1', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response(JSON.stringify({ steps: [{ content: [{ type: 'image', inline_data: { mime_type: 'image/jpeg', data: IMG_B64 } }] }] }), { status: 200 }));
  try {
    const res = await worker.fetch(post(GOOD_BODY), env);
    const d = await res.json();
    eq(res.status, 200, 'status');
    eq(d.ok, true, 'ok');
    ok(d.image.startsWith('data:image/jpeg;base64,'), 'dataURL');
    eq(d.meta.remaining, 1, 'remaining');
    eq(d.meta.treatments, ['eye_fat', 'botox3'], 'treatments');
    eq(d.meta.intensity, 'strong', '기본 강도 strong');
    eq(d.meta.aspectRatio, '3:4', '기본 비율 3:4');
    eq(res.headers.get('Access-Control-Allow-Origin'), 'https://uae-desk.github.io', 'CORS');
  } finally { restoreFetch(); }
});

await test('사진 비율이 provider 요청 imageConfig 로 전달된다', async () => {
  const { env } = makeEnv();
  let seen = null;
  mockFetch((url, init) => {
    seen = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: IMG_B64 } }] } }] }), { status: 200 });
  });
  const png = pngBytes(1536, 2048, 160);
  let bin = '';
  for (const b of png) bin += String.fromCharCode(b);
  const body = { image: 'data:image/png;base64,' + btoa(bin), mime: 'image/png', treatments: ['pico'], consent: true };
  try {
    const res = await worker.fetch(post(body), env);
    const d = await res.json();
    eq(res.status, 200, 'status');
    eq(d.meta.aspectRatio, '3:4', '3:4 세로 사진 → 3:4');
    eq(seen.generationConfig.imageConfig.aspectRatio, '3:4', 'Gemini imageConfig');
    eq(d.meta.intensity, 'strong', '기본 strong');
  } finally { restoreFetch(); }
});

await test('클라이언트 aspectRatio·intensity 를 그대로 쓴다', async () => {
  const { env } = makeEnv();
  let seen = null;
  mockFetch((url, init) => {
    seen = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: IMG_B64 } }] } }] }), { status: 200 });
  });
  try {
    const d = await (await worker.fetch(post({ ...GOOD_BODY, aspectRatio: '1:1', intensity: 'subtle' }), env)).json();
    eq(d.meta.aspectRatio, '1:1', 'meta');
    eq(d.meta.intensity, 'subtle', 'meta intensity');
    eq(seen.generationConfig.imageConfig.aspectRatio, '1:1', 'provider');
    ok(/20-25%/.test(seen.contents[0].parts[0].text), 'subtle 프롬프트');
  } finally { restoreFetch(); }
});

await test('3회째 429 quota', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response(JSON.stringify({ steps: [{ content: [{ type: 'image', data: IMG_B64, mime_type: 'image/jpeg' }] }] }), { status: 200 }));
  try {
    await worker.fetch(post(GOOD_BODY), env);
    await worker.fetch(post(GOOD_BODY), env);
    const res = await worker.fetch(post(GOOD_BODY), env);
    const d = await res.json();
    eq(res.status, 429, 'status');
    eq(d.code, 'quota', 'code');
    eq(d.remaining, 0, 'remaining');
    ok(/무료/.test(d.message), '한국어 안내');
  } finally { restoreFetch(); }
});

await test('동의 없으면 400', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(post({ ...GOOD_BODY, consent: false }), env);
  eq(res.status, 400, 'status');
  eq((await res.json()).code, 'consent_required', 'code');
});

await test('시술 미선택 400', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(post({ ...GOOD_BODY, treatments: ['nope'] }), env);
  eq(res.status, 400, 'status');
  eq((await res.json()).code, 'no_treatments', 'code');
});

await test('허용 안 된 MIME 415', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(post({ ...GOOD_BODY, image: 'data:image/gif;base64,' + IMG_B64, mime: 'image/gif' }), env);
  eq(res.status, 415, 'status');
});

await test('큰 이미지 413', async () => {
  const { env } = makeEnv({ MAX_INPUT_BYTES: '100' });
  const res = await worker.fetch(post(GOOD_BODY), env);
  eq(res.status, 413, 'status');
  eq((await res.json()).code, 'image_too_large', 'code');
});

await test('제공자 실패 시 502 + 쿼터 환불', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response('{"error":{"message":"nope"}}', { status: 500 }));
  try {
    const res = await worker.fetch(post(GOOD_BODY), env);
    eq(res.status, 502, 'status');
    eq((await res.json()).code, 'provider_error', 'code');
    const peek = await (await fetchQuota(env)).json();
    eq(peek.remaining, 2, '환불로 remaining 복구');
  } finally { restoreFetch(); }
});

async function fetchQuota(env) {
  return worker.fetch(new Request('https://worker.test/api/quota', { headers: { 'cf-connecting-ip': '1.2.3.4' } }), env);
}

await test('GET /health 는 모델·단가·오늘 사용량', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request('https://worker.test/health'), env);
  const d = await res.json();
  eq(res.status, 200, 'status');
  eq(d.model, 'gemini-3.1-flash-image', 'model');
  eq(d.pricePerImageUsd, 0.067, 'price');
  eq(d.today.generated, 0, 'generated');
});

await test('OPTIONS 프리플라이트 204 + CORS', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request('https://worker.test/api/simulate', { method: 'OPTIONS', headers: { origin: 'https://uae-desk.github.io' } }), env);
  eq(res.status, 204, 'status');
  eq(res.headers.get('Access-Control-Allow-Origin'), 'https://uae-desk.github.io', 'allow-origin');
  ok(/POST/.test(res.headers.get('Access-Control-Allow-Methods')), 'allow-methods');
});

await test('허용되지 않은 Origin 은 CORS 헤더 없음', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request('https://worker.test/health', { headers: { origin: 'https://evil.test' } }), env);
  eq(res.headers.get('Access-Control-Allow-Origin'), null, 'no allow-origin');
});

await test('관리자 통계는 토큰 필요', async () => {
  const { env } = makeEnv({ ADMIN_TOKEN: 'secret' });
  const bad = await worker.fetch(new Request('https://worker.test/api/stats'), env);
  eq(bad.status, 401, '토큰 없음');
  const good = await worker.fetch(new Request('https://worker.test/api/stats', { headers: { authorization: 'Bearer secret' } }), env);
  eq(good.status, 200, '토큰 있음');
});

await test('API 키 미설정 500', async () => {
  const { env } = makeEnv({ GOOGLE_API_KEY: '' });
  const res = await worker.fetch(post(GOOD_BODY), env);
  eq(res.status, 500, 'status');
  eq((await res.json()).code, 'no_key', 'code');
});

await test('없는 경로 404', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request('https://worker.test/nope'), env);
  eq(res.status, 404, 'status');
});

/* ── 6. v29 비전 분석 (legal · vision · /api/analyze) ──────── */
console.log('\n[legal.js]');
await test('의료법 위험 단어는 다른 말로 바뀐다', () => {
  const out = sanitizeText('피부과 전문의가 진단한 결과, 질환 치료를 처방합니다. 의사 소견.');
  ok(findBanned(out).length === 0, '금지어 잔존: ' + findBanned(out).join(','));
  ok(/분석/.test(out), '진단→분석 치환');
  ok(/권장/.test(out), '처방→권장 치환');
  ok(/피부 고민/.test(out), '질환→피부 고민 치환');
});

await test('정상 문장은 그대로 둔다', () => {
  const s = '아랫눈꺼풀 아래에 갈색 그늘이 비스듬히 이어집니다.';
  eq(sanitizeText(s), s, '변형 없음');
  eq(findBanned(s), [], '금지어 없음');
});

await test('긴 문자열은 잘라낸다', () => {
  ok(sanitizeText('가'.repeat(700)).length <= 601, '길이 제한');
});

await test('깊은 객체까지 정리된다', () => {
  const clean = sanitizeDeep({ a: ['진단 결과'], b: { c: '치료가 필요' } });
  eq(findBanned(JSON.stringify(clean)), [], '중첩 금지어 제거');
});

console.log('\n[vision.js]');
const RAW_ANALYSIS = {
  apparentAge: 44,
  summary: '눈밑 그늘이 가장 먼저 보이고, 이마 주름은 옆은 편입니다.',
  confidence: 'high',
  areas: [
    { key: 'eye', score: 52, priority: 1, observation: '아랫눈꺼풀 아래 갈색 그늘이 광대 안쪽까지 이어집니다.', signals: [{ label: '다크서클', state: '뚜렷', note: '눈밑 띠 대비' }], treatments: ['eye_filler', 'bogus_key'] },
    { key: 'eye', score: 10, priority: 1, observation: '중복', signals: [], treatments: [] },
    { key: 'wrinkle', score: 140, priority: 2, observation: '이마에 가로선 2줄.', signals: [{ label: '이마', state: '있음', note: '가로 대비' }], treatments: ['botox3'] },
    { key: 'nope', score: 50, priority: 3, observation: 'x', signals: [], treatments: [] }
  ],
  routine: ['자외선 차단', '레티노이드 저농도'],
  holdOff: ['울쎄라'],
  extra: 'ignored'
};

await test('스키마를 어긴 응답도 형태를 강제한다', () => {
  const n = normalizeAnalysis(RAW_ANALYSIS);
  eq(n.areas.map(a => a.key), ['eye', 'wrinkle'], '허용 키만·중복 제거·순서 정렬');
  eq(n.areas[1].score, 100, '점수 상한');
  eq(n.areas[0].treatments, ['eye_filler'], '미지원 시술 키 제거');
  eq(n.holdOff, ['울쎄라'], 'holdOff 유지');
  ok(!('extra' in n), '알 수 없는 필드 제거');
});

await test('빈 응답도 깨지지 않는다', () => {
  const n = normalizeAnalysis(null);
  eq(n.areas, [], 'areas 빈 배열');
  eq(n.apparentAge, null, '나이 없음');
  eq(n.confidence, 'medium', '기본 신뢰도');
});

await test('프롬프트에 7개 부위 정의와 나이 참고가 들어간다', () => {
  const p = buildAnalyzePrompt({ actualAge: 43 });
  for (const k of ['eye(눈밑)', 'wrinkle', 'cheek', 'jaw', 'pore', 'tone', 'redness']) ok(p.includes(k), '누락: ' + k);
  ok(/43세/.test(p), '실제 나이');
  ok(/JSON/.test(p), 'JSON 요청');
  const q = buildAnalyzePrompt({ actualAge: 200 });
  ok(!/200세/.test(q), '범위 밖 나이는 무시');
});

await test('브라우저 계산값을 참고로 넣고 범위 밖은 버린다', () => {
  const p = buildAnalyzePrompt({ localScores: { eye: 52, wrinkle: 70, cheek: 999, jaw: 'x', pore: 61, tone: 80 }, localAge: 47 });
  ok(/eye 52/.test(p) && /pore 61/.test(p), '유효값 포함');
  ok(!/999/.test(p) && !/jaw \d/.test(p), '범위 밖·비정상 제외');
  ok(/외관 나이 47세/.test(p), '참고 나이');
  ok(/15점 이상 벌어지는 부위/.test(p), '불일치 설명 지시');
  const q = buildAnalyzePrompt({ localScores: { eye: 1 } });
  ok(!/브라우저 픽셀 계산 참고값/.test(q), '부족하면 불포함');
});

await test('analyzeImage: 요청 형식·JSON 파싱·usage', async () => {
  let seen = null;
  mockFetch((url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }],
      usageMetadata: { promptTokenCount: 1100, candidatesTokenCount: 800, totalTokenCount: 1900 }
    }), { status: 200 });
  });
  try {
    const out = await analyzeImage({ apiKey: 'K', model: 'gemini-3.5-flash-lite', b64: IMG_B64, mime: 'image/jpeg', actualAge: 43 });
    ok(seen.url.includes('/models/gemini-3.5-flash-lite:generateContent?key=K'), '엔드포인트');
    eq(seen.body.generationConfig.responseMimeType, 'application/json', 'responseMimeType');
    eq(seen.body.generationConfig.responseSchema.properties.areas.type, 'ARRAY', 'responseSchema');
    eq(seen.body.contents[0].parts[1].inline_data.mime_type, 'image/jpeg', '이미지 part');
    ok(/외관 관찰 도우미/.test(seen.body.systemInstruction.parts[0].text), '시스템 프롬프트');
    eq(out.analysis.areas.length, 2, '정규화된 부위');
    eq(out.tokens.total, 1900, '토큰 집계');
    eq(out.model, 'gemini-3.5-flash-lite', '모델 기록');
  } finally { restoreFetch(); }
});

await test('analyzeImage: 429 는 rate_limited', async () => {
  mockFetch(() => new Response('{"error":{"code":429}}', { status: 429 }));
  try {
    let err = null;
    try { await analyzeImage({ apiKey: 'K', b64: IMG_B64 }); } catch (e) { err = e; }
    ok(err instanceof AnalyzeError, 'AnalyzeError');
    eq(err.code, 'rate_limited', 'code');
  } finally { restoreFetch(); }
});

await test('analyzeImage: 본문 없음은 no_text', async () => {
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }), { status: 200 }));
  try {
    let err = null;
    try { await analyzeImage({ apiKey: 'K', b64: IMG_B64 }); } catch (e) { err = e; }
    eq(err && err.code, 'no_text', 'code');
  } finally { restoreFetch(); }
});

console.log('\n[index.js /api/analyze]');
function postA(body, headers = {}) {
  return new Request('https://worker.test/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://uae-desk.github.io', 'cf-connecting-ip': '5.6.7.8', ...headers },
    body: JSON.stringify(body)
  });
}
const A_BODY = { image: IMG_DATAURL, mime: 'image/jpeg', consent: true, actualAge: 43 };

await test('분석 성공: 200 + 부위 7개 + remaining 2', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }],
    usageMetadata: { promptTokenCount: 1100, candidatesTokenCount: 800, totalTokenCount: 1900 }
  }), { status: 200 }));
  try {
    const res = await worker.fetch(postA(A_BODY), env);
    const d = await res.json();
    eq(res.status, 200, 'status');
    eq(d.ok, true, 'ok');
    eq(d.analysis.areas[0].key, 'eye', '부위');
    eq(d.meta.remaining, 2, 'remaining');
    eq(d.meta.version, 'v29', 'version');
    eq(res.headers.get('Access-Control-Allow-Origin'), 'https://uae-desk.github.io', 'CORS');
  } finally { restoreFetch(); }
});

await test('금지어가 섞인 모델 응답은 서버에서 지운다', async () => {
  const { env } = makeEnv();
  const dirty = { ...RAW_ANALYSIS, summary: '피부과 전문의 진단이 필요한 질환은 아닙니다. 치료는 없습니다.' };
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(dirty) }] } }] }), { status: 200 }));
  try {
    const d = await (await worker.fetch(postA(A_BODY), env)).json();
    eq(findBanned(JSON.stringify(d.analysis)), [], '금지어 없음');
    ok(/분석/.test(d.analysis.summary), '치환 확인');
  } finally { restoreFetch(); }
});

await test('동의 없으면 400 consent_required', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(postA({ ...A_BODY, consent: false }), env);
  eq(res.status, 400, 'status');
  eq((await res.json()).code, 'consent_required', 'code');
});

await test('4회째 429 quota (1인 3회)', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }] }), { status: 200 }));
  try {
    for (let i = 0; i < 3; i++) eq((await worker.fetch(postA(A_BODY), env)).status, 200, `${i + 1}회 허용`);
    const res = await worker.fetch(postA(A_BODY), env);
    const d = await res.json();
    eq(res.status, 429, 'status');
    eq(d.code, 'quota', 'code');
    ok(/브라우저 분석/.test(d.message), '폴백 안내');
  } finally { restoreFetch(); }
});

await test('분석 전역 상한(ANALYZE_GLOBAL_DAILY)', async () => {
  const { env } = makeEnv({ ANALYZE_GLOBAL_DAILY: '2' });
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }] }), { status: 200 }));
  try {
    await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '1.1.1.1' }), env);
    await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '2.2.2.2' }), env);
    const res = await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '3.3.3.3' }), env);
    eq(res.status, 429, 'status');
    eq((await res.json()).code, 'budget', 'code');
  } finally { restoreFetch(); }
});

await test('분석 지출 상한(DAILY_ANALYZE_CAP_USD)', async () => {
  const { env } = makeEnv({ ANALYZE_GLOBAL_DAILY: '100', DAILY_ANALYZE_CAP_USD: '0.001', PRICE_PER_ANALYZE_USD: '0.0006' });
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }] }), { status: 200 }));
  try {
    await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '1.1.1.1' }), env);
    const res = await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '2.2.2.2' }), env);
    eq(res.status, 429, 'status');
    eq((await res.json()).code, 'spend', 'code');
  } finally { restoreFetch(); }
});

await test('분석 실패는 502 + 환불', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response('{"error":{"message":"boom"}}', { status: 500 }));
  try {
    const res = await worker.fetch(postA(A_BODY), env);
    eq(res.status, 502, 'status');
    const d = await res.json();
    eq(d.remaining, 3, '환불 후 remaining');
    const q = await (await worker.fetch(new Request('https://worker.test/api/quota', { headers: { 'cf-connecting-ip': '5.6.7.8' } }), env)).json();
    eq(q.analyzeRemaining, 3, 'peek 반영');
  } finally { restoreFetch(); }
});

await test('분석 호출은 이미지 생성 무료 횟수를 깎지 않는다', async () => {
  const { env } = makeEnv();
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(RAW_ANALYSIS) }] } }] }), { status: 200 }));
  try {
    await worker.fetch(postA(A_BODY, { 'cf-connecting-ip': '9.9.9.9' }), env);
    const q = await (await worker.fetch(new Request('https://worker.test/api/quota', { headers: { 'cf-connecting-ip': '9.9.9.9' } }), env)).json();
    eq(q.remaining, 2, '생성 remaining 그대로');
    eq(q.analyzeRemaining, 2, '분석 remaining만 감소');
  } finally { restoreFetch(); }
});

await test('분석은 GET 으로 호출되지 않는다', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request('https://worker.test/api/analyze'), env);
  eq(res.status, 404, 'status');
});

await test('health 에 분석 모델·한도가 나온다', async () => {
  const { env } = makeEnv();
  const d = await (await worker.fetch(new Request('https://worker.test/health'), env)).json();
  eq(d.version, 'v29', 'version');
  eq(d.analyze.model, 'gemini-3.1-flash-lite', 'model');
  eq(d.analyze.freePerDay, 3, 'freePerDay');
  eq(d.analyze.spendCapUsd, 0.2, 'spendCap');
});

/* ── 결과 ───────────────────────────────────────────────────── */
console.log(`\n통과 ${passed} · 실패 ${fails.length}`);
if (fails.length) {
  console.log('실패 항목:', fails.join(' | '));
  Deno.exit(1);
}
