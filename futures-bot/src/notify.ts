// Telegram alerts to the owner, through the same bot the shop and flash-arb scan use.

export type Post = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export function telegramConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.SHOP_TG_TOKEN || "").trim() && (env.TG_OWNER_ID || "").trim());
}

/**
 * Send one message. Returns false when Telegram is not configured (nothing to do);
 * throws when it is configured and the send fails, so the caller can retry later.
 */
export async function notify(text: string, env: NodeJS.ProcessEnv = process.env, post: Post = fetch): Promise<boolean> {
  const token = (env.SHOP_TG_TOKEN || "").trim();
  const chat = (env.TG_OWNER_ID || "").trim();
  if (!token || !chat) return false;
  const base = env.TG_API_URL || "https://api.telegram.org";
  const res = await post(`${base}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  });
  // Never include the URL in the error: it contains the bot token.
  if (!res.ok) throw new Error(`Telegram sendMessage failed: HTTP ${res.status}`);
  return true;
}
