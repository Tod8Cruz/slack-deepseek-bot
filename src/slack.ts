import type { Env } from "./env";

const enc = new TextEncoder();

/**
 * Slack 요청 서명 검증.
 * 서명 = "v0=" + HMAC_SHA256(signing_secret, "v0:{timestamp}:{raw body}")
 * 이걸 안 하면 누구나 Worker URL로 가짜 이벤트를 보내 봇을 조종할 수 있다.
 */
export async function verifySlackSignature(req: Request, rawBody: string, secret: string): Promise<boolean> {
  const ts = req.headers.get("X-Slack-Request-Timestamp");
  const sig = req.headers.get("X-Slack-Signature");
  if (!ts || !sig) return false;
  // 5분 넘은 요청은 재전송 공격으로 간주
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 60 * 5) return false;

  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${ts}:${rawBody}`));
  const expected = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, sig);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Slack Web API 호출 공통 함수 */
// ⚠️ form-urlencoded 로 보낸다. JSON 본문은 chat.postMessage 같은 쓰기 메서드만 받고,
//    conversations.replies/history 같은 읽기 메서드는 JSON으로 보내면 invalid_arguments 가 난다.
export async function slackApi<T = any>(env: Env, method: string, params: Record<string, unknown>): Promise<T> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    body: form, // Content-Type: application/x-www-form-urlencoded 자동 설정
  });
  const data = (await res.json()) as any;
  if (!data.ok) throw new Error(`Slack ${method} 실패: ${data.error}`);
  return data as T;
}

export interface SlackMessage {
  user?: string;
  bot_id?: string;
  text: string;
  ts: string;
}

/** 스레드 전체 읽기 (conversations.replies) */
export async function readThread(env: Env, channel: string, threadTs: string, limit = 50) {
  const data = await slackApi<{ messages: SlackMessage[] }>(env, "conversations.replies", {
    channel,
    ts: threadTs,
    limit,
  });
  return data.messages;
}

/** 채널 최근 메시지 읽기 (conversations.history) — 최신순으로 오므로 시간순으로 뒤집는다 */
export async function readChannel(env: Env, channel: string, limit = 20) {
  const data = await slackApi<{ messages: SlackMessage[] }>(env, "conversations.history", { channel, limit });
  return data.messages.reverse();
}

export async function postMessage(env: Env, channel: string, text: string, threadTs?: string) {
  return slackApi<{ ts: string }>(env, "chat.postMessage", { channel, text, thread_ts: threadTs });
}

export async function updateMessage(env: Env, channel: string, ts: string, text: string) {
  return slackApi(env, "chat.update", { channel, ts, text });
}

/** "<@U012ABC> 안녕" → "안녕" */
export function stripMention(text: string): string {
  return text.replace(/<@[A-Z0-9]+>/g, "").trim();
}
