// Benchmark: facebook/react zip from codeload.
// Reports parse and resolve time in Node, asserts the graph hash is identical
// to the pre-patch baseline and that resolve finishes in under 5 seconds.
// Run: node scripts/bench-react.mjs
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildGraphFromParsed } from '../dist/esm/graph-assemble.js';
import { classifyFile, utf8ByteLength } from '../dist/esm/classify.js';
import { parseFile } from '../dist/esm/parser.js';

const REACT_SHA = 'b8346a23d1f3d2d9343c87efcae3bd9421cd3047';
const ZIP_URL = `https://codeload.github.com/facebook/react/zip/${REACT_SHA}`;
const EXPECTED_HASH = 'bc8015f2ffe9a65eeb14db21298d293142a72ab7c7256c400bd7dd608043eb67';
const RESOLVE_LIMIT_MS = 5000;

const workDir = path.join(os.tmpdir(), 'vectron-react-bench');
const zipPath = path.join(workDir, `react-${REACT_SHA}.zip`);
const extractDir = path.join(workDir, `react-${REACT_SHA}`);

async function ensureExtracted() {
    await mkdir(workDir, { recursive: true });
    if (!existsSync(zipPath)) {
        const res = await fetch(ZIP_URL);
        if (!res.ok) throw new Error(`Failed to download react zip: ${res.status}`);
        await writeFile(zipPath, Buffer.from(await res.arrayBuffer()));
    }
    if (!existsSync(extractDir)) {
        try {
            execFileSync('unzip', ['-q', '-o', zipPath, '-d', workDir]);
        } catch {
            execFileSync('tar', ['-xf', zipPath, '-C', workDir]);
        }
    }
}

async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...(await walk(full)));
        else if (entry.isFile()) files.push(full);
    }
    return files;
}

await ensureExtracted();
const all = (await walk(extractDir)).sort();
const base = path.resolve(extractDir);

const parseStart = performance.now();
const parsedFiles = [];
const skipped = [];
const tooLargeForAst = [];
let totalBytes = 0;
for (const full of all) {
    const rel = path.relative(base, full).replace(/\\/g, '/');
    const content = await readFile(full, 'utf8');
    totalBytes += utf8ByteLength(content);
    const skip = classifyFile({ path: rel, content });
    if (skip) {
        skipped.push(skip);
        continue;
    }
    const parsed = parseFile(rel, content);
    parsedFiles.push({ path: rel, parsed });
    if (parsed && parsed.parsed === false) {
        tooLargeForAst.push({ path: rel, bytes: utf8ByteLength(content) });
    }
}
const parseMs = performance.now() - parseStart;

const resolveStart = performance.now();
const { graph, report } = buildGraphFromParsed({
    files: parsedFiles,
    skipped,
    tooLargeForAst,
    totalFiles: all.length,
});
const resolveMs = performance.now() - resolveStart;

const hash = createHash('sha256').update(JSON.stringify(graph)).digest('hex');
const hashMatches = hash === EXPECTED_HASH;
const resolveOk = resolveMs < RESOLVE_LIMIT_MS;
const result = {
    repo: 'facebook/react',
    commit: REACT_SHA,
    files: all.length,
    parsedFiles: parsedFiles.length,
    skipped: report.skippedFiles,
    bytes: totalBytes,
    parseMs: Math.round(parseMs),
    resolveMs: Math.round(resolveMs),
    totalMs: Math.round(parseMs + resolveMs),
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    ambiguousCalls: report.ambiguousCalls.length,
    graphHash: hash,
    hashMatchesBaseline: hashMatches,
    resolveUnder5s: resolveOk,
};
console.log(JSON.stringify(result, null, 2));
if (!hashMatches) {
    console.error(`Graph hash differs from baseline: ${EXPECTED_HASH}`);
    process.exitCode = 1;
}
if (!resolveOk) {
    console.error(`Resolve took ${result.resolveMs} ms, limit is ${RESOLVE_LIMIT_MS} ms`);
    process.exitCode = 1;
}
