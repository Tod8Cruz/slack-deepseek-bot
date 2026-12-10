# Slack × DeepSeek 에이전트 (Cloudflare Workers)

슬랙에서 `@deepseek-agent 이번 주 주문 시트 요약해줘` 처럼 멘션하면, DeepSeek가 요청을 분석해서
**슬랙 메시지 읽기 / 구글 시트 읽기·추가·수정** 도구를 스스로 골라 쓰고 스레드에 답하는 봇.

![슬랙 스레드에서 "시트에 위 내용 반영해줘" 요청 → 봇이 구글 시트 상태 셀을 배송완료로 수정한 모습](docs/demo.png)

## 전체 구조

```mermaid
flowchart TD
    U[슬랙 사용자] -->|"@멘션"| S[Slack]
    S -->|"Events API: app_mention"| W["<b>Cloudflare Worker</b><br/>① 서명 검증<br/>② 즉시 200 응답 (3초 규칙)<br/>③ waitUntil 로 백그라운드 작업"]
    W --> D

    subgraph A[에이전트 루프]
        D[DeepSeek API] <-->|tool_calls| T[도구 실행]
    end

    T -->|read_slack_messages| SW[Slack Web API]
    T -->|"list/read/append/update_sheet"| GS[Google Sheets API]
    A --> R["chat.update 로 #quot;생각 중…#quot; → 최종 답변"]
```

| 파일 | 역할 |
|---|---|
| [src/index.ts](src/index.ts) | Worker 진입점. 서명 검증, URL 확인, 멘션 이벤트 → 백그라운드 처리 |
| [src/agent.ts](src/agent.ts) | **에이전트 루프** (DeepSeek 호출 ↔ 도구 실행 반복). 시스템 프롬프트도 여기 |
| [src/tools.ts](src/tools.ts) | 도구 정의(모델이 보는 설명)와 실제 실행 |
| [src/slack.ts](src/slack.ts) | Slack 서명 검증, 메시지 읽기/쓰기 |
| [src/sheets.ts](src/sheets.ts) | 구글 서비스계정 인증(JWT) + Sheets API |
| [slack-app-manifest.yaml](slack-app-manifest.yaml) | 슬랙 앱을 한 번에 만드는 설정 파일 |

---

## 준비물

- Cloudflare 계정 (무료 플랜 OK)
- DeepSeek API 키 — [platform.deepseek.com](https://platform.deepseek.com) → API Keys (충전 필요)
- 슬랙 워크스페이스 앱 설치 권한
- Google Cloud 프로젝트 (무료 — 개인 Gmail 계정으로 충분, 결제 등록 불필요. Sheets API는 사용량 한도만 있고 요금 없음)
- Node + pnpm

## 1단계. 설치

```bash
cd edu-modules/Slack-Bot
pnpm install
pnpm exec wrangler login        # 브라우저로 Cloudflare 로그인
```

## 2단계. 구글 시트 접근 준비 (서비스 계정)

봇은 "사람"이 아니라 **서비스 계정**이라는 로봇 구글 계정으로 시트에 접근한다.

1. [console.cloud.google.com](https://console.cloud.google.com) → 프로젝트 생성(또는 선택)
2. **API 및 서비스 → 라이브러리** → "Google Sheets API" 검색 → **사용**
3. **IAM 및 관리자 → 서비스 계정 → 서비스 계정 만들기** → 이름만 넣고 완료 (역할 부여 불필요)
4. 만든 서비스 계정 클릭 → **키 → 키 추가 → 새 키 만들기 → JSON** → 파일 다운로드
   - ⚠️ 이 파일은 비밀번호와 같다. 저장소에 넣지 말 것
   - 회사(Google Workspace) 계정에서 키 생성이 막히면(`iam.disableServiceAccountKeyCreation` 정책) 관리자에게 예외를 요청하거나, 개인 Gmail로 만든 프로젝트를 쓴다
5. JSON 안의 `client_email`(예: `bot@프로젝트.iam.gserviceaccount.com`)을 복사
6. 사용할 구글 시트를 열고 **공유** → 그 이메일을 **편집자**(읽기만 시킬 거면 뷰어)로 추가
7. 시트 URL에서 ID 복사: `https://docs.google.com/spreadsheets/d/`**`여기가ID`**`/edit`
   → [wrangler.jsonc](wrangler.jsonc) 의 `SHEET_ID` 에 붙여넣기

> **쓰기 기능은 기본으로 켜져 있다** (`wrangler.jsonc` 의 `ALLOW_SHEET_WRITE: "true"`). 이때 쓰려면 6번에서 반드시 **편집자**로 공유해야 한다.
> 쓰기를 막고 싶으면 `"false"` 로 바꾸고 `pnpm run deploy`. 모델에게 쓰기 도구(추가 `append_sheet_rows`·수정 `update_sheet_range`) 자체가 안 보인다.

## 3단계. Worker 배포 (URL 먼저 받기)

슬랙 앱 설정에 Worker URL이 필요하므로 먼저 한 번 배포한다.

```bash
pnpm run deploy
# → https://slack-deepseek-bot.<내-서브도메인>.workers.dev  ← 이 주소 복사
```

## 4단계. 슬랙 앱 만들기

1. [api.slack.com/apps](https://api.slack.com/apps) → **Create New App → From a manifest** → 워크스페이스 선택
2. [slack-app-manifest.yaml](slack-app-manifest.yaml) 내용을 붙여넣되, `request_url` 을 3단계 주소로 바꾼다
   - 이 시점엔 아직 비밀값이 없어 URL 검증이 실패할 수 있다 → 괜찮다, 6단계에서 다시 한다
3. **Basic Information → App Credentials → Signing Secret** 복사
4. **OAuth & Permissions → Install to Workspace** → 설치 후 **Bot User OAuth Token** (`xoxb-…`) 복사

## 5단계. 비밀값 등록

1. [.env.example](.env.example) 을 `.env` 로 복사하고 값을 채운다 (`.env` 는 gitignore 되어 있다)
   - `SLACK_BOT_TOKEN` — 4단계 4번의 `xoxb-…`
   - `SLACK_SIGNING_SECRET` — 4단계 3번 값 (**Client Secret 아님**)
   - `DEEPSEEK_API_KEY` — `sk-…`
   - `GOOGLE_SERVICE_ACCOUNT_FILE` — 2단계에서 받은 키 JSON 파일 경로 (예: `~/Downloads/서비스계정키.json`)
2. Claude Code에게 **".env 넣었으니 5단계 진행해줘"** 라고 하거나, 직접 실행:

```bash
pnpm run secrets           # .env 검사 → 4개 비밀값 한 번에 등록 (wrangler secret bulk)
pnpm run deploy            # SHEET_ID 바꾼 것 반영
```

`pnpm run secrets` 는 등록 전에 형식을 검사한다 — 토큰 접두어(`xoxb-`, `sk-`), Signing Secret 이 32자리 16진수인지,
키 파일이 진짜 서비스 계정 JSON 인지. 값은 앞뒤 몇 글자만 마스킹해 보여 주고 wrangler 에는 stdin 으로만 넘긴다.
등록 없이 검사만 하려면 `pnpm run secrets --check`.

<details><summary>하나씩 수동으로 넣고 싶다면</summary>

```bash
pnpm exec wrangler secret put SLACK_BOT_TOKEN
pnpm exec wrangler secret put SLACK_SIGNING_SECRET
pnpm exec wrangler secret put DEEPSEEK_API_KEY
cat ~/Downloads/서비스계정키.json | pnpm exec wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
```
</details>

## 6단계. 이벤트 URL 연결 & 테스트

1. 슬랙 앱 설정 → **Event Subscriptions** → Request URL 옆 **Retry** (또는 다시 입력) → ✅ Verified
2. 슬랙 채널에서 `/invite @deepseek-agent`
3. 멘션해 보기:
   - `@deepseek-agent 시트에 탭 뭐 있어?`
   - `@deepseek-agent 시트1 내용 요약해줘`
   - (스레드 안에서) `@deepseek-agent 이 스레드 내용 정리해줘`
   - `@deepseek-agent 시트1에 "2026-12-06, 홍길동, 3건" 한 줄 추가해줘`
   - `@deepseek-agent 시트1에서 홍길동 행의 상태를 완료로 바꿔줘` (읽기 → 행 찾기 → 셀 수정)
4. 로그 보기: `pnpm run tail` — 어떤 도구를 어떤 인자로 불렀는지 `tool call` 로그가 찍힌다

## 로컬 개발 (선택)

```bash
cp .dev.vars.example .dev.vars   # 값 채우기
pnpm dev                         # http://localhost:8787
```
슬랙은 localhost에 접근할 수 없으므로 `cloudflared tunnel --url http://localhost:8787` 로 임시 공개 URL을 만들어
Event Subscriptions 에 넣는다. 처음엔 그냥 배포해서 `tail` 로 보는 쪽이 더 쉽다.

---

## 동작 원리, 꼭 알아야 할 것들

**1. 3초 규칙과 `waitUntil`**
Slack은 3초 안에 200 응답을 못 받으면 같은 이벤트를 최대 3번 재전송한다. LLM 호출은 3초를 쉽게 넘으니
Worker는 **바로 `ok`를 돌려주고** `ctx.waitUntil()` 로 뒤에서 작업을 계속한다. 재전송 헤더(`X-Slack-Retry-Num`)가
붙은 요청은 무시해서 답이 두 번 달리는 걸 막는다.

**2. 스레드 후속 반응**
한 번 멘션해서 봇이 답한 스레드에서는, 이후 멘션 없이 올라온 메시지에도 봇이 반응한다.
- 받는 이벤트: `app_mention`(항상 답) + `message.channels`/`message.groups`(스레드 답글)
- 봇이 그 스레드에 답한 적이 있는지는 스레드를 읽어서 확인한다 (별도 저장소 없음)
- 다른 사람·그룹을 `@`로 부른 메시지, 봇 메시지, 수정·삭제는 무시 ([src/filters.ts](src/filters.ts))
- 답할지 말지는 모델이 판단: 필요 없으면 `NO_REPLY` 를 출력하고 봇은 아무것도 올리지 않는다
- 스레드 안에서 불리면 스레드 대화 기록(최근 30개)이 자동으로 프롬프트에 들어간다

**3. 에이전트 = 도구를 고르는 반복문**
[src/agent.ts](src/agent.ts) 는 단순하다: DeepSeek에 대화와 도구 목록을 보내고 → 모델이 `tool_calls` 를 주면
실행해서 결과를 붙여 다시 보내고 → 텍스트로 답하면 끝. 도구를 추가하고 싶으면 [src/tools.ts](src/tools.ts) 에
정의 하나와 `case` 하나만 늘리면 된다. 모델은 **description 만 보고** 도구를 고르므로 설명을 잘 쓰는 게 핵심.

**4. 시트 쓰기 (추가·수정)**
- 쓰기 도구는 2개다: `append_sheet_rows`(표 맨 아래에 행 추가), `update_sheet_range`(기존 셀 덮어쓰기)
- 사용자가 **명시적으로** 추가·수정을 요청했을 때만 쓴다 (시스템 프롬프트 규칙)
- 수정할 때는 먼저 `read_sheet` 로 대상 행을 찾는다. 읽기 결과에 `5행: [...]` 처럼 실제 행 번호가 붙어 있어서 모델이 번호를 계산하다 틀리는 일이 줄어든다
- 대상이 애매하면 고치지 않고 되묻는다. 고친 뒤에는 `주문!E5 대기 → 완료` 처럼 바꾸기 전 값과 후 값을 답한다
- 값은 `USER_ENTERED` 로 들어간다. 시트에 직접 타이핑한 것처럼 `=SUM(...)` 은 수식이 되고, `2026-12-10` 은 날짜로 바뀐다
- **되돌리기 기능은 없다.** 잘못 바뀌면 구글 시트 **파일 → 버전 기록 → 버전 기록 보기** 에서 이전 버전으로 복원한다. 중요한 작업 전에는 같은 메뉴의 **현재 버전 이름 지정** 으로 저장 지점을 만들어 둔다(수동)

**5. 서명 검증**
Worker URL은 공개 주소다. Signing Secret으로 요청 서명을 검증하지 않으면 누구나 가짜 이벤트로 봇을 조종해
시트를 읽거나 쓸 수 있다.

## 문제 해결

| 증상 | 원인 / 해결 |
|---|---|
| Request URL 검증 실패 ("didn't respond with the value of the challenge") | `SLACK_SIGNING_SECRET` 에 **Client Secret / Verification Token 을 잘못 넣은 경우**가 대부분. Basic Information → App Credentials 의 **Signing Secret**(Show 눌러 복사)으로 `wrangler secret put` 다시 → Retry |
| 스레드 후속 메시지에 반응 없음 | Event Subscriptions → Subscribe to bot events 에 `message.channels`(비공개 채널은 `message.groups`) 추가 후 Save. 사람끼리 대화로 판단되면 원래 조용함 → `pnpm run tail` 에서 `no reply needed` 로그 확인 |
| 멘션해도 반응 없음 | 채널에 봇 초대 안 함 / Event Subscriptions에 `app_mention` 없음 / `pnpm run tail` 로 에러 확인 |
| `not_in_channel`, `missing_scope` | 봇을 채널에 초대, 스코프 추가 후 앱 **재설치** |
| `Sheets API 403` | 시트를 서비스 계정 이메일에 공유 안 함. 읽기는 되는데 추가·수정만 403이면 **뷰어로 공유된 것** → 편집자로 바꾸기 |
| `Sheets API 400 Unable to parse range` | 탭 이름 오타. 모델이 보통 `list_sheet_tabs` 로 스스로 고친다 |
| `DeepSeek 400/404 model` | 모델명 변경됨 → [api-docs.deepseek.com](https://api-docs.deepseek.com) 확인 후 `DEEPSEEK_MODEL` 수정 |
| 답이 중간에 끊김/안 옴 | `waitUntil` 은 응답 후 **최대 30초**. 도구를 많이 부르는 요청이면 초과할 수 있다 → 아래 "확장" 참고 |

## 확장 아이디어

- **30초 넘는 작업**: Cloudflare Queues에 이벤트를 넣고 consumer Worker에서 처리 (실행 시간 여유 큼)
- **대화 기억**: 스레드 안 이전 대화를 자동으로 컨텍스트에 넣기 (지금은 모델이 필요하면 `read_slack_messages` 호출)
- **허용 사용자/채널 제한**: `event.user`, `event.channel` 화이트리스트
- **여러 시트**: `SHEET_ID` 고정 대신 도구 인자로 `spreadsheet_id` 받기 (단, 서비스 계정에 공유된 시트만 접근 가능)
