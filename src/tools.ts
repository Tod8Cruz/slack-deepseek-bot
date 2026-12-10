import type { Env } from "./env";
import { readChannel, readThread, type SlackMessage } from "./slack";
import { appendRows, listSheets, readRange, updateRange } from "./sheets";

/** 도구가 실행될 때 알아야 하는 "지금 어디서 불렸나" 정보 */
export interface ToolContext {
  env: Env;
  channel: string;
  threadTs: string;
}

/**
 * DeepSeek에게 보여줄 도구 목록 (OpenAI function calling 형식).
 * description 이 곧 프롬프트다 — 모델은 이 설명만 보고 언제 무엇을 부를지 정한다.
 */
export function toolDefinitions(env: Env) {
  const tools: any[] = [
    {
      type: "function",
      function: {
        name: "read_slack_messages",
        description:
          "지금 대화 중인 슬랙 스레드 또는 채널의 메시지를 읽는다. '위 내용 요약해줘', '아까 누가 뭐라고 했지' 처럼 맥락이 필요할 때 사용.",
        parameters: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              enum: ["thread", "channel"],
              description: "thread = 현재 스레드 전체, channel = 현재 채널의 최근 메시지",
            },
            limit: { type: "integer", description: "가져올 메시지 수 (기본 20, 최대 100)" },
          },
          required: ["scope"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_sheet_tabs",
        description: "연결된 구글 시트의 탭 이름과 크기를 조회한다. 어떤 범위를 읽어야 할지 모를 때 먼저 호출.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "read_sheet",
        description: "구글 시트의 범위를 읽는다. 첫 행은 보통 헤더다.",
        parameters: {
          type: "object",
          properties: {
            range: { type: "string", description: "A1 표기 범위. 예: '시트1!A1:F50', '주문!A:D'" },
          },
          required: ["range"],
        },
      },
    },
  ];

  if (env.ALLOW_SHEET_WRITE === "true") {
    tools.push({
      type: "function",
      function: {
        name: "append_sheet_rows",
        description:
          "구글 시트 표의 맨 아래에 행을 추가한다. 사용자가 명시적으로 기록/추가를 요청했을 때만 사용. 추가 전 read_sheet로 헤더 순서를 확인할 것.",
        parameters: {
          type: "object",
          properties: {
            range: { type: "string", description: "탭 이름 또는 '탭!A:F'" },
            values: {
              type: "array",
              description: "추가할 행들. 각 행은 헤더 순서에 맞춘 셀 값 배열",
              items: { type: "array", items: { type: "string" } },
            },
          },
          required: ["range", "values"],
        },
      },
    });
    tools.push({
      type: "function",
      function: {
        name: "update_sheet_range",
        description:
          "구글 시트의 기존 셀 값을 덮어쓴다 (예: 특정 행의 상태 열을 '완료'로 변경). 사용자가 명시적으로 수정/변경을 요청했을 때만 사용. " +
          "반드시 먼저 read_sheet로 대상 행을 찾아 행 번호와 열 위치를 확인한 뒤, 바꿀 셀만 최소 범위로 지정할 것. " +
          "새 행을 추가할 때는 이 도구가 아니라 append_sheet_rows를 쓴다. 헤더 행은 사용자가 요청하지 않는 한 수정하지 않는다.",
        parameters: {
          type: "object",
          properties: {
            range: {
              type: "string",
              description: "덮어쓸 범위(A1 표기). values 크기와 맞출 것. 예: '주문!E5' (셀 하나), '주문!D5:E5' (한 행의 두 셀)",
            },
            values: {
              type: "array",
              description: "새 값. 2차원 배열(행 → 셀). 예: [[\"완료\"]], [[\"홍길동\", \"완료\"]]",
              items: { type: "array", items: { type: "string" } },
            },
          },
          required: ["range", "values"],
        },
      },
    });
  }
  return tools;
}

function formatMessages(msgs: SlackMessage[]): string {
  return msgs.map((m) => `[${m.user ?? m.bot_id ?? "unknown"}] ${m.text}`).join("\n");
}

/**
 * read_sheet 결과에 실제 시트 행 번호를 붙인다. update_sheet_range 는 정확한 행 번호가 필요한데,
 * 모델에게 배열 인덱스로 행 번호를 계산하게 하면 off-by-one 실수가 잦다.
 * range 는 Google이 정규화한 값 (예: "주문!A1:F37", "'내 시트'!B3:D10").
 */
export function formatRows(range: string, rows: string[][], max: number): string {
  const m = range.match(/!\$?([A-Z]+)\$?(\d+)/);
  const startCol = m?.[1] ?? "A";
  const startRow = m ? Number(m[2]) : 1;
  const lines = rows.slice(0, max).map((r, i) => `${startRow + i}행: ${JSON.stringify(r)}`);
  const head = `범위: ${range} (각 행의 첫 셀 = ${startCol}열)`;
  const tail = rows.length > max ? `\n(총 ${rows.length}행 중 ${max}행만 표시)` : "";
  return `${head}\n${lines.join("\n") || "(빈 범위)"}${tail}`;
}

/** 모델이 넘긴 values 가 2차원 배열인지 확인 (잘못된 모양이면 Sheets API 대신 여기서 바로 에러) */
function checkValues(values: unknown): string[][] {
  if (!Array.isArray(values) || !values.length || !values.every(Array.isArray)) {
    throw new Error('values 는 2차원 배열이어야 합니다. 예: [["완료"]]');
  }
  return values as string[][];
}

/** 모델이 고른 도구를 실제로 실행. 결과는 문자열로 돌려줘서 그대로 모델에게 전달한다. */
export async function runTool(name: string, args: any, ctx: ToolContext): Promise<string> {
  const { env } = ctx;
  switch (name) {
    case "read_slack_messages": {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const msgs =
        args.scope === "channel"
          ? await readChannel(env, ctx.channel, limit)
          : await readThread(env, ctx.channel, ctx.threadTs, limit);
      return formatMessages(msgs) || "(메시지 없음)";
    }
    case "list_sheet_tabs":
      return JSON.stringify(await listSheets(env));
    case "read_sheet": {
      const { range, values: rows } = await readRange(env, String(args.range));
      // 너무 큰 결과는 모델 컨텍스트를 낭비하므로 자른다
      const MAX = 200;
      return formatRows(range, rows, MAX);
    }
    case "append_sheet_rows":
      if (env.ALLOW_SHEET_WRITE !== "true") return "쓰기 권한이 꺼져 있습니다.";
      return JSON.stringify(await appendRows(env, String(args.range), checkValues(args.values)));
    case "update_sheet_range":
      if (env.ALLOW_SHEET_WRITE !== "true") return "쓰기 권한이 꺼져 있습니다.";
      return JSON.stringify(await updateRange(env, String(args.range), checkValues(args.values)));
    default:
      return `알 수 없는 도구: ${name}`;
  }
}
