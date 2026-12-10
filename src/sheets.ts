import type { Env } from "./env";

/**
 * Google Sheets 접근 — 서비스 계정 방식.
 *
 * 흐름: 서비스계정 JSON의 private_key로 JWT 서명 → Google OAuth 토큰 엔드포인트에서
 *       access_token 교환(1시간 유효) → Sheets REST API 호출.
 * googleapis npm 패키지는 Node 전용 API에 의존해서 Worker에서 안 돌기 때문에,
 * WebCrypto로 직접 서명한다. (코드는 이게 전부다.)
 */

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

// Worker 인스턴스가 살아있는 동안 토큰 재사용
let cached: { token: string; exp: number } | null = null;

function b64url(input: ArrayBuffer | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

async function getAccessToken(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - 60 > now) return cached.token;

  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) as { client_email: string; private_key: string };
  const header = { alg: "RS256", typ: "JWT" };
  const claim = { iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claim))}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${b64url(sig)}`;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  const data = (await res.json()) as any;
  if (!data.access_token) throw new Error(`Google 토큰 발급 실패: ${JSON.stringify(data)}`);
  cached = { token: data.access_token, exp: now + data.expires_in };
  return data.access_token;
}

async function sheetsFetch(env: Env, path: string, init: RequestInit = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.SHEET_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(`Sheets API ${res.status}: ${data.error?.message ?? JSON.stringify(data)}`);
  return data;
}

/** 탭(시트) 이름 목록 — 모델이 범위를 모를 때 먼저 부르게 한다 */
export async function listSheets(env: Env): Promise<{ title: string; rows: number; cols: number }[]> {
  const data = await sheetsFetch(env, "?fields=sheets.properties(title,gridProperties)");
  return data.sheets.map((s: any) => ({
    title: s.properties.title,
    rows: s.properties.gridProperties.rowCount,
    cols: s.properties.gridProperties.columnCount,
  }));
}

/**
 * 범위 읽기. range 예: "주문!A1:F50", "주문!A:D"
 * Google이 정규화해 돌려주는 실제 범위(예: "주문!A1:D37")도 함께 반환한다 —
 * 모델이 update 할 때 "몇 행인지"를 계산하는 기준이 된다.
 */
export async function readRange(env: Env, range: string): Promise<{ range: string; values: string[][] }> {
  const data = await sheetsFetch(env, `/values/${encodeURIComponent(range)}`);
  return { range: data.range ?? range, values: data.values ?? [] };
}

/** 기존 셀 덮어쓰기. range 의 왼쪽 위 셀부터 values 를 채운다. 예: "주문!E5" 에 [["완료"]] */
export async function updateRange(env: Env, range: string, values: (string | number)[][]) {
  const data = await sheetsFetch(env, `/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`, {
    method: "PUT",
    body: JSON.stringify({ values }),
  });
  return { updatedRange: data.updatedRange, updatedCells: data.updatedCells };
}

/** 표 맨 아래에 행 추가. range 는 탭 이름이나 "탭!A:F" */
export async function appendRows(env: Env, range: string, values: (string | number)[][]) {
  const data = await sheetsFetch(
    env,
    `/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    { method: "POST", body: JSON.stringify({ values }) },
  );
  return { updatedRange: data.updates?.updatedRange, updatedRows: data.updates?.updatedRows };
}
