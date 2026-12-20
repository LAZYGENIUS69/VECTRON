/**
 * Layer helpers for graph rendering and layout.
 *
 * Tests and fixtures stay in the graph, search and queries. They are hidden
 * from the render and layout by default and can be shown with a toggle.
 */

const TEST_FIXTURE_DIRS = new Set(['__tests__', 'fixtures', 'e2e', 'benchmarks', 'tests', 'testing', 'specs', 'spec', '__snapshots__', 'baselines', 'baseline', 'testdata', 'mocks', 'mock']);
const TEST_SPEC_FILE = /\.(test|spec)\.[^./]+$/;
const TEST_FIXTURE_DIR_RE = /(^|\/)(tests?|testing|specs?|__snapshots__|baselines?|testdata|mocks?)(\/|$)/i;

export function isTestOrFixturePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/');
  const base = segments[segments.length - 1] ?? '';
  if (TEST_SPEC_FILE.test(base)) return true;
  if (base.endsWith('.snap')) return true;
  if (TEST_FIXTURE_DIR_RE.test(normalized)) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (TEST_FIXTURE_DIRS.has(segments[i])) return true;
  }
  return false;
}

/** Mulberry32 seeded PRNG: same seed gives the same sequence. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function graphSeed(nodeCount: number, edgeCount: number): number {
  return (0x9e3779b9 ^ Math.imul(nodeCount, 2654435761) ^ Math.imul(edgeCount, 40503)) >>> 0;
}
