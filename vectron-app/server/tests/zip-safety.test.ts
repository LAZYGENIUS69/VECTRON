/**
 * ZIP memory-bomb guards. Size/count caps were removed in Phase A: huge
 * files are never rejected, they reach the parser fallback.
 */
import { describe, expect, it } from "vitest";
import {
  collectSourceFilesFromZipEntries,
  normalizeZipEntryPath,
  type ZipCollectOptions,
  type ZipEntryLike,
} from "../src/zip-safety";

function entry(name: string, content: string, overrides: Partial<ZipEntryLike["header"]> = {}): ZipEntryLike {
  const buffer = Buffer.from(content, "utf-8");
  return {
    entryName: name,
    isDirectory: false,
    header: { size: buffer.length, compressedSize: buffer.length, ...overrides },
    getData: () => buffer,
  };
}

const baseOptions: ZipCollectOptions = {
  maxCompressionRatio: 200,
  maxUncompressedBytes: 100 * 1024 * 1024,
  budgetMs: 30_000,
  isSupported: (path) => path.endsWith(".js"),
};

describe("zip-slip path normalization", () => {
  it("normalizes safe paths", () => {
    expect(normalizeZipEntryPath("src/index.js")).toBe("src/index.js");
    expect(normalizeZipEntryPath("./src/index.js")).toBe("src/index.js");
    expect(normalizeZipEntryPath("src\\nested\\app.js")).toBe("src/nested/app.js");
  });

  it("rejects traversal, absolute paths, drive letters and NUL bytes", () => {
    for (const bad of [
      "../evil.js",
      "src/../../evil.js",
      "/etc/passwd",
      "C:\\Windows\\evil.js",
      "\\\\server\\share\\evil.js",
      "src/\0evil.js",
      "",
    ]) {
      expect(normalizeZipEntryPath(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("skips unsafe entries and reports them instead of using them", () => {
    const result = collectSourceFilesFromZipEntries(
      [entry("src/a.js", "export function a() {}"), entry("../../evil.js", "alert(1)")],
      baseOptions,
    );
    expect(result.files.map((file) => file.path)).toEqual(["src/a.js"]);
    expect(result.skipped).toContainEqual({ path: "../../evil.js", reason: "unsafe_path" });
    expect(result.warnings.join(" ")).toContain("unsafe path");
  });
});

describe("zip-bomb guards", () => {
  it("skips an entry with an excessive compression ratio and marks the result partial", () => {
    const bomb = entry("bomb.js", "aaaa", { size: 3_000_000, compressedSize: 500 });
    const result = collectSourceFilesFromZipEntries(
      [entry("src/a.js", "export function a() {}"), bomb],
      baseOptions,
    );
    expect(result.files.map((file) => file.path)).toEqual(["src/a.js"]);
    expect(result.partial).toBe(true);
    expect(result.skipped).toContainEqual({ path: "bomb.js", reason: "compression_ratio", bytes: 3_000_000 });
    expect(result.warnings.join(" ")).toContain("compression ratio");
  });

  it("stops when the wall-clock budget is spent and returns a partial result", () => {
    let ticks = 0;
    const now = () => {
      ticks += 1;
      // first call = startedAt; then each entry check advances time
      return ticks <= 2 ? 0 : 60_000;
    };
    const result = collectSourceFilesFromZipEntries(
      [entry("src/a.js", "export function a() {}"), entry("src/b.js", "export function b() {}")],
      { ...baseOptions, now },
    );
    expect(result.files.length).toBeLessThanOrEqual(1);
    expect(result.partial).toBe(true);
    expect(result.warnings.join(" ")).toContain("partial");
  });

  it("does not reject large files or large file counts (no size caps)", () => {
    const entries = Array.from({ length: 3000 }, (_, i) => entry(`src/f${i}.js`, `export const f${i} = ${i};`));
    entries.push(entry("src/big.js", "x".repeat(3_000_000)));
    const result = collectSourceFilesFromZipEntries(entries, baseOptions);
    expect(result.files.length).toBe(3001);
    expect(result.partial).toBe(false);
  });
});
