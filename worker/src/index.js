/* ─────────────────────────────────────────────────────────────
   face-quote AI 프록시 워커
   ------------------------------------------------------------------
   정적 사이트(GitHub Pages)는 API 키를 가질 수 없으므로 이 워커가 대신 호출한다.

   엔드포인트
     GET  /health          상태·모델·오늘 사용량(익명)
     GET  /api/quota       이 방문자의 남은 무료 횟수(생성+분석)
     POST /api/simulate    { image, mime?, treatments[], intensity?, consent:true }
     POST /api/analyze     { image, mime?, consent:true, actualAge? }  ← v29 비전 AI 관찰 분석
     GET  /api/stats       관리자 전용 (Authorization: Bearer ADMIN_TOKEN)

   비용 폭탄 방어 (4중)
     1. IP(해시)당 1일 무료 횟수 제한 (FREE_PER_DAY, 기본 2)
     2. 전체 1일 생성 수 상한 (GLOBAL_DAILY_BUDGET, 기본 60장)
     3. 전체 1일 지출 상한 USD (DAILY_SPEND_CAP_USD, 기본 $4 = 약 5,300원)
     4. 분당 버스트 제한 (선택, wrangler ratelimits 바인딩 BURST)
   실패한 호출은 /refund 로 사용량을 되돌린다.

   /api/analyze 는 별도 카운터·별도 상한을 쓴다(생성 한도를 잠식하지 않음).
     1. IP당 1일 3회 (ANALYZE_FREE_PER_DAY)
     2. 전체 1일 50회 (ANALYZE_GLOBAL_DAILY)
     3. 전체 1일 분석 지출 상한 $0.20 (DAILY_ANALYZE_CAP_USD) = 약 260원
   단가가 1/100 수준이라 상한을 빡빡하게 잡아도 실사용자에게 넉넉하다.
   ───────────────────────────────────────────────────────────── */

import { buildPrompt, normalizeTreatments, TREATMENT_KEYS } from './prompt.js';
import { editImage, priceOf, ProviderError } from './providers.js';
import { Quota, dayKeyDubai, hashIp, nextResetIso } from './quota.js';
import { analyzeImage, AnalyzeError, DEFAULT_ANALYZE_MODEL } from './vision.js';

export { Quota };

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function envInt(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}
function envNum(v, d) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

/* v29 분석 설정 — 이미지 생성과 분리된 단가·한도 */
function analyzeConfig(env) {
  return {
    model: String(env.ANALYZE_MODEL || DEFAULT_ANALYZE_MODEL).trim(),
    apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.API_KEY || '',
    freePerDay: envInt(env.ANALYZE_FREE_PER_DAY, 3),
    globalDaily: envInt(env.ANALYZE_GLOBAL_DAILY, 50),
    priceUsd: envNum(env.PRICE_PER_ANALYZE_USD, 0.0031),
    spendCapUsd: envNum(env.DAILY_ANALYZE_CAP_USD, 0.2)
  };
}

/* ── 비율(aspect ratio) 처리 ───────────────────────────────────
   Gemini 이미지 모델이 지원하는 비율만 허용하고, 클라이언트가 보낸 값 →
   원본 사진 실제 비율 → wrangler 기본값 순으로 고른다.
   1:1 고정 때문에 3:4 세로 사진이 잘리던 문제를 없애는 부분. */
const ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];

function aspectValue(a) {
  const [w, h] = String(a).split(':').map(Number);
  return w > 0 && h > 0 ? w / h : 1;
}

/** 임의의 w/h 비율을 지원 비율 중 가장 가까운 값으로 */
export function snapAspect(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return '3:4';
  let best = '3:4';
  let bestD = Infinity;
  const target = Math.log(ratio);
  for (const a of ASPECTS) {
    const d = Math.abs(target - Math.log(aspectValue(a)));
    if (d < bestD) { bestD = d; best = a; }
  }
  return best;
}

/** JPEG/PNG 바이트에서 픽셀 크기 읽기 (실패하면 null) */
export function imageDims(bytes) {
  if (!bytes || bytes.length < 24) return null;
  // PNG: IHDR 청크의 16..24 바이트가 width, height
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const w = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const h = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    return w && h ? { w, h } : null;
  }
  // JPEG: SOF 마커에서 높이/너비
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const m = bytes[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = (bytes[i + 5] << 8) | bytes[i + 6];
        const w = (bytes[i + 7] << 8) | bytes[i + 8];
        return w && h ? { w, h } : null;
      }
      i += 2 + len;
    }
  }
  return null;
}

/** 요청·설정·사진에서 최종 출력 비율 결정
    우선순위: 클라이언트가 보낸 값 → wrangler에 고정한 값(auto가 아니면) → 사진 실제 비율 → 3:4 */
export function resolveAspect(requested, bytes, envDefault) {
  const r = typeof requested === 'string' ? requested.trim() : '';
  if (ASPECTS.includes(r)) return r;
  const e = String(envDefault || '').trim();
  if (e && e !== 'auto' && ASPECTS.includes(e)) return e;
  const d = imageDims(bytes);
  if (d) return snapAspect(d.w / d.h);
  return '3:4';
}

const INTENSITIES = ['subtle', 'normal', 'strong'];

function resolveIntensity(requested, env) {
  const r = typeof requested === 'string' ? requested.trim().toLowerCase() : '';
  if (INTENSITIES.includes(r)) return r;
  const e = String(env.DEFAULT_INTENSITY || '').trim().toLowerCase();
  return INTENSITIES.includes(e) ? e : 'strong';
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allow = allowedOrigins(env);
  const h = { Vary: 'Origin' };
  if (!origin) return h; // curl 등 비브라우저
  if (allow.includes('*') || allow.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS';
    h['Access-Control-Allow-Headers'] = 'content-type,authorization';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function json(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...corsHeaders(request, env), 'x-robots-tag': 'noindex' }
  });
}

function fail(code, message, status, request, env, extra = {}) {
  return json({ ok: false, code, message, ...extra }, status, request, env);
}

function providerConfig(env) {
  const provider = String(env.PROVIDER || 'gemini').toLowerCase();
  const defaults = {
    gemini: 'gemini-3.1-flash-image',
    openai: 'gpt-image-2',
    fal: 'fal-ai/nano-banana-2/edit',
    replicate: 'google/nano-banana-2'
  };
  const model = env.MODEL || defaults[provider] || '';
  const KEY_NAMES = {
    gemini: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
    openai: ['OPENAI_API_KEY'],
    fal: ['FAL_KEY'],
    replicate: ['REPLICATE_API_TOKEN']
  };
  let apiKey = env.API_KEY || '';
  for (const name of KEY_NAMES[provider] || []) {
    if (env[name]) { apiKey = env[name]; break; }
  }
  return {
    provider,
    model,
    apiKey,
    priceUsd: envNum(env.PRICE_PER_IMAGE_USD, priceOf(provider, model)),
    options: {
      size: env.OPENAI_SIZE || '1024x1024',
      quality: env.OPENAI_QUALITY || 'medium',
      imageSize: env.IMAGE_SIZE || '1K',
      aspectRatio: env.ASPECT_RATIO || 'auto',
      apiStyle: env.GEMINI_API_STYLE || 'interactions'
    }
  };
}

/** dataURL/순수 base64 → {bytes, mime, b64} */
function parseImage(image, mimeHint) {
  if (typeof image !== 'string' || image.length < 128) throw new Error('image_missing');
  let b64 = image;
  let mime = mimeHint || 'image/jpeg';
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(image);
  if (m) {
    mime = m[1];
    b64 = m[2];
  }
  b64 = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) throw new Error('image_decode');
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((b64.length * 3) / 4) - pad;
  return { b64, mime, bytes };
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function quotaCall(env, path, body) {
  const id = env.QUOTA.idFromName('global');
  const stub = env.QUOTA.get(id);
  const res = await stub.fetch(`https://quota${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return await res.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    try {
      if (path === '/' || path === '/health') return await handleHealth(request, env);
      if (path === '/api/quota') return await handleQuota(request, env);
      if (path === '/api/stats') return await handleStats(request, env);
      if (path === '/api/admin/reset-ips' && request.method === 'POST') return await handleAdminResetIps(request, env);
      if (path === '/api/simulate' && request.method === 'POST') return await handleSimulate(request, env);
      if (path === '/api/analyze' && request.method === 'POST') return await handleAnalyze(request, env);
      return fail('not_found', '없는 경로입니다', 404, request, env);
    } catch (err) {
      console.error('unhandled', err && err.stack);
      return fail('server_error', '서버 오류가 발생했습니다', 500, request, env);
    }
  }
};

/* ── health ─────────────────────────────────────────────────── */

async function handleHealth(request, env) {
  const cfg = providerConfig(env);
  const acfg = analyzeConfig(env);
  const stats = await quotaCall(env, '/stats').catch(() => null);
  return json({
    ok: true,
    version: 'v33',
    provider: cfg.provider,
    model: cfg.model,
    pricePerImageUsd: cfg.priceUsd,
    freePerDay: envInt(env.FREE_PER_DAY, 2),
    defaultIntensity: resolveIntensity(null, env),
    aspectRatio: String(env.ASPECT_RATIO || 'auto'),
    analyze: {
      model: acfg.model,
      pricePerCallUsd: acfg.priceUsd,
      freePerDay: acfg.freePerDay,
      globalDaily: acfg.globalDaily,
      spendCapUsd: acfg.spendCapUsd
    },
    today: stats ? { generated: stats.t, spendUsd: stats.s, analyzed: stats.at || 0, analyzeSpendUsd: stats.as || 0, day: stats.d } : null
  }, 200, request, env);
}

/* ── quota peek ─────────────────────────────────────────────── */

async function handleQuota(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const salt = env.IP_SALT || 'face-quote';
  const ipHash = await hashIp(ip, salt);
  const freePerDay = envInt(env.FREE_PER_DAY, 2);
  const acfg = analyzeConfig(env);
  const st = await quotaCall(env, '/peek', { ip: ipHash, freePerDay });
  const ana = await quotaCall(env, '/peek_a', { ip: ipHash, freePerDay: acfg.freePerDay });
  return json({
    ok: true,
    remaining: st.remaining,
    freePerDay,
    analyzeRemaining: ana.remaining,
    analyzeFreePerDay: acfg.freePerDay,
    resetAt: st.resetAt || ana.resetAt || nextResetIso(),
    version: 'v33'
  }, 200, request, env);
}

/* ── admin stats ────────────────────────────────────────────── */

async function handleStats(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) {
    return fail('unauthorized', '관리자 토큰이 필요합니다', 401, request, env);
  }
  const stats = await quotaCall(env, '/stats');
  return json({ ok: true, day: dayKeyDubai(), ...stats }, 200, request, env);
}
/* ── admin: 방문자별 무료 횟수만 초기화 (v33) ───────────────────
   오늘의 장수·지출 합계는 건드리지 않으므로 전체 상한 장치는 그대로다.
   테스트·점검 후 방문자가 다시 눌러 볼 수 있게 할 때 쓴다. */
async function handleAdminResetIps(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) {
    return fail('unauthorized', '관리자 토큰이 필요합니다', 401, request, env);
  }
  const out = await quotaCall(env, '/reset_ips', {});
  return json({ ok: true, ...out }, 200, request, env);
}

/* ── simulate ───────────────────────────────────────────────── */

async function handleSimulate(request, env) {
  // 0) 본문 크기 1차 방어
  const len = parseInt(request.headers.get('content-length') || '0', 10);
  const maxBody = envInt(env.MAX_BODY_BYTES, 8_000_000);
  if (len > maxBody) return fail('too_large', '요청이 너무 큽니다', 413, request, env);

  // 1) 버스트 제한 (바인딩이 있을 때만)
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.BURST) {
    try {
      const { success } = await env.BURST.limit({ key: `sim:${ip}` });
      if (!success) return fail('burst', '잠시 후 다시 시도해 주세요', 429, request, env);
    } catch (_) { /* 바인딩 오류는 무시하고 진행 */ }
  }

  // 2) 파싱
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return fail('bad_json', 'JSON 본문이 필요합니다', 400, request, env);
  }

  if (body.consent !== true) {
    return fail('consent_required', '본인(또는 동의받은) 사진인지 확인이 필요합니다', 400, request, env);
  }

  const treatments = normalizeTreatments(body.treatments, envInt(env.MAX_TREATMENTS, 5));
  if (!treatments.length) {
    return fail('no_treatments', '시술을 1개 이상 선택해 주세요', 400, request, env, { allowed: TREATMENT_KEYS });
  }

  let img;
  try {
    img = parseImage(body.image, body.mime);
  } catch (e) {
    return fail('bad_image', '사진 데이터를 읽을 수 없습니다', 400, request, env);
  }
  const maxBytes = envInt(env.MAX_INPUT_BYTES, 2_500_000);
  if (!/^image\/(jpeg|png|webp)$/.test(img.mime)) {
    return fail('bad_mime', 'JPG·PNG·WebP만 지원합니다', 415, request, env);
  }
  if (img.bytes > maxBytes) {
    return fail('image_too_large', `사진은 ${Math.round(maxBytes / 1000)}KB 이하로 줄여 주세요`, 413, request, env, { bytes: img.bytes });
  }

  // 3) 사용량 예약
  const cfg = providerConfig(env);
  if (!cfg.apiKey) return fail('no_key', '서버에 API 키가 설정되지 않았습니다', 500, request, env);

  const salt = env.IP_SALT || 'face-quote';
  const ipHash = await hashIp(ip, salt);
  const reserve = await quotaCall(env, '/reserve', {
    ip: ipHash,
    freePerDay: envInt(env.FREE_PER_DAY, 2),
    globalBudget: envInt(env.GLOBAL_DAILY_BUDGET, 60),
    priceUsd: cfg.priceUsd,
    spendCapUsd: envNum(env.DAILY_SPEND_CAP_USD, 4)
  });

  if (!reserve.ok) {
    const msg = reserve.reason === 'quota'
      ? `오늘 무료 AI 시뮬레이션(${envInt(env.FREE_PER_DAY, 2)}회)을 모두 사용했습니다. 기본 미리보기를 이용해 주세요.`
      : '오늘 AI 시뮬레이션 한도가 모두 소진되었습니다. 내일 다시 시도해 주세요.';
    return json({ ok: false, code: reserve.reason, message: msg, remaining: 0, resetAt: reserve.resetAt }, 429, request, env);
  }

  // 4) 프롬프트 조립 + 호출
  const intensity = resolveIntensity(body.intensity, env);
  const bytes = b64ToBytes(img.b64);
  const aspectRatio = resolveAspect(body.aspectRatio, bytes, cfg.options.aspectRatio);
  const prompt = buildPrompt({ treatments, intensity, aspectRatio });
  const started = Date.now();

  try {
    const out = await editImage({
      provider: cfg.provider,
      model: cfg.model,
      apiKey: cfg.apiKey,
      image: { bytes, b64: img.b64, mime: img.mime },
      prompt,
      options: { ...cfg.options, aspectRatio }
    });

    return json({
      ok: true,
      image: `data:${out.mime || 'image/jpeg'};base64,${out.b64}`,
      meta: {
        provider: out.provider,
        model: out.model,
        ms: Date.now() - started,
        treatments,
        intensity,
        aspectRatio,
        remaining: reserve.remaining,
        resetAt: reserve.resetAt
      }
    }, 200, request, env);
  } catch (err) {
    // 실패는 과금하지 않는다
    await quotaCall(env, '/refund', { ip: ipHash, priceUsd: cfg.priceUsd, freePerDay: envInt(env.FREE_PER_DAY, 2) }).catch(() => {});

    const pe = err instanceof ProviderError ? err : null;
    const detail = pe ? pe.detail : String(err && err.message).slice(0, 300);
    console.error('provider_failed', cfg.provider, cfg.model, pe ? pe.code : 'error', detail);

    const code = pe ? pe.code : 'provider_failed';
    const message = code === 'no_image'
      ? 'AI가 결과 이미지를 만들지 못했습니다. 다른 사진으로 시도해 주세요.'
      : 'AI 시뮬레이션에 실패했습니다. 잠시 후 다시 시도해 주세요.';
    return json({ ok: false, code, message, remaining: reserve.remaining }, 502, request, env);
  }
}

/* ── analyze (v29 · 비전 AI 관찰) ─────────────────────────────
   이미지 생성(/api/simulate)과 완전히 분리된 경로다.
   - 입력: 640px 이하 JPEG 권장(프론트가 줄여서 보낸다). 상한만 강제.
   - 한도: IP당 3회/일, 전체 50회/일, 지출 $0.20/일 (기본값)
   - 실패는 과금하지 않는다(환불).
   ───────────────────────────────────────────────────────────── */

async function handleAnalyze(request, env) {
  const len = parseInt(request.headers.get('content-length') || '0', 10);
  const maxBody = envInt(env.MAX_ANALYZE_BODY_BYTES, 1_200_000);
  if (len > maxBody) return fail('too_large', '요청이 너무 큽니다', 413, request, env);

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.BURST) {
    try {
      const { success } = await env.BURST.limit({ key: `ana:${ip}` });
      if (!success) return fail('burst', '잠시 후 다시 시도해 주세요', 429, request, env);
    } catch (_) { /* 바인딩 오류는 무시 */ }
  }

  let body;
  try { body = await request.json(); } catch (_) {
    return fail('bad_json', 'JSON 본문이 필요합니다', 400, request, env);
  }

  if (body.consent !== true) {
    return fail('consent_required', '사진 사용(본인 또는 동의받은 사진) 동의가 필요합니다', 400, request, env);
  }

  let img;
  try { img = parseImage(body.image, body.mime); } catch (_) {
    return fail('bad_image', '사진 데이터를 읽을 수 없습니다', 400, request, env);
  }
  if (!/^image\/(jpeg|png|webp)$/.test(img.mime)) {
    return fail('bad_mime', 'JPG·PNG·WebP만 지원합니다', 415, request, env);
  }
  const maxBytes = envInt(env.MAX_ANALYZE_BYTES, 600_000);
  if (img.bytes > maxBytes) {
    return fail('image_too_large', `분석용 사진은 ${Math.round(maxBytes / 1000)}KB 이하로 줄여 주세요`, 413, request, env, { bytes: img.bytes });
  }

  const cfg = analyzeConfig(env);
  if (!cfg.apiKey) return fail('no_key', '서버에 API 키가 설정되지 않았습니다', 500, request, env);

  const salt = env.IP_SALT || 'face-quote';
  const ipHash = await hashIp(ip, salt);
  const reserve = await quotaCall(env, '/reserve_a', {
    ip: ipHash,
    freePerDay: cfg.freePerDay,
    globalBudget: cfg.globalDaily,
    priceUsd: cfg.priceUsd,
    spendCapUsd: cfg.spendCapUsd
  });

  if (!reserve.ok) {
    const message = reserve.reason === 'quota'
      ? `오늘 AI 정밀 분석(${cfg.freePerDay}회)을 모두 사용했습니다. 위 리포트는 브라우저 분석 결과이니 그것으로 봐 주세요.`
      : '오늘 AI 정밀 분석 한도가 모두 소진되었습니다. 위 리포트는 브라우저 분석 결과입니다.';
    return json({ ok: false, code: reserve.reason, message, remaining: 0, resetAt: reserve.resetAt }, 429, request, env);
  }

  const actualAge = Number(body.actualAge);
  try {
    const out = await analyzeImage({
      apiKey: cfg.apiKey,
      model: cfg.model,
      b64: img.b64,
      mime: img.mime,
      actualAge: Number.isFinite(actualAge) ? actualAge : undefined,
      note: typeof body.note === 'string' ? body.note : '',
      localScores: body.localScores && typeof body.localScores === 'object' ? body.localScores : undefined,
      localAge: Number.isFinite(Number(body.localAge)) ? Number(body.localAge) : undefined
    });

    return json({
      ok: true,
      analysis: out.analysis,
      meta: {
        model: out.model,
        ms: out.ms,
        tokens: out.tokens,
        remaining: reserve.remaining,
        resetAt: reserve.resetAt,
        version: 'v29'
      }
    }, 200, request, env);
  } catch (err) {
    const refund = await quotaCall(env, '/refund_a', { ip: ipHash, priceUsd: cfg.priceUsd, freePerDay: cfg.freePerDay }).catch(() => null);
    const left = refund && typeof refund.remaining === 'number' ? refund.remaining : reserve.remaining;

    const ae = err instanceof AnalyzeError ? err : null;
    const code = ae ? ae.code : 'analyze_failed';
    const detail = ae ? ae.detail : String(err && err.message).slice(0, 300);
    console.error('analyze_failed', cfg.model, code, detail);

    const message = code === 'rate_limited'
      ? 'AI 분석 요청이 잠시 몰렸습니다. 1~2분 뒤 다시 시도해 주세요.'
      : 'AI 정밀 분석에 실패했습니다. 잠시 후 다시 시도해 주세요.';
    return json({ ok: false, code, message, remaining: left }, 502, request, env);
  }
}
