import { describe, expect, it } from 'vitest';
import { createSeededRandom, graphSeed, isTestOrFixturePath } from '../src/lib/graph-layers';

describe('tests and fixtures layer', () => {
    it('matches paths in test and fixture locations', () => {
        expect(isTestOrFixturePath('src/__tests__/util.ts')).toBe(true);
        expect(isTestOrFixturePath('src/util.test.ts')).toBe(true);
        expect(isTestOrFixturePath('src/util.spec.tsx')).toBe(true);
        expect(isTestOrFixturePath('fixtures/sample.json')).toBe(true);
        expect(isTestOrFixturePath('apps/web/e2e/login.ts')).toBe(true);
        expect(isTestOrFixturePath('benchmarks/parse.ts')).toBe(true);
        expect(isTestOrFixturePath('packages\\ui\\__tests__\\button.tsx')).toBe(true);
    });

    it('does not match normal source paths', () => {
        expect(isTestOrFixturePath('src/util.ts')).toBe(false);
        expect(isTestOrFixturePath('src/contest.ts')).toBe(false);
        expect(isTestOrFixturePath('src/specification/parse.ts')).toBe(false);
        expect(isTestOrFixturePath('README.md')).toBe(false);
        // TypeScript-repo paths
        expect(isTestOrFixturePath('tests/baselines/reference/foo.ts')).toBe(true);
        expect(isTestOrFixturePath('tests/cases/classes.ts')).toBe(true);
        expect(isTestOrFixturePath('src/foo.snap')).toBe(true);
    });

    it('seeded PRNG is deterministic for the same graph', () => {
        const seed = graphSeed(120, 80);
        const a = createSeededRandom(seed);
        const b = createSeededRandom(seed);
        const first = [a(), a(), a(), a(), a()];
        const second = [b(), b(), b(), b(), b()];
        expect(first).toEqual(second);
        expect(first.every((value) => value >= 0 && value < 1)).toBe(true);
        expect(graphSeed(120, 80)).toBe(seed);
    });
});
