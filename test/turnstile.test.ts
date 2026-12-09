import { describe, expect, it } from "vitest";
import { turnstileConfig, verifyTurnstile } from "../src/lib/turnstile";

const verdict = (success: boolean) =>
  (async () => new Response(JSON.stringify({ success }))) as unknown as typeof fetch;

describe("turnstile", () => {
  it("is off unless both keys are set", () => {
    expect(turnstileConfig({})).toBeNull();
    expect(turnstileConfig({ TURNSTILE_SITEKEY: "k" })).toBeNull();
    expect(turnstileConfig({ TURNSTILE_SITEKEY: "k", TURNSTILE_SECRET: "s" })).toEqual({ siteKey: "k", secret: "s" });
  });
  it("verifies with Cloudflare and fails closed", async () => {
    const cfg = { siteKey: "k", secret: "s" };
    expect(await verifyTurnstile(cfg, "tok", "1.2.3.4", verdict(true))).toBe(true);
    expect(await verifyTurnstile(cfg, "tok", undefined, verdict(false))).toBe(false);
    expect(await verifyTurnstile(cfg, null, undefined, verdict(true))).toBe(false);
    const broken = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await verifyTurnstile(cfg, "tok", undefined, broken)).toBe(false);
  });
});
