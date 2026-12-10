import { runTool, toolDefinitions, type ToolContext } from "./tools";

/**
 * 에이전트 루프 — 이 파일이 "에이전트"의 전부다.
 *
 *   1. 사용자 메시지 + 도구 목록을 DeepSeek에 보낸다
 *   2. 모델이 tool_calls 를 돌려주면 → 도구를 실행하고 결과를 대화에 붙여 다시 보낸다
 *   3. 모델이 tool_calls 없이 텍스트로 답하면 → 그게 최종 답변
 *
 * DeepSeek API는 OpenAI Chat Completions 형식과 호환된다.
 */

const MAX_STEPS = 10; // 무한 루프 방지 (읽기 → 찾기 → 수정 흐름에 여유. 단 waitUntil 30초 제한은 그대로)

/** 후속 메시지에 답할 필요가 없을 때 모델이 출력하는 신호 */
export const NO_REPLY = "NO_REPLY";

const SYSTEM_PROMPT = `너는 슬랙 워크스페이스에서 일하는 업무 도우미다.
- 요청을 분석하고, 필요하면 도구로 슬랙 메시지나 구글 시트를 확인한 뒤 답한다.
- 추측하지 말고 도구로 확인할 수 있는 건 확인한다. 시트 범위를 모르면 list_sheet_tabs 부터 호출한다.
- 시트에 쓰기(추가·수정)는 사용자가 명시적으로 요청했을 때만 한다.
- 기존 값을 바꾸라는 요청이면 update_sheet_range, 새 행 기록이면 append_sheet_rows 를 쓴다.
- 수정 전에는 반드시 read_sheet 로 대상 행을 찾아 결과에 표시된 행 번호를 그대로 쓴다. 대상이 애매하거나 여러 개로 해석되면 수정하지 말고 되묻는다.
- 수정 후 답변에는 어느 셀을 무엇에서 무엇으로 바꿨는지 적는다 (예: \`주문!E5\` 대기 → 완료).
- 답변은 한국어로, 슬랙 mrkdwn 형식(*굵게*, • 목록, \`코드\`)으로 짧고 명확하게 쓴다. 표는 쓰지 않는다.

메시지는 두 가지 상황으로 온다.
1) [직접 호출] 사용자가 @멘션으로 너를 불렀다 → 반드시 답한다.
2) [스레드 후속] 네가 이미 참여한 스레드에 누군가 새 메시지를 남겼다. 너를 부른 게 아닐 수도 있다.
   다음 경우에만 답한다:
   • 너에게 하는 질문·요청이거나, 네 이전 답변에 대한 후속 질문·정정 요청
   • 슬랙/시트를 확인해야 답할 수 있는 질문이 스레드에 던져졌고 아무도 답하지 않은 경우
   다음 경우에는 답하지 말고 정확히 ${NO_REPLY} 한 단어만 출력한다:
   • "고마워", "ㅇㅋ", "👍" 같은 단순 반응·인사
   • 사람들끼리의 대화, 잡담, 혼잣말, 이미 다른 사람이 답한 질문
   • 네가 덧붙일 새로운 정보가 없는 경우
   애매하면 답하지 않는다 (${NO_REPLY}). 끼어들어서 방해하는 것보다 조용한 게 낫다.`;

export interface AgentInput {
  mode: "mention" | "followup";
  /** 메시지 작성자 Slack user ID */
  user?: string;
  text: string;
  /** 같은 스레드의 이전 대화 (없으면 스레드 밖에서 처음 불린 것) */
  transcript?: string;
}

type Message = Record<string, any>;

async function callDeepSeek(apiKey: string, model: string, messages: Message[], tools: any[]) {
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools, temperature: 0.3 }),
  });
  if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as any;
  return data.choices[0].message as Message;
}

function buildUserContent(input: AgentInput): string {
  const header = input.mode === "mention" ? "[직접 호출]" : "[스레드 후속]";
  const parts = [header];
  if (input.transcript) parts.push(`--- 이 스레드의 이전 대화 ---\n${input.transcript}\n--- 끝 ---`);
  parts.push(`새 메시지 [${input.user ?? "unknown"}]: ${input.text}`);
  return parts.join("\n\n");
}

/** 최종 답변 문자열을 돌려준다. 후속 모드에서 답할 필요가 없으면 null. */
export async function runAgent(input: AgentInput, ctx: ToolContext): Promise<string | null> {
  const { env } = ctx;
  const tools = toolDefinitions(env);
  const messages: Message[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: buildUserContent(input) },
  ];

  for (let step = 0; step < MAX_STEPS; step++) {
    const reply = await callDeepSeek(env.DEEPSEEK_API_KEY, env.DEEPSEEK_MODEL, messages, tools);
    // 모델 응답을 통째로 대화에 붙인다 (thinking 모드의 reasoning_content 도 보존됨)
    messages.push(reply);

    if (!reply.tool_calls?.length) {
      const content = (reply.content ?? "").trim();
      if (input.mode === "followup" && (!content || content.includes(NO_REPLY))) return null;
      return content || "(빈 응답)";
    }

    for (const call of reply.tool_calls) {
      let result: string;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        console.log("tool call", call.function.name, args);
        result = await runTool(call.function.name, args, ctx);
      } catch (e) {
        // 에러도 모델에게 돌려주면 스스로 고쳐서 재시도한다 (예: 범위 오타)
        result = `에러: ${(e as Error).message}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }
  if (input.mode === "followup") return null;
  return "단계가 너무 많아져서 중단했어요. 요청을 조금 더 구체적으로 말씀해 주세요.";
}
