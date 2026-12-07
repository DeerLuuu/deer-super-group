import { describe, expect, it } from "vitest";
import { bingSessionExpiry, isMostlyChinese, splitTranslationChunks } from "./translate.js";
import {
  DEFAULT_TRANSLATION_SETTINGS,
  normalizeTranslationSettings,
} from "../shared/translation.js";

describe("t179 Bing translation helpers", () => {
  it("detects Chinese thinking and skips translating it", () => {
    expect(isMostlyChinese("我先检查项目文件，然后读取配置。")).toBe(true);
    expect(isMostlyChinese("I will inspect the project files first.")).toBe(false);
    expect(isMostlyChinese("混合 mixed 文本")).toBe(false);
  });

  it("splits long thinking into Bing-sized chunks", () => {
    const text = Array.from({ length: 40 }, (_, index) => `Sentence number ${index}.`).join(" ");
    const chunks = splitTranslationChunks(text, 120);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 120)).toBe(true);
    expect(chunks.join(" ")).toContain("Sentence number 39.");
  });

  it("keeps a short segment intact", () => {
    expect(splitTranslationChunks("I will read the file.", 900)).toEqual([
      "I will read the file.",
    ]);
  });

  it("uses the third abuse-helper element as the session TTL instead of the timestamp key", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    // [key(timestamp), token, ttlMs]
    expect(bingSessionExpiry(now, ["1767225600000", "token", "3600000"])).toBe(now + 3_600_000);
    // 缺省 TTL → 30 分钟，而不是把 key 当过期时间。
    expect(bingSessionExpiry(now, ["1767225600000", "token"])).toBe(now + 1_800_000);
    expect(bingSessionExpiry(now, ["1767225600000", "token", "NaN"])).toBe(now + 1_800_000);
  });

  it("normalizes translation settings with Bing as the default source", () => {
    expect(DEFAULT_TRANSLATION_SETTINGS).toMatchObject({
      enabled: true,
      provider: "bing",
      modelProfileId: null,
    });
    expect(normalizeTranslationSettings(undefined)).toEqual(DEFAULT_TRANSLATION_SETTINGS);
    expect(
      normalizeTranslationSettings({
        enabled: false,
        provider: "deepseek",
        modelProfileId: " model_1 ",
        target: "",
      }),
    ).toEqual({
      enabled: false,
      provider: "bing",
      modelProfileId: "model_1",
      target: "zh-Hans",
    });
    expect(
      normalizeTranslationSettings({ provider: "model", modelProfileId: "model_2" }),
    ).toMatchObject({ enabled: true, provider: "model", modelProfileId: "model_2" });
  });
});
