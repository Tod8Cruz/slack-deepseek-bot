#!/usr/bin/env node
// .env 의 비밀값을 검사한 뒤 `wrangler secret bulk` 로 한 번에 등록한다 (README 5단계).
// 값은 화면·디스크에 남기지 않는다: 마스킹해서 보여 주고, wrangler 에는 stdin 으로만 넘긴다.
//
//   pnpm run secrets            # 검사 + 등록
//   pnpm run secrets --check    # 검사만 (등록 안 함)

import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(root, ".env");
const checkOnly = process.argv.includes("--check");

const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

if (!existsSync(envPath)) {
  fail(`.env 가 없습니다: ${envPath}\n  .env.example 을 .env 로 복사해서 값을 채우세요.`);
}
const env = parseEnv(readFileSync(envPath, "utf8"));
const errors = [];
const get = (k) => (env[k] ?? "").trim();
const isPlaceholder = (v) => v === "" || v.endsWith("...") || v.includes("여기에");

// --- Slack / DeepSeek ---
const slackBot = get("SLACK_BOT_TOKEN");
if (isPlaceholder(slackBot)) errors.push("SLACK_BOT_TOKEN 이 비어 있음");
else if (!slackBot.startsWith("xoxb-"))
  errors.push("SLACK_BOT_TOKEN 은 xoxb- 로 시작해야 함 (OAuth & Permissions → Bot User OAuth Token). xoxp-/xapp- 는 다른 토큰");

const signing = get("SLACK_SIGNING_SECRET");
if (isPlaceholder(signing)) errors.push("SLACK_SIGNING_SECRET 이 비어 있음");
else if (!/^[0-9a-f]{32}$/i.test(signing))
  errors.push("SLACK_SIGNING_SECRET 형식이 이상함 (32자리 16진수여야 함). Basic Information → App Credentials → Signing Secret");

const deepseek = get("DEEPSEEK_API_KEY");
if (isPlaceholder(deepseek)) errors.push("DEEPSEEK_API_KEY 가 비어 있음");
else if (!deepseek.startsWith("sk-")) errors.push("DEEPSEEK_API_KEY 는 sk- 로 시작해야 함");

// --- Google 서비스 계정: 파일 경로(권장) 또는 한 줄 JSON ---
let saJson = get("GOOGLE_SERVICE_ACCOUNT_JSON");
const saFile = get("GOOGLE_SERVICE_ACCOUNT_FILE");
if (saFile && !isPlaceholder(saFile)) {
  const p = resolve(root, saFile.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(p)) errors.push(`GOOGLE_SERVICE_ACCOUNT_FILE 경로에 파일이 없음: ${p}`);
  else saJson = readFileSync(p, "utf8");
}
let sa;
if (isPlaceholder(saJson) || saJson.includes('"client_email":"..."')) {
  if (!saFile) errors.push("GOOGLE_SERVICE_ACCOUNT_FILE(키 파일 경로) 또는 GOOGLE_SERVICE_ACCOUNT_JSON 중 하나는 있어야 함");
} else {
  try {
    sa = JSON.parse(saJson);
    if (sa.type !== "service_account") errors.push(`서비스 계정 JSON 의 type 이 service_account 가 아님 (${sa.type})`);
    if (!sa.client_email) errors.push("서비스 계정 JSON 에 client_email 없음");
    if (!String(sa.private_key ?? "").includes("BEGIN PRIVATE KEY")) errors.push("서비스 계정 JSON 에 private_key 없음/손상");
  } catch (e) {
    errors.push(`서비스 계정 JSON 파싱 실패: ${e.message}`);
  }
}

if (errors.length) fail(`.env 검사 실패\n  - ${errors.join("\n  - ")}`);

const mask = (v) => `${v.slice(0, 5)}…${v.slice(-3)} (${v.length}자)`;
console.log("✓ .env 검사 통과");
console.log(`  SLACK_BOT_TOKEN              ${mask(slackBot)}`);
console.log(`  SLACK_SIGNING_SECRET         ${mask(signing)}`);
console.log(`  DEEPSEEK_API_KEY             ${mask(deepseek)}`);
console.log(`  GOOGLE_SERVICE_ACCOUNT_JSON  ${sa.client_email}`);
console.log(`  → 구글 시트를 이 이메일에 '편집자'로 공유했는지 확인 (README 2단계 6번)`);

if (checkOnly) process.exit(0);

const payload = JSON.stringify({
  SLACK_BOT_TOKEN: slackBot,
  SLACK_SIGNING_SECRET: signing,
  DEEPSEEK_API_KEY: deepseek,
  GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(sa),
});
const r = spawnSync("pnpm", ["exec", "wrangler", "secret", "bulk"], {
  cwd: root,
  input: payload,
  stdio: ["pipe", "inherit", "inherit"],
});
if (r.status !== 0) fail("wrangler secret bulk 실패 (위 로그 확인). `pnpm exec wrangler login` 이 안 되어 있으면 먼저 로그인.");
console.log("✓ 비밀값 4개 등록 완료. 이어서 `pnpm run deploy` 로 SHEET_ID 등 설정을 반영하세요.");
