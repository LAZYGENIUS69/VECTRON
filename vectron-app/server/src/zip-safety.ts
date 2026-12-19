/**
 * ZIP safety helpers: zip-slip path normalization and zip-bomb guards
 * (compression ratio, total uncompressed bytes, wall-clock budget).
 *
 * A bomb or slow archive aborts the read with a partial result plus a
 * warning. It never silently drops entries.
 */

export interface ZipEntryLike {
  entryName: string;
  isDirectory: boolean;
  header: {
    size?: number;
    compressedSize?: number;
  };
  getData(): Buffer;
}

export interface SourceFile {
  path: string;
  content: string;
}

export interface ZipSkip {
  path: string;
  reason: string;
  bytes?: number;
}

export interface ZipCollectOptions {
  maxFileBytes: number;
  maxSourceFiles: number;
  maxTotalSourceBytes: number;
  maxCompressionRatio: number;
  maxUncompressedBytes: number;
  budgetMs: number;
  isSupported: (path: string) => boolean;
  now?: () => number;
}

export interface ZipCollectResult {
  files: SourceFile[];
  skipped: ZipSkip[];
  warnings: string[];
  partial: boolean;
}

export class ZipLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipLimitError";
  }
}

/**
 * Normalize a ZIP entry path and reject unsafe paths (zip-slip):
 * absolute paths, drive letters, NUL bytes, ".." segments, UNC paths.
 * Returns null when the entry must be skipped.
 */
export function normalizeZipEntryPath(entryName: string): string | null {
  if (typeof entryName !== "string" || entryName.length === 0) return null;
  if (entryName.includes("\0")) return null;

  let value = entryName.replace(/\\/g, "/");

  // Reject absolute paths, drive letters and UNC paths before any cleanup.
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value) || value.startsWith("//")) return null;

  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  value = segments.join("/");
  return value;
}

export function collectSourceFilesFromZipEntries(
  entries: ZipEntryLike[],
  options: ZipCollectOptions,
): ZipCollectResult {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const files: SourceFile[] = [];
  const skipped: ZipSkip[] = [];
  const warnings: string[] = [];
  let totalSourceBytes = 0;
  let totalUncompressedBytes = 0;
  let partial = false;

  for (const entry of entries) {
    if (entry.isDirectory) continue;

    const rawName = entry.entryName;
    const entryPath = normalizeZipEntryPath(rawName);
    if (entryPath === null) {
      skipped.push({ path: rawName, reason: "unsafe_path" });
      warnings.push(`Skipped unsafe path: ${rawName}`);
      continue;
    }

    if (now() - startedAt > options.budgetMs) {
      warnings.push(
        `Stopped reading the archive after ${Math.round(options.budgetMs / 1000)}s. The graph is partial.`,
      );
      partial = true;
      break;
    }

    if (!options.isSupported(entryPath)) {
      skipped.push({
        path: entryPath,
        reason: "unsupported_type",
        bytes: entry.header.size,
      });
      continue;
    }

    const declaredSize = Number(entry.header.size ?? 0);
    const compressedSize = Number(entry.header.compressedSize ?? 0);

    // Zip-bomb guard: a very high compression ratio on a single entry.
    if (
      compressedSize > 0 &&
      declaredSize / compressedSize > options.maxCompressionRatio
    ) {
      skipped.push({ path: entryPath, reason: "compression_ratio", bytes: declaredSize });
      warnings.push(
        `Skipped ${entryPath}: compression ratio is above ${options.maxCompressionRatio}:1. The graph is partial.`,
      );
      partial = true;
      continue;
    }

    if (totalUncompressedBytes + declaredSize > options.maxUncompressedBytes) {
      warnings.push(
        "Archive uncompressed size budget reached. The graph is partial.",
      );
      partial = true;
      break;
    }

    // Existing per-file/count budgets (removed in Phase A when ingest moves
    // to the browser) are kept as hard errors for now.
    if (files.length + skipped.filter((s) => s.reason === "too_large").length >= options.maxSourceFiles) {
      throw new ZipLimitError(
        `Repository has more than ${options.maxSourceFiles} source files. Try a smaller repository.`,
      );
    }

    if (declaredSize > options.maxFileBytes) {
      skipped.push({ path: entryPath, reason: "too_large", bytes: declaredSize });
      continue;
    }

    if (totalSourceBytes + declaredSize > options.maxTotalSourceBytes) {
      throw new ZipLimitError(
        "Repository source files exceed the 25MB parser budget. Try a smaller repository.",
      );
    }

    try {
      const content = entry.getData().toString("utf-8");
      files.push({ path: entryPath, content });
      totalSourceBytes += declaredSize;
      totalUncompressedBytes += declaredSize;
    } catch {
      skipped.push({ path: entryPath, reason: "unreadable" });
    }
  }

  return { files, skipped, warnings, partial };
}
