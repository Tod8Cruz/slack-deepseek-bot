export interface Env {
  // secrets (wrangler secret put)
  SLACK_BOT_TOKEN: string;
  SLACK_SIGNING_SECRET: string;
  DEEPSEEK_API_KEY: string;
  GOOGLE_SERVICE_ACCOUNT_JSON: string;
  // vars (wrangler.jsonc)
  DEEPSEEK_MODEL: string;
  SHEET_ID: string;
  ALLOW_SHEET_WRITE: string;
}
