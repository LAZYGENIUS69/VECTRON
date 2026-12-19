/**
 * Minimal POSIX-style path helpers. No Node "path" import: this module runs
 * unchanged in browsers and workers.
 */

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function basename(filePath: string): string {
  const parts = normalizeRepoPath(filePath).split("/");
  return parts[parts.length - 1] || filePath;
}

export function dirname(filePath: string): string {
  const parts = normalizeRepoPath(filePath).split("/");
  parts.pop();
  return parts.join("/") || ".";
}

export function extname(filePath: string): string {
  const base = basename(filePath);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function joinPath(...parts: string[]): string {
  const stack: string[] = [];
  parts
    .join("/")
    .replace(/\\/g, "/")
    .split("/")
    .forEach((part) => {
      if (!part || part === ".") return;
      if (part === "..") {
        stack.pop();
        return;
      }
      stack.push(part);
    });
  return stack.join("/");
}

export function extractModule(filePath: string): string {
  const parts = normalizeRepoPath(filePath).split("/");
  return parts.length > 1 ? parts[0] : "root";
}
