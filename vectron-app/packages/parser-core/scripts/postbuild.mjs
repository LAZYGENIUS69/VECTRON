import { writeFileSync, mkdirSync } from "node:fs";

const root = new URL("../dist/", import.meta.url);
mkdirSync(new URL("esm/", root), { recursive: true });
mkdirSync(new URL("cjs/", root), { recursive: true });
writeFileSync(new URL("esm/package.json", root), JSON.stringify({ type: "module" }, null, 2) + "\n");
writeFileSync(new URL("cjs/package.json", root), JSON.stringify({ type: "commonjs" }, null, 2) + "\n");
