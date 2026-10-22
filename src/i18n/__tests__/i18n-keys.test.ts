/**
 * i18n invariant — every key exists in BOTH languages.
 *
 * AGENTS.md: "When adding a new key, populate BOTH `src/i18n/en.json`
 * AND `src/i18n/zh.json` in the same commit — never ship an English-only
 * key."
 *
 * The unit-test setup (`src/test/setup.ts`) initialises i18next with
 * EMPTY resources on purpose — the component tests assert on testids and
 * attributes, not on translated copy. That makes the whole component
 * suite blind to a missing translation: a key that only exists in
 * `en.json` renders as the raw key string in the app and no test
 * notices. This file closes that hole.
 *
 * It also pins down the plural forms, because i18next's JSON v4 plural
 * resolution (`key_one` / `key_other`) silently falls back to the key
 * name if the plural pair is missing.
 */

import { describe, it, expect } from "vitest";
import { createInstance, type i18n } from "i18next";
import en from "../en.json";
import zh from "../zh.json";

/** Flatten a nested resource object into dotted key paths. */
function flatten(obj: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      out.push(...flatten(value as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out;
}

const EN_KEYS = flatten(en as Record<string, unknown>).sort();
const ZH_KEYS = flatten(zh as Record<string, unknown>).sort();

/** A fresh instance with the REAL resources (the shared test instance is empty). */
function instance(lng: "en" | "zh"): i18n {
  const inst = createInstance();
  inst.init({
    lng,
    fallbackLng: "en",
    resources: { en: { translation: en }, zh: { translation: zh } },
    interpolation: { escapeValue: false },
    returnEmptyString: false,
  });
  return inst;
}

describe("i18n resources", () => {
  it("have exactly the same key set in en and zh", () => {
    expect(ZH_KEYS).toEqual(EN_KEYS);
  });

  it("have no empty-string translations", () => {
    const empty: string[] = [];
    for (const [lang, res] of [["en", en], ["zh", zh]] as const) {
      for (const key of flatten(res as Record<string, unknown>)) {
        const value = key
          .split(".")
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], res);
        if (typeof value === "string" && value.trim() === "") {
          empty.push(`${lang}:${key}`);
        }
      }
    }
    expect(empty).toEqual([]);
  });

  it("resolve the pagination keys in both languages", () => {
    const eni = instance("en");
    const zhi = instance("zh");
    expect(eni.t("inbox.loadMore")).toBe("Load more");
    expect(zhi.t("inbox.loadMore")).toBe("加载更多");
    expect(eni.t("inbox.loadingMore")).toBe("Loading…");
    expect(zhi.t("inbox.loadingMore")).toBe("加载中…");
  });

  it("resolve the plural forms (i18next JSON v4: _one / _other)", () => {
    const eni = instance("en");
    const zhi = instance("zh");
    // A missing plural pair falls back to the raw key, so these assertions
    // double as a guard on the plural suffix format.
    expect(eni.t("inbox.count", { count: 1 })).toBe("1 item");
    expect(eni.t("inbox.count", { count: 50 })).toBe("50 items");
    expect(zhi.t("inbox.count", { count: 50 })).toBe("50 条");
    expect(eni.t("inbox.count_more", { count: 50 })).toBe("50+ items");
    expect(eni.t("inbox.count_more", { count: 1 })).toBe("1+ item");
    expect(zhi.t("inbox.count_more", { count: 50 })).toBe("50+ 条");
  });
});
