# Slack-Bot

슬랙 @멘션 → Cloudflare Worker → DeepSeek 에이전트(도구: 슬랙 메시지 읽기, 구글 시트 목록/읽기/추가/수정) → 스레드 답장.
설치·배포 가이드는 [README.md](README.md).

## 규칙

- 패키지 매니저는 pnpm. pnpm 11은 빌드 스크립트를 기본 차단하므로 `pnpm-workspace.yaml` 의 `allowBuilds`(esbuild, workerd)를 지우지 말 것.
- 비밀값은 `wrangler secret put` / 로컬은 `.dev.vars` (gitignore됨). wrangler.jsonc 의 `vars` 에는 공개값만.
- 사용자가 ".env 넣었으니 (5단계) 진행해줘" 하면: `pnpm run secrets` → 성공 시 `pnpm run deploy` → 출력의 client_email 로 시트 공유 여부를 상기시키고 README 6단계 안내. **`.env`·키 JSON 을 cat/Read 로 열지 말 것** (값이 대화 로그에 남는다). 검사 실패 메시지만 보고 무엇을 고칠지 알려 준다.
- DeepSeek는 OpenAI 호환 `/chat/completions`. 모델명은 `DEEPSEEK_MODEL` var로만 바꾼다 (코드에 하드코딩 금지).
- googleapis npm은 Worker에서 안 돈다 → [src/sheets.ts](src/sheets.ts) 가 WebCrypto로 서비스계정 JWT 직접 서명.

## 작업 이력

### 2026-12-06 — 초기 구축
- 프로젝트 골격 생성: `src/{index,agent,tools,slack,sheets,env}.ts`, `wrangler.jsonc`, `slack-app-manifest.yaml`, README 가이드.
- 검증한 것: `tsc --noEmit` 통과 / `wrangler dev` 로 url_verification(정상 서명 → challenge 반환, 잘못된 서명 → 401) 확인 /
  가짜 RSA 키로 JWT 서명·토큰 교환 요청까지 정상 (Google이 `account not found` 로 응답 = 서명 형식 OK).
- **검증 안 된 것**: 실제 Slack 워크스페이스·DeepSeek 키·구글 시트로 end-to-end 미테스트.
- 지뢰:
  - DeepSeek 모델명: `deepseek-chat`/`deepseek-reasoner` 는 2026-07-24 폐기 예정으로 공지됨 → 기본값 `deepseek-v4-flash`. 400/404 나면 공식 문서에서 현재 모델명 확인.
  - thinking 모드 모델은 tool 호출 사이에 `reasoning_content` 를 되돌려줘야 할 수 있어서, agent.ts 는 assistant 메시지를 **통째로** messages 에 push 한다. 필드만 골라 담도록 "정리"하지 말 것.
  - 실제 배포 시 Request URL 검증이 실패했던 원인: Signing Secret 자리에 다른 자격증명(Client Secret 등)을 넣음. Worker는 401을 돌려주고, Slack은 "challenge 값으로 응답하지 않았다"고만 표시한다 → 재등록으로 해결 (2026-12-06).
  - `waitUntil` 은 응답 후 최대 30초. 도구 호출이 많은 요청은 잘릴 수 있음 → 필요 시 Queues로 이전.

### 2026-12-06 — 스레드 후속 반응 추가
- 멘션 → 스레드 답장 후, 같은 스레드의 멘션 없는 메시지에도 "필요해 보이면" 반응하도록 변경.
- `src/filters.ts`(신규): 후속 메시지 1차 필터 — 스레드 답글만, 봇/수정/삭제 제외, 봇 멘션 포함 시 제외(app_mention과 중복 방지), 타인 `<@U…>`·그룹 `<!subteam^…>` 멘션 시 제외.
- `src/index.ts`: `message` 이벤트 처리 추가. 봇 참여 여부는 `conversations.replies` 로 스레드를 읽어 봇 user ID(`payload.authorizations[0].user_id`)의 메시지가 있는지로 판단 — KV 없음. 스레드 안 멘션 시에도 스레드 기록을 맥락으로 넘김.
- `src/agent.ts`: `runAgent(input, ctx)` 시그니처 변경(mode: mention|followup, transcript). 후속 모드에서 모델이 `NO_REPLY` 출력 시 null → 아무것도 안 올림. 후속 모드 오류는 스레드에 노출하지 않고 로그만.
- 슬랙 앱 설정에 `message.channels`, `message.groups` bot event 추가 필요 (manifest 반영함, 스코프는 기존 것으로 충분).
- 검증: tsc 통과, 필터 단위 케이스 8건 통과, 배포 완료. 실제 슬랙 후속 대화 동작은 사용자 확인 대기.
- 지뢰:
  - 스레드 답글이 연달아 빠르게 오면 각각 처리되어 답이 2개 달릴 수 있음 (잠금 없음).
  - `conversations.replies` 는 오래된 순 첫 200개만 읽음 → 200개 넘는 긴 스레드는 최신 맥락이 빠짐.
  - Slack은 Marketplace 외 "배포형" 앱의 conversations.replies/history 호출 한도를 크게 낮춤. 워크스페이스 내부용 앱이면 해당 없음 — 다른 워크스페이스에 배포하게 되면 KV 기반 참여 기록으로 바꿀 것.
  - **Slack Web API 요청은 form-urlencoded 로** (`src/slack.ts` slackApi). JSON 본문은 쓰기 메서드만 받고 `conversations.replies/history` 는 `invalid_arguments` 로 실패한다 — 실제로 이 버그로 후속 반응·read_slack_messages 가 깨졌었음. JSON으로 "정리"하지 말 것.
  - `wrangler secret put`·`deploy` 로 새 버전이 올라가면 실행 중인 `wrangler tail` 이 조용히 끊긴다 → 배포 후 tail 재시작.

### 2026-12-06 — 스레드 맥락: 본글 항상 유지
- `src/index.ts` `toTranscript(thread, threadTs, currentTs, botUserId)`: 본글(ts === threadTs)을 `[본글 · U…]` 로 항상 맨 앞에 두고, 답글은 최근 29개 + 생략 개수 표시. 이전엔 단순 `slice(-30)` 이라 31개 넘는 스레드에서 본글이 잘렸음.
- 검증: tsc 통과, 5개/50개 스레드 단위 테스트(본글 유지·생략 표시·현재 메시지 제외) 통과, 배포.
- 남은 한계: `readThread` 가 오래된 순 첫 200개만 읽으므로 200개 넘는 스레드는 "최근 29개"가 실제 최신이 아님 (페이지네이션 미구현).

### 2026-12-08 — 시트 셀 수정 도구 추가
- `src/sheets.ts`: `updateRange()` 추가 (Sheets `values.update` PUT, `USER_ENTERED`). `readRange()` 반환값을 `{ range, values }` 로 변경 — Google이 정규화한 실제 범위가 필요해서.
- `src/tools.ts`: `update_sheet_range` 도구 추가 (`ALLOW_SHEET_WRITE=true` 일 때만 노출). `read_sheet` 결과를 `N행: [...]` 형식으로 바꿔 실제 시트 행 번호를 붙임(`formatRows`). values 2차원 배열 검증(`checkValues`)을 append/update 공통 적용.
- `src/agent.ts`: `MAX_STEPS` 6 → 10. 시스템 프롬프트에 "수정 전 read_sheet로 행 확인, 애매하면 되묻기, 바꾼 셀을 전/후로 보고" 규칙 추가.
- 검증: tsc 통과, `formatRows` 케이스 3건(A1 시작 / `'내 시트'!B5` 시작+잘림 / 빈 범위) 통과. **실제 시트 수정 end-to-end 미테스트, 미배포.**
- 지뢰:
  - `read_sheet` 출력 형식이 JSON 배열 → `N행: [...]` 텍스트로 바뀜. 모델이 행 번호를 계산하지 않고 그대로 쓰게 하려는 것이니 배열로 되돌리지 말 것.
  - 행 번호는 응답의 `range` 시작 셀 기준으로 매긴다. Sheets API가 범위 중간의 빈 행은 `[]` 로 채워 주므로 번호가 밀리지 않는다고 가정 — 시작 쪽 빈 행 처리는 미검증.
  - 되돌리기(undo) 없음. 잘못 바뀌면 구글 시트 "버전 기록"으로 복구.
  - 단계가 10까지 늘었지만 `waitUntil` 30초 제한은 그대로 → 큰 시트에서 여러 건 수정은 잘릴 수 있음.

### 2026-12-10 — 시트 쓰기 기능 배포
- 12-08에 작성한 `update_sheet_range`(+ 기존 `append_sheet_rows`)를 `ALLOW_SHEET_WRITE=true` 상태로 배포함 (Version 3501ac45). tsc 통과.
- README: 무료 Gmail 계정 사용 가능 안내, Workspace 키 생성 차단 정책, "동작 원리 4. 시트 쓰기" 섹션(행 번호, USER_ENTERED, 버전 기록으로 복구), 403(뷰어 공유) 문제 해결 행 추가.
- **검증 안 된 것**: 실제 슬랙에서 추가·수정 end-to-end 미테스트.
- 지뢰:
  - Sheets/Drive API로는 "이름 붙인 버전(저장 지점)"을 만들 수 없음. Drive `revisions.keepForever` 는 바이너리 파일 전용이라 구글 시트에는 안 됨. 서비스 계정으로 `files.copy` 스냅샷을 뜨면 서비스 계정 저장 용량이 0이라 실패(공유 드라이브가 아니면). 되돌리기가 필요하면 수정 전 값을 로그 탭에 남기는 방식이 현실적인 대안.

### 2026-12-10 — 비밀값 등록 자동화 (.env → wrangler secret bulk)
- `scripts/push-secrets.mjs`(신규) + `pnpm run secrets`: `.env` 파싱 → 형식 검사(xoxb-, sk-, Signing Secret 32자리 hex, 서비스계정 JSON 구조) → 마스킹 출력 → `wrangler secret bulk` 에 stdin JSON 으로 전달. `--check` 는 검사만.
- `.env.example`(신규), `.gitignore` 에 `.env` 추가, README 5단계를 ".env 채우고 Claude에게 진행 요청" 흐름으로 교체(수동 방식은 접힘 섹션에 유지).
- 검증: 가짜 값(+생성한 RSA 키)으로 `--check` 통과/실패 케이스 확인. **실제 `secret bulk` 업로드는 미실행** (.env 아직 없음).
- 지뢰:
  - Signing Secret 과 Client Secret 은 둘 다 32자리 hex 라 형식 검사로 구분 불가 → 12-06 의 Request URL 실패 원인은 여전히 사람이 확인해야 함.
  - wrangler v4 는 `wrangler dev` 때 `.env` 도 자동 로드한다(`.dev.vars` 가 있으면 그쪽 우선). `GOOGLE_SERVICE_ACCOUNT_FILE` 은 경로라 Worker 가 못 쓰므로, 로컬 dev 는 여전히 `.dev.vars` 에 한 줄 JSON 이 필요.

### 2026-12-10 — GitHub 공개 저장소 생성
- 이 폴더만 독립 git 저장소로 init → https://github.com/Tod8Cruz/slack-deepseek-bot (**public**). 상위 edu-contents 는 git 이 아님.
- `.gitignore` 에 `.gstack/`(로컬 도구 토큰), `prompt-logs/`(세션 기록, 무관 파일 섞임) 추가.
- README·`docs/demo.png`·`README.pdf` 에 `SHEET_ID`(wrangler.jsonc)와 데모 시트 화면이 공개됨 — 시트 공유 설정은 서비스 계정·본인만 유지할 것.
- 지뢰: `README.pdf` 는 README 스냅샷. README 고치면 make-pdf 로 재생성 (mermaid `<b>`, `<details>` 는 임시 사본에서 걷어내고 렌더해야 깨지지 않음).
