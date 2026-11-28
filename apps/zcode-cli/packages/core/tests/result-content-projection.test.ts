import { describe, expect, it } from "vitest";
import { fitContentWithSuffix } from "../src/tool/executor/result-content-projection.js";

type Direction = "head" | "tail";
const DIRECTIONS: Direction[] = ["head", "tail"];
const SUFFIXES = ["", "\n[truncated]", "\n[已截断😀]"];
const VALUES = [
  "",
  "plain ASCII\nwith a tail",
  "日志错误：路径不存在。\n下一行",
  "a😀b🚀c👩‍💻d",
  "e\u0301中😀\n",
  "\ud800start\udc00end\ud800",
  "\udc00😀\ud800\ud800\udc00tail",
];

// 用逐码点累加的独立实现校验原有字节语义，避免只验证 ASCII 或字符数。
function referenceFit(value: string, maxBytes: number, direction: Direction): string {
  if (maxBytes <= 0) return "";
  const chars = Array.from(value);
  if (direction === "tail") chars.reverse();
  const selected: string[] = [];
  let usedBytes = 0;
  for (const char of chars) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (usedBytes + bytes > maxBytes) break;
    selected.push(char);
    usedBytes += bytes;
  }
  if (direction === "tail") selected.reverse();
  return selected.join("");
}

function referenceWithSuffix(
  value: string,
  maxBytes: number,
  suffix: string,
  direction: Direction,
): string {
  const fittedSuffix = referenceFit(suffix, maxBytes, "head");
  const remaining = maxBytes - Buffer.byteLength(fittedSuffix, "utf8");
  return referenceFit(value, remaining, direction) + fittedSuffix;
}

describe("result content byte projection", () => {
  it.each(DIRECTIONS)(
    "preserves Unicode boundaries and suffix budgets in %s direction",
    (direction) => {
      for (const value of VALUES) {
        for (const suffix of SUFFIXES) {
          for (let budget = 0; budget <= 64; budget++) {
            const result = fitContentWithSuffix(value, budget, suffix, direction);
            expect(result).toBe(referenceWithSuffix(value, budget, suffix, direction));
            expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(budget);
          }
        }
      }
    },
  );

  it.each(DIRECTIONS)(
    "keeps the same %s output when candidate windows cross surrogate pairs",
    (direction) => {
      const value = "prefix😀日志🚀suffix\n".repeat(8192);
      for (const budget of [1, 2, 3, 4, 5, 7, 31, 127, 4096, 4097]) {
        for (const suffix of SUFFIXES) {
          expect(fitContentWithSuffix(value, budget, suffix, direction)).toBe(
            referenceWithSuffix(value, budget, suffix, direction),
          );
        }
      }
    },
  );

  it("preserves mixed valid and unpaired UTF-16 sequences for fractional and exact byte budgets", () => {
    const units = ["A", "中", "😀", "\ud800", "\udc00", "\n", "\u0301"];
    for (let seed = 1; seed <= 32; seed++) {
      let state = seed;
      let value = "";
      for (let index = 0; index < 64; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        value += units[state % units.length];
      }
      for (const direction of DIRECTIONS) {
        for (let budget = 0; budget <= 32; budget += 0.5) {
          expect(fitContentWithSuffix(value, budget, "", direction)).toBe(
            referenceFit(value, budget, direction),
          );
        }
      }
    }
  });
});
