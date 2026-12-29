import { JWT } from "google-auth-library";

let client: JWT | null = null;

/**
 * Читает диапазон Google Sheets сервисным аккаунтом с правом только на чтение.
 * Таблицу нужно расшарить на адрес сервисного аккаунта как «Читатель».
 */
export async function readSheet(spreadsheetId: string, range: string): Promise<string[][]> {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() ?? "";
  if (raw === "") throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON не задан");
  if (!client) {
    const key = JSON.parse(raw) as { client_email: string; private_key: string };
    client = new JWT({ email: key.client_email, key: key.private_key, scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"] });
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE`;
  const response = await client.request<{ values?: string[][] }>({ url, timeout: 60_000 });
  return response.data.values ?? [];
}
