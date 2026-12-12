import { afterEach, describe, expect, it, vi } from "vitest";
import { watchTogetherEnabled } from "@/server/watch-together";

describe("watchTogetherEnabled", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("è spento di default e si accende con WATCH_TOGETHER_ENABLED=1", () => {
    vi.stubEnv("WATCH_TOGETHER_ENABLED", "");
    expect(watchTogetherEnabled()).toBe(false);
    vi.stubEnv("WATCH_TOGETHER_ENABLED", "1");
    expect(watchTogetherEnabled()).toBe(true);
  });
});
