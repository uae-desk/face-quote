# AI 시술 시뮬레이션 API 비교 — 2026-12-09 공식 문서 확인

> 조사 원칙: "추측하지 말고 팩트로". 아래 가격·조건은 전부 제공자 **공식 문서**에서 직접 읽은 값이며,
> 확인 날짜와 URL을 함께 적었습니다. 품질(얼굴 보존력)은 **아직 실측하지 못했습니다** — API 키가 없어서이며,
> 이 문서에서 품질에 관한 문장은 "공식 문서가 주장하는 바"로만 표기했습니다.

환율: **1 USD = 1,318.9 KRW / 3.6725 AED** (exchangerate-api.com, 2026-12-09 00:02 UTC 기준)

---

## 0. 먼저, 계획이 바뀌어야 하는 사실 3개

| # | 사실 | 근거 |
|---|---|---|
| 1 | **`gpt-image-1` / `gpt-image-1-mini`는 2026-10-23자로 종료**됐습니다. 지금 OpenAI 이미지 모델은 `gpt-image-2`, `gpt-image-2.5-sunburst/flare`, `gpt-image-2.6-sunburst/flare`뿐입니다. | developers.openai.com 이미지 생성 가이드: "`gpt-image-1` was shut down on October 23, 2026" |
| 2 | **이미지 생성/편집 모델에 무료 API 티어는 세 곳 모두 없습니다.** OpenAI·Google·fal·Replicate 전부 유료(선불)입니다. | Gemini 가격표 이미지 모델 전부 Free Tier "Not available" / rate-limits 표 Nano Banana 3 Free "Not supported" / OpenAI 선불 최소 $5 / fal 공식 FAQ "무료 크레딧은 API로 사용 불가" / Replicate "prepaid credit 필수" |
| 3 | Gemini는 **AI Studio 화면에서만** 이미지 모델을 무료로 만져볼 수 있고, **API로는 결제 연결이 필요**합니다. | Gemini 가격표 주석 "Can be tested in Google AI Studio" |

즉 "무료로 시작"은 **Cloudflare 워커(무료)** 까지만이고, 이미지 1장마다 실제 돈이 나갑니다. 이 전제로 설계했습니다.

---

## 1. 1장(1024px) 실제 가격 비교

| 모델 | 제공자 | 1장 USD | 원화 | AED | 무료 티어 | 공식 응답속도 표기 |
|---|---|---|---|---|---|---|
| `gemini-nano-banana-3` | Google 직결 | $0.0336 | **44원** | 0.12 | 없음 | "high-efficiency" (수치 없음) |
| `gemini-3.1-flash-lite-image` | Google 직결 | $0.0336 | **44원** | 0.12 | 없음 | "가장 빠르고 저렴" (수치 없음) |
| `gemini-3.1-flash-image` | Google 직결 | $0.067 | **88원** | 0.25 | 없음 | "speed and efficiency" (수치 없음) |
| `gemini-3-pro-image` | Google 직결 | $0.134 | 177원 | 0.49 | 없음 | "품질 우선, 속도보다 정확도" |
| `gpt-image-2` (medium 1024²) | OpenAI 직결 | $0.053 | **70원** | 0.19 | 없음 | 문서에 수치 없음 |
| `gpt-image-2` (high 1024²) | OpenAI 직결 | $0.211 | 278원 | 0.78 | 없음 | — |
| `gpt-image-2.5 / 2.6` | OpenAI 직결 | 토큰 과금 $30/1M 출력, **장당 공식 표 없음** | — | — | 없음 | — |
| `fal-ai/nano-banana-2/edit` | fal | $0.080 | 106원 | 0.29 | 없음 | "edits in seconds" (2K 1.5배·4K 2배·0.5K 0.75배) |
| `fal-ai/nano-banana-pro/edit` | fal | $0.150 | 198원 | 0.55 | 없음 | "Generation times not publicly benchmarked" |
| `fal-ai/nano-banana/edit` (2.5 Flash Image) | fal | $0.0398 | 52원 | 0.15 | 없음 | — |
| `fal-ai/flux-pro/kontext` | fal | $0.040 | 53원 | 0.15 | 없음 | "8x faster" (자사 주장) |
| `google/nano-banana-2` | Replicate | $0.067 (1K) / $0.101 (2K) / $0.151 (4K) | 88원 | 0.25 | 없음 | 공개 실행 로그 24.8초(1K, 2026-02-26) |

> 2K·4K로 올리면 가격이 1.5~2배가 됩니다. 눈밑·모공처럼 **미세 부위**를 보여줄 거라면 1K(1024px)로
> 충분하고, 2K는 비용만 2배가 됩니다. 워커 기본값은 1K입니다.

### 응답 속도에 대해 (사실만)
- 공식 문서 중 **모델별 평균 지연을 숫자로 공개한 곳은 없습니다.**
- Replicate가 공개한 실제 실행 예시 하나: `google/nano-banana-2` 1K = **24.8초**(predict_time 24.77s).
- fal 문서는 Nano Banana 2를 "seconds", Pro를 "속도보다 품질"로만 표현.
- 그래서 워커는 **55초 타임아웃**, 화면 안내는 "보통 10~30초"로 잡았습니다. (실측 아님·경험치 아님, 위 두 사실에 맞춘 보수적 값)

---

## 2. 결제·API 키 발급 조건 (추측 없이)

### Google Gemini (권장 경로)
1. Google 계정 → `aistudio.google.com` → **Get API key** (키 발급 자체는 무료·즉시)
2. 이미지 모델은 무료 티어가 없으므로 **Cloud 결제 계정 연결** 필요
3. Tier 1 = **선불 $5 충전** (문서: "Set up billing and add at least $5 to your Prepay balance")
4. Tier 1 한도: 분당 100 요청 / 일 1,000 요청 (Nano Banana 3 기준) → 우리 용도에 충분

### OpenAI (대안)
1. 계정 + 전화 인증
2. GPT Image 모델은 **API Organization Verification(조직/신분 인증)** 이 요구될 수 있음 — 문서: "you may need to complete the API Organization Verification". 여권/신분증 촬영이 필요할 수 있습니다.
3. 선불 최소 **$5**, 기본 $10. **자동충전(auto-reload)이 기본 ON** → 반드시 끄고, 월 지출 한도(hard limit)를 걸어야 합니다.
4. 구매 크레딧은 **1년 후 만료**. UAE·한국 모두 지원 국가 목록에 포함(공식 목록 확인).

### fal.ai (가장 간단한 대안)
1. 가입 → 대시보드에서 API 키
2. **선불 크레딧 충전** 필요, 가입 무료 크레딧 없음(공식 FAQ: 무료 크레딧·쿠폰은 API/Workflows 사용 불가)
3. 신규 계정 동시 요청 2개(크레딧 구매 시 최대 40) → 우리 용도엔 충분
4. OpenAI/Google 계정 없이 카드만으로 시작 가능

### Replicate
- **선불 크레딧 필수**(2025-07-16 이후 신규 계정 전부). 일부 모델만 제한적 무료 실행.

---

## 3. 추천 순위

### 1순위 — Google `gemini-3.1-flash-image` (1K, $0.067 / 88원)
- 이유(공식 문서 근거): 다중 참조 이미지와 멀티턴 편집, "what to change / what to keep" 의미론적 편집에 최적화됐다고 명시. 우리 용도(같은 얼굴 유지 + 특정 부위만 변경)와 정확히 같은 문제를 푸는 모델입니다.
- 중간 수수료 없음(직결), 한국·UAE 카드로 결제 가능, SynthID 워터마크 자동 삽입.
- 하루 60장 상한 = **최대 $4.02/일 (약 5,300원)**, 월 최대 약 $121 (약 16만 원). 트래픽이 없으면 0원.

### 2순위 — Google `gemini-nano-banana-3` (1K, $0.0336 / 44원)
- **정확히 절반 가격**의 최신 모델. 1K·2K·4K·8K, 알파 투명, 레이어 분해 등 기능이 더 많음.
- 다만 문서상 "다중 참조·멀티턴 편집에 최적화"라는 표현은 3.1 Flash Image 쪽에 붙어 있습니다.
- **첫 테스트에서 1순위와 사진 1장으로 비교한 뒤 교체**하는 것이 맞습니다. `MODEL` 한 줄만 바꾸면 됩니다.

### 3순위(대안 경로) — fal `nano-banana-2/edit` ($0.08 / 106원)
- Google 결제가 막힐 때의 우회로. 카드 충전만으로 즉시 시작, 문서·에러 메시지가 명확.
- 같은 Gemini 3.1 Flash Image 아키텍처라 결과물 계열이 같고, 대신 장당 19원 비쌉니다.

### 보류 — OpenAI `gpt-image-2`
- medium $0.053으로 1순위보다 18원 싸지만,
  - 조직 인증(신분증) 요구 가능 → 정현님 계정 준비 부담
  - high로 올리면 $0.211(278원)로 4배
  - `gpt-image-2.5/2.6`은 장당 가격이 공식 표로 없어 비용 예측이 안 됨
- **얼굴 미세 편집 품질은 실측 전이므로 "싸다"만으로 1순위로 두지 않았습니다.**

### 보류 — fal `flux-pro/kontext` ($0.04 / 53원)
- 가장 싸지만 공식 문서의 강점은 "character consistency(캐릭터 일관성)"이고, 눈밑 지방·모공 같은 **임상적 미세 변화**에 특화됐다는 근거가 없습니다.

> **결정에 필요한 한 가지**: 위 1·2순위 + fal 3종을 **같은 사진 1장으로 1회씩** 돌려보면 끝납니다.
> 비용은 5장 × 약 100원 = **500원 이하**입니다. 이 비교가 끝나면 "품질 vs 가격"이 사실로 확정됩니다.

---

## 4. 정현님이 준비하실 것 (체크리스트)

### 필수 (1순위 경로)
- [ ] **Google AI Studio API 키** — `aistudio.google.com` → Get API key (무료)
- [ ] **Google Cloud 결제 연결 + $5 선불** — 카드(UAE 발급 가능). 이게 "무료 티어 없음"의 실체입니다.
- [ ] **Cloudflare 계정** (무료) — Workers 배포용. 카드 등록 없이 무료 플랜 사용.

### 대안 (Google 결제가 막힐 때)
- [ ] **fal.ai 계정 + 크레딧 $10 충전** → `FAL_KEY`
- [ ] 워커 설정에서 `PROVIDER = "fal"`, `MODEL = "fal-ai/nano-banana-2/edit"` 로 두 줄 변경

### 선택
- [ ] `ADMIN_TOKEN` (통계 조회용 임의 문자열)
- [ ] `IP_SALT` (IP 해시용 임의 문자열 — 배포 전 교체)

---

## 5. 아키텍처

```
[브라우저]  정적 사이트 (GitHub Pages) — API 키 없음
   │  POST /api/simulate  { image, treatments[], consent }
   ▼
[Cloudflare Worker]  ← 여기에만 API 키가 있음
   ├─ ① 본문·이미지 크기 검증 (1024px·2.5MB)
   ├─ ② 분당 6회 버스트 제한
   ├─ ③ Durable Object 쿼터: IP해시 1일 2회 / 전체 60장 / $4 상한
   ├─ ④ 시술 14종 → 정밀 프롬프트 조립
   └─ ⑤ Gemini(기본) / OpenAI / fal / Replicate 호출
   ▼
[결과 base64]  → 브라우저 오버레이 캔버스에 표시 (2D 파이프라인은 그대로)
```

### 비용 폭탄 방어 5중
| # | 장치 | 기본값 | 막는 것 |
|---|---|---|---|
| 1 | IP(해시)당 1일 무료 | 2회 | 한 사람이 새로고침으로 수십 장 뽑기 |
| 2 | 전체 1일 생성 수 | 60장 | 트래픽 급증 |
| 3 | 전체 1일 지출 상한 | $4.00 | 단가 변동·환율 |
| 4 | 분당 버스트 | 6회/IP | 연타 매크로 |
| 5 | 실패 시 환불 | 자동 | 오류인데 횟수만 소모 |
| + | 입력 상한 | 1024px / 2.5MB | 토큰·대역폭 폭탄 |

### 왜 KV가 아니라 Durable Object인가
- Cloudflare **KV 무료**: 서로 다른 키 쓰기 **1,000회/일**. 방문자마다 일일 카운터를 쓰면 **하루 1,000명에서 정지**합니다.
- **Durable Object 무료**: 요청 100,000/일, row 쓰기 100,000/일. 카운터 용도에 정확히 맞고, 객체 1개가 요청을 직렬 처리해 경쟁 조건이 없습니다.
- Worker 무료: 요청 100,000/일, CPU 10ms/요청 (네트워크 대기는 CPU에 안 잡히므로 프록시에 충분).

---

## 6. 반드시 알아야 할 리스크 (팩트)

1. **Gemini 출력물에는 SynthID 워터마크가 자동 삽입**됩니다(공식 문서 명시). "워터마크 없는 깨끗한 이미지"가 아닙니다.
2. **초상권·동의**: OpenAI 사용 정책은 "누군가의 실사 이미지를 동의 없이, 진위를 혼동시키는 방식으로 사용"을 금지합니다. → 본인/동의 체크박스를 **필수**로 넣었습니다(동의 없으면 서버가 400으로 거절).
3. **미성년자**: OpenAI는 아동 실사 이미지 편집을 제한합니다. 아이 사진을 올리면 거부될 수 있습니다.
4. **의료광고 리스크**: AI 생성 비포·애프터를 "병원 실제 사례"처럼 표기하면 국내 의료광고 규정 문제가 될 수 있습니다. 화면에 "참고용 시뮬레이션·실제 시술 결과 아님"을 고정 표기했습니다.
5. **사이트 문구 충돌**: 현재 라이브 사이트는 "사진은 서버로 전송·저장되지 않습니다"라고 단정합니다. AI 모드를 켜면 이 문장이 **거짓이 됩니다.** `DEPLOY_AI.md`에 교체 문구를 넣어뒀습니다. AI 모드를 안 켜면 지금 그대로 두면 됩니다.
6. **무료 티어 없음** → 사용자가 늘면 비용이 선형으로 늘어납니다. 광고·제휴·유료 전환 없이 무제한 무료를 열면 적자입니다. 그래서 기본값을 "1인 2회/일, 전체 60장/일"로 잠갔습니다.

---

## 7. 출처 (전부 2026-12-09 확인)

- OpenAI 이미지 생성 가이드(모델·편집·gpt-image-1 종료·토큰 과금): https://developers.openai.com/api/docs/guides/image-generation
- OpenAI 가격표(이미지 토큰 $8/$30, gpt-image-2 장당 표): https://developers.openai.com/api/docs/pricing
- OpenAI 조직 인증: https://help.openai.com/en/articles/10910291-api-organization-verification
- OpenAI 선불 결제(최소 $5·자동충전 기본 ON·1년 만료): https://help.openai.com/en/articles/8264644-setting-up-and-managing-prepaid-api-billing
- OpenAI 지원 국가(한국·UAE 포함): https://help.openai.com/articles/5347006-openai-api-supported-countries-and-territories
- Gemini 가격표(모델별 장당 가격·Free Tier "Not available"): https://ai.google.dev/gemini-api/docs/pricing
- Gemini rate limits(무료 "Not supported"·Tier1 $5): https://ai.google.dev/gemini-api/docs/rate-limits
- Gemini 이미지 생성 가이드(모델 목록·interactions API·SynthID): https://ai.google.dev/gemini-api/docs/image-generation
- fal Nano Banana 2 Edit(장당 $0.08·해상도 배율): https://fal.ai/models/fal-ai/nano-banana-2/edit
- fal Nano Banana Pro Edit($0.15): https://fal.ai/models/fal-ai/nano-banana-pro/edit
- fal GPT Image 2 Edit(사이즈·품질별 표): https://fal.ai/models/openai/gpt-image-2/edit
- fal FLUX.1 Kontext pro($0.04): https://fal.ai/models/fal-ai/flux-pro/kontext
- fal FAQ(무료 크레딧 API 불가·동시성): https://docs.fal.ai/model-apis/faq/
- Replicate nano-banana-2(1K $0.067·실행 로그 24.8초): https://replicate.com/google/nano-banana-2
- Replicate 선불 크레딧: https://replicate.com/docs/topics/billing/prepaid-credit
- Cloudflare Workers 한도(무료 100k/일·CPU 10ms): https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare KV 한도(무료 쓰기 1,000/일): https://developers.cloudflare.com/kv/platform/limits/
- Cloudflare Durable Objects(무료 플랜 SQLite·100k/일): https://developers.cloudflare.com/durable-objects/platform/pricing/
- Cloudflare Rate Limiting 바인딩: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
