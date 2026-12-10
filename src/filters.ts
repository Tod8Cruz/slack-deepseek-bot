/**
 * 스레드 후속 메시지 필터 — "봇이 들을 만한 메시지인가?"를 Slack API 호출 없이 1차로 거른다.
 * (봇이 그 스레드에 참여했는지는 스레드를 읽어야 알 수 있으므로 index.ts 에서 2차 확인)
 */
export function isThreadFollowup(event: any, botUserId: string | undefined): boolean {
  if (!botUserId) return false;
  if (event.type !== "message") return false;
  // subtype 이 있으면 수정(message_changed)·삭제·봇 메시지·입장 알림 등 → 무시
  if (event.subtype || event.bot_id) return false;
  if (event.user === botUserId) return false;
  // 스레드 안의 답글만 (루트 메시지는 thread_ts 가 없거나 ts 와 같다)
  if (!event.thread_ts || event.thread_ts === event.ts) return false;

  const text: string = event.text ?? "";
  // 봇을 멘션했으면 app_mention 이벤트가 따로 오므로 여기선 무시 (중복 답변 방지)
  if (text.includes(`<@${botUserId}>`)) return false;
  // 다른 사람(<@U…>)이나 사용자 그룹(<!subteam^…>)을 명시적으로 불렀으면 그 사람에게 한 말 → 무시
  if (/<@[A-Z0-9]+>/.test(text) || text.includes("<!subteam^")) return false;
  return true;
}
