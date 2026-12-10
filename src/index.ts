import type { Env } from "./env";
import { postMessage, readThread, stripMention, updateMessage, verifySlackSignature, type SlackMessage } from "./slack";
import { runAgent } from "./agent";
import { isThreadFollowup } from "./filters";

/**
 * Cloudflare Worker 진입점 — Slack Events API 수신기.
 *
 * 핵심 제약: Slack은 3초 안에 200 응답이 없으면 실패로 보고 같은 이벤트를 재전송한다.
 * LLM 호출은 3초를 넘기 쉬우므로
 *   → 즉시 200을 돌려주고, 실제 작업은 ctx.waitUntil() 로 백그라운드에서 계속한다.
 *
 * 받는 이벤트 두 가지:
 *   - app_mention       : @deepseek-agent 로 직접 불림 → 항상 답한다
 *   - message.channels/groups : 스레드 답글 → 봇이 참여 중인 스레드이고, 답이 필요해 보일 때만 답한다
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method !== "POST") return new Response("Slack bot is running", { status: 200 });

    const rawBody = await req.text();
    if (!(await verifySlackSignature(req, rawBody, env.SLACK_SIGNING_SECRET))) {
      return new Response("invalid signature", { status: 401 });
    }

    const payload = JSON.parse(rawBody);

    // ① Slack 앱 설정에서 Request URL 을 처음 등록할 때 오는 확인 요청
    if (payload.type === "url_verification") {
      return new Response(payload.challenge, { headers: { "Content-Type": "text/plain" } });
    }

    // ② 재전송 이벤트는 무시 (이미 처리 중이므로 중복 답변 방지)
    if (req.headers.get("X-Slack-Retry-Num")) return new Response("ok");

    if (payload.type === "event_callback") {
      const event = payload.event;
      // 이 이벤트를 받은 봇 자신의 user ID (Slack이 페이로드에 넣어 준다)
      const botUserId: string | undefined = payload.authorizations?.[0]?.user_id;

      if (event?.type === "app_mention" && !event.bot_id) {
        ctx.waitUntil(handleMention(env, event, botUserId));
      } else if (isThreadFollowup(event, botUserId)) {
        ctx.waitUntil(handleThreadFollowup(env, event, botUserId!));
      }
    }
    return new Response("ok");
  },
};

const RECENT_REPLIES = 29; // 본글 1 + 최근 답글 29 = 최대 30개

/**
 * 스레드 메시지를 모델이 읽을 대화 기록 텍스트로.
 * 본글(ts === threadTs)은 스레드가 아무리 길어도 항상 맨 앞에 유지하고, 답글은 최근 29개만.
 * 현재 처리 중인 메시지는 "새 메시지"로 따로 붙으므로 뺀다.
 */
function toTranscript(thread: SlackMessage[], threadTs: string, currentTs: string, botUserId?: string): string {
  const label = (m: SlackMessage) => (m.user && m.user === botUserId ? "나(봇)" : (m.user ?? m.bot_id ?? "unknown"));
  const root = thread.find((m) => m.ts === threadTs);
  const replies = thread.filter((m) => m.ts !== threadTs && m.ts !== currentTs);
  const recent = replies.slice(-RECENT_REPLIES);
  const omitted = replies.length - recent.length;

  const lines: string[] = [];
  if (root && root.ts !== currentTs) lines.push(`[본글 · ${label(root)}] ${root.text}`);
  if (omitted > 0) lines.push(`(… 중간 답글 ${omitted}개 생략 …)`);
  for (const m of recent) lines.push(`[${label(m)}] ${m.text}`);
  return lines.join("\n");
}

async function handleMention(env: Env, event: any, botUserId?: string) {
  const channel: string = event.channel;
  // 스레드 안에서 불렸으면 그 스레드에, 아니면 원 메시지 아래 새 스레드로 답한다
  const threadTs: string = event.thread_ts ?? event.ts;
  const text = stripMention(event.text ?? "");

  const placeholder = await postMessage(env, channel, "생각 중… :hourglass_flowing_sand:", threadTs);
  try {
    // 스레드 안에서 불린 경우 지금까지의 스레드 대화를 맥락으로 함께 넘긴다
    let transcript: string | undefined;
    if (event.thread_ts) {
      const thread = await readThread(env, channel, threadTs, 200);
      transcript = toTranscript(thread.filter((m) => m.ts !== placeholder.ts), threadTs, event.ts, botUserId);
    }
    const answer = await runAgent(
      { mode: "mention", user: event.user, text: text || "안녕!", transcript },
      { env, channel, threadTs },
    );
    await updateMessage(env, channel, placeholder.ts, answer ?? "(답변 없음)");
  } catch (e) {
    console.error(e);
    await updateMessage(env, channel, placeholder.ts, `:warning: 오류가 났어요: ${(e as Error).message}`);
  }
}

async function handleThreadFollowup(env: Env, event: any, botUserId: string) {
  const channel: string = event.channel;
  const threadTs: string = event.thread_ts;

  try {
    const thread = await readThread(env, channel, threadTs, 200);
    // 봇이 한 번도 답하지 않은 스레드면 남의 대화 → 개입하지 않는다
    if (!thread.some((m) => m.user === botUserId)) return;

    const answer = await runAgent(
      { mode: "followup", user: event.user, text: event.text ?? "", transcript: toTranscript(thread, threadTs, event.ts, botUserId) },
      { env, channel, threadTs },
    );
    // 모델이 "답할 필요 없음"으로 판단했으면 조용히 끝낸다 (그래서 '생각 중…' 표시도 안 띄움)
    if (!answer) {
      console.log("followup: no reply needed", event.ts);
      return;
    }
    await postMessage(env, channel, answer, threadTs);
  } catch (e) {
    // 직접 불린 게 아니므로 오류를 스레드에 노출하지 않고 로그만 남긴다
    console.error("followup error", e);
  }
}

