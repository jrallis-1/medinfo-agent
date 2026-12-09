/**
 * Cloudflare Turnstile: a human check before a new case starts (it spends model calls).
 * Off unless both TURNSTILE_SITEKEY and TURNSTILE_SECRET are set.
 */

export interface TurnstileConfig {
  siteKey: string;
  secret: string;
}

export function turnstileConfig(env: Record<string, string | undefined> = process.env): TurnstileConfig | null {
  return env.TURNSTILE_SITEKEY && env.TURNSTILE_SECRET
    ? { siteKey: env.TURNSTILE_SITEKEY, secret: env.TURNSTILE_SECRET }
    : null;
}

export async function verifyTurnstile(
  cfg: TurnstileConfig,
  token: string | null | undefined,
  ip?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!token || token.length > 2048) return false;
  const body = new URLSearchParams({ secret: cfg.secret, response: token });
  if (ip && ip !== "unknown") body.set("remoteip", ip);
  try {
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false; // fail closed
  }
}
