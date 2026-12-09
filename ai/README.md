# ai-mode.js — 프론트 연동 (선택 기능)

`app.js`를 **한 줄도 수정하지 않고** AI 결과를 얹는 애드온입니다.

## 왜 이렇게 만들었나

`app.js`는 IIFE 안에 상태(`S`)를 숨기고 있어서 외부에서 "현재 사진"이나 "선택된 시술"을 직접 읽을 수 없습니다.
그래서 **화면(DOM)에서 읽고, 화면 위에 따로 그립니다.**

| 필요한 것 | 가져오는 방법 |
|---|---|
| 현재 사진 | `#cvBefore` (이미 `faceCrop`으로 잘린, 사용자가 보는 그 프레임) → 1024px JPEG로 축소 |
| 선택된 시술 | `.switch[aria-pressed="true"]` 의 `data-sw` |
| 비교 슬라이더 위치 | `#cvAfter` 의 inline `clip-path` 를 MutationObserver로 감시 → 오버레이에 그대로 복사 |
| 결과 표시 | `#compareFrame` 안에 `.ai-overlay` 캔버스 (z-index 2, pointer-events none) |

덕분에 2D 보정 파이프라인(`drawPreview`/`applyClip`)은 전혀 건드리지 않고, 사용자가 시술을 켜고 끄거나
사진을 바꿔도 기존 화면이 깨지지 않습니다.

## 동작

1. `window.FACE_QUOTE_AI.workerUrl` 이 비어 있으면 **아무것도 하지 않음**(스크립트만 있어도 무해)
2. 로드 시 `GET /api/quota` 로 "오늘 무료 N회 남음" 표시
3. 버튼 → 동의 체크 확인 → 시술 1개 이상 확인 → 사진 축소 → `POST /api/simulate`
4. 진행 오버레이(경과 초 표시) → 결과를 오버레이 캔버스에 그림 → 슬라이더와 클립 동기화
5. **시술 선택이 바뀌면 이전 결과를 숨기고** "다시 생성" 안내 (다른 조합의 결과가 남지 않게)
6. 429/오류는 한국어 안내 + 남은 횟수 갱신

## 설치 (2줄)

`index.html`에서 `app.js` 스크립트 **앞**에:

```html
<script>window.FACE_QUOTE_AI={workerUrl:'https://face-quote-ai.<계정>.workers.dev'};</script>
<script src="ai-mode.js" defer></script>
```

`workerUrl:''` → 기능 꺼짐(= 현재 라이브와 동일).

## 함께 고쳐야 하는 문구

AI 모드가 켜지면 "사진은 서버로 전송되지 않는다"는 기존 문구가 사실과 달라집니다.
`../DEPLOY_AI.md` §2-3 의 3곳을 반드시 교체하세요 (히어로 조건, meta description, "사진은 어디로 가나요" 문단).

## 화면에 들어가는 고지

- "AI 생성 이미지는 시술 결과를 예측한 참고용 시뮬레이션이며 실제 시술 결과·병원 사례가 아닙니다."
- "이 사진은 본인 또는 사용에 동의를 받은 사람의 사진입니다." (체크 필수, 서버도 `consent:true` 없으면 400)

## 검증한 것 (2026-12-09, 라이브 페이지에서 실제 실행)

- 예시 사진 로드 → 시술 1개 선택 → 동의 체크 → 생성 → **오버레이 표시, 크기 440×499 일치**
- `#cvAfter` clip-path `inset(0px 0px 0px 0%)` 와 오버레이 clip-path **동일하게 동기화**
- 결과 후 "오늘 무료 2회 → 1회" 갱신, "AI 결과 숨기기" 토글 생성
- 시술 추가 선택 시 오버레이 자동 숨김 + "시술 선택이 바뀌었습니다" 안내
- 콘솔 에러 0
