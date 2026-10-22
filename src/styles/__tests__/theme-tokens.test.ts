/**
 * Theme invariant — both themes must work (AGENTS.md "Product invariants").
 *
 * The rule: every UI element looks correct in light AND dark mode, using
 * semantic Tailwind tokens that map through the CSS variables in
 * `src/styles/globals.css`. NEVER hard-code hex colors, raw `hsl(...)`
 * values, or `dark:` / `light:`-only utility classes.
 *
 * This file is the enforcement point. It used to be a convention that
 * quietly regressed: 12 components carried `dark:text-emerald-300`
 * variants, and the palette had no `--success` / `--info` / `--warning`
 * tokens at all, so the "add a token first, then use it" rule had
 * nowhere to land.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Vitest runs with the project root as cwd. (`import.meta.url` is a
// root-relative URL under Vite's dev transform, so it can't be used to
// locate the source tree.)
const SRC_ROOT = join(process.cwd(), "src");
const SRC = join(SRC_ROOT, "styles");

/** Every .ts / .tsx file under src/ (the app source, not the tests). */
function sourceFiles(dir = SRC_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "test") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const FILES = sourceFiles();

/**
 * Raw Tailwind palette colours. Every one of these is a colour that
 * bypasses the token system: it looks the same in both themes by
 * accident rather than by design, and it can't be re-tuned per theme
 * without hunting down each usage.
 */
const RAW_PALETTE =
  /\b(?:text|bg|border|fill|from|to|via|ring|shadow|outline|decoration|accent|caret|divide)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g;

/**
 * Strip comments so a doc string that merely *mentions* a colour isn't
 * mistaken for a class list. The `[^:]` guard keeps `https://` from
 * being read as the start of a line comment.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * A string literal that looks like a Tailwind class list — i.e. it
 * contains at least one utility-looking token. Restricting the scan to
 * these keeps prose (and doc comments) out of the results while still
 * catching every real className, however it is spelled.
 */
const CLASS_LIKE =
  /(?:^|[\s"'`])(?:[a-z-]+:)?(?:text|bg|border|fill|from|to|via|ring|shadow|outline|decoration|accent|caret|divide|prose)-[a-z]/;

/** All string literals in the (comment-free) source. */
function stringLiterals(src: string): string[] {
  const out: string[] = [];
  const re = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) out.push(m[2]);
  return out;
}

/** Report every violation of `rule` inside the class-like strings. */
function scan(files: string[], rule: RegExp): string[] {
  const offenders: string[] = [];
  for (const file of files) {
    const rel = relative(SRC_ROOT, file);
    const src = stripComments(readFileSync(file, "utf-8"));
    src.split("\n").forEach((line, i) => {
      for (const literal of stringLiterals(line)) {
        if (!CLASS_LIKE.test(literal)) continue;
        const global = new RegExp(rule.source, rule.flags.includes("g") ? rule.flags : `${rule.flags}g`);
        const hits = literal.match(global);
        if (hits) {
          offenders.push(`${rel}:${i + 1}  ${[...new Set(hits)].join(", ")}`);
        }
      }
    });
  }
  return offenders;
}

describe("theme invariants", () => {
  it("finds the source tree (guard against a broken glob)", () => {
    expect(FILES.length).toBeGreaterThan(10);
  });

  it("uses no `dark:` / `light:` variant utilities", () => {
    expect(scan(FILES, /\b(?:dark|light):[a-z][a-z-]*/g)).toEqual([]);
  });

  it("uses no raw Tailwind palette colours", () => {
    expect(scan(FILES, RAW_PALETTE)).toEqual([]);
  });

  it("uses no hard-coded hex colors or raw hsl() values", () => {
    expect(scan(FILES, /#[0-9a-fA-F]{3,8}\b|\bhsl\(/g)).toEqual([]);
  });
});

describe("globals.css token contract", () => {
  const css = readFileSync(join(SRC, "globals.css"), "utf-8");
  const rootBlock = css.slice(css.indexOf(":root"), css.indexOf(".dark"));
  const darkBlock = css.slice(css.indexOf(".dark"), css.indexOf("@layer base", css.indexOf(".dark")));

  /**
   * The semantic status palette. Every one of these must exist in BOTH
   * theme blocks — a token that only exists in `:root` silently falls
   * back to the light value in dark mode.
   */
  const REQUIRED = ["--success", "--info", "--warning", "--destructive"];

  it.each(REQUIRED)("defines %s in both :root and .dark", (token) => {
    expect(rootBlock).toContain(`${token}:`);
    expect(darkBlock).toContain(`${token}:`);
  });

  it("defines the platform brand tints in both :root and .dark", () => {
    for (const token of ["--bilibili", "--youtube"]) {
      expect(rootBlock).toContain(`${token}:`);
      expect(darkBlock).toContain(`${token}:`);
    }
  });

  it("stores every token as a bare 'H S% L%' triplet so Tailwind can inject an alpha", () => {
    // `hsl(var(--x) / 0.4)` only works if the variable holds the three
    // channels — not a full `hsl(...)` colour.
    const values = [...css.matchAll(/(--[\w-]+):\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%;/g)];
    expect(values.length).toBeGreaterThan(10);
    for (const [, name, h, s, l] of values) {
      expect(Number(h), name).toBeGreaterThanOrEqual(0);
      expect(Number(h), name).toBeLessThanOrEqual(360);
      expect(Number(s), name).toBeGreaterThanOrEqual(0);
      expect(Number(s), name).toBeLessThanOrEqual(100);
      expect(Number(l), name).toBeGreaterThanOrEqual(0);
      expect(Number(l), name).toBeLessThanOrEqual(100);
    }
  });
});
