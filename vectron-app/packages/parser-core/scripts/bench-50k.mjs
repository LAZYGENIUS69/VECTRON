// Node-side benchmark for the browser ingest workload:
// 50k synthetic files, about 2M lines of code.
// Pass 1: classify + parse in chunks (like the worker pool).
// Pass 2: buildGraphFromParsed (like the resolve worker).
// Run: node scripts/bench-50k.mjs [fileCount]
import { buildGraphFromParsed } from '../dist/esm/graph-assemble.js';
import { classifyFile } from '../dist/esm/classify.js';
import { parseFile } from '../dist/esm/parser.js';

const fileCount = Number.parseInt(process.argv[2] ?? '50000', 10);
const chunkSize = 200;
const linesPerFile = 40;

function makeContent(fileIndex) {
    const lines = [];
    const f = `fn_${fileIndex}`;
    lines.push(`import { helper_${(fileIndex + 1) % fileCount} } from './file${(fileIndex + 1) % fileCount}';`);
    lines.push(`export function ${f}_a(value: number): number {`);
    lines.push(`  const next = value + 1;`);
    lines.push(`  return next * 2;`);
    lines.push(`}`);
    lines.push(`export function ${f}_b(value: number): number {`);
    lines.push(`  return ${f}_a(value) + ${f}_a(value + 1);`);
    lines.push(`}`);
    lines.push(`export function ${f}_c(value: number): number {`);
    lines.push(`  let total = 0;`);
    for (let j = 0; j < 24; j += 1) {
        lines.push(`  total += ${f}_b(value + ${j});`);
    }
    lines.push(`  return total;`);
    lines.push(`}`);
    lines.push(`export const ${f}_value = ${fileIndex};`);
    while (lines.length < linesPerFile) {
        lines.push(`export const ${f}_const_${lines.length} = ${lines.length};`);
    }
    return lines.join('\n');
}

function rssMb() {
    return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

const startedAt = performance.now();
const parsedFiles = [];
const skipped = [];
const tooLargeForAst = [];
let totalLines = 0;
let totalBytes = 0;
let peakRss = rssMb();

for (let start = 0; start < fileCount; start += chunkSize) {
    const end = Math.min(fileCount, start + chunkSize);
    for (let i = start; i < end; i += 1) {
        const path = `src/mod${i % 250}/file${i}.ts`;
        const content = makeContent(i);
        totalBytes += content.length;
        totalLines += linesPerFile;
        const skip = classifyFile({ path, content });
        if (skip) {
            skipped.push(skip);
            continue;
        }
        const parsed = parseFile(path, content);
        parsedFiles.push({ path, parsed });
        if (parsed && parsed.parsed === false) tooLargeForAst.push({ path, bytes: content.length });
    }
    peakRss = Math.max(peakRss, rssMb());
}

const parseMs = Math.round(performance.now() - startedAt);
const resolveStart = performance.now();
const { graph, report } = buildGraphFromParsed({
    files: parsedFiles,
    skipped,
    tooLargeForAst,
    totalFiles: fileCount,
});
const resolveMs = Math.round(performance.now() - resolveStart);
peakRss = Math.max(peakRss, rssMb());
const usage = process.resourceUsage();

console.log(
    JSON.stringify(
        {
            files: fileCount,
            lines: totalLines,
            bytes: totalBytes,
            parseMs,
            resolveMs,
            totalMs: parseMs + resolveMs,
            peakRssMb: peakRss,
            maxRssKb: usage.maxRSS,
            nodes: graph.nodes.length,
            edges: graph.edges.length,
            skipped: report.skippedFiles,
            tooLargeForAst: report.tooLargeForAst.length,
            ambiguousCalls: report.ambiguousCalls.length,
        },
        null,
        2,
    ),
);
