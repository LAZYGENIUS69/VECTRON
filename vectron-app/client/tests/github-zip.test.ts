import { describe, expect, it, vi } from 'vitest';
import { downloadGithubZip, parseGithubRepoUrl } from '../src/lib/github-zip';

describe('parseGithubRepoUrl', () => {
    it('parses GitHub repository URLs', () => {
        expect(parseGithubRepoUrl('https://github.com/facebook/react')).toEqual({ owner: 'facebook', repo: 'react' });
        expect(parseGithubRepoUrl(' https://www.github.com/facebook/react/ ')).toEqual({ owner: 'facebook', repo: 'react' });
        expect(parseGithubRepoUrl('https://github.com/facebook/react.git')).toEqual({ owner: 'facebook', repo: 'react' });
        expect(parseGithubRepoUrl('https://github.com/facebook/react/tree/main/packages')).toEqual({ owner: 'facebook', repo: 'react' });
        expect(parseGithubRepoUrl('github.com/expressjs/express')).toEqual({ owner: 'expressjs', repo: 'express' });
        expect(parseGithubRepoUrl('microsoft/typescript')).toEqual({ owner: 'microsoft', repo: 'typescript' });
    });

    it('rejects non-GitHub and invalid URLs', () => {
        expect(() => parseGithubRepoUrl('')).toThrow(/Paste a public GitHub/);
        expect(() => parseGithubRepoUrl('https://gitlab.com/facebook/react')).toThrow(/Only github.com/);
        expect(() => parseGithubRepoUrl('https://github.com/facebook')).toThrow(/owner and a repository/);
        expect(() => parseGithubRepoUrl('https://github.com/fa*cebook/react')).toThrow(/valid GitHub/);
    });
});

describe('downloadGithubZip', () => {
    it('streams the archive into a File and reports bytes', async () => {
        const chunkA = new Uint8Array([1, 2, 3]);
        const chunkB = new Uint8Array([4, 5]);
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(chunkA);
                controller.enqueue(chunkB);
                controller.close();
            },
        });
        const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/zip' } }));
        vi.stubGlobal('fetch', fetchMock);

        const bytes: number[] = [];
        const file = await downloadGithubZip('https://github.com/facebook/react', {
            baseUrl: '/api',
            onProgress: (value) => bytes.push(value),
        });

        expect(fetchMock).toHaveBeenCalledWith('/api/gh-zip?owner=facebook&repo=react', expect.any(Object));
        expect(file.name).toBe('facebook-react.zip');
        expect(file.type).toBe('application/zip');
        expect(file.size).toBe(5);
        expect(bytes).toEqual([3, 5]);
        vi.unstubAllGlobals();
    });

    it('surfaces the server error message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify({ error: 'Repository not found. Check that it exists and is public.' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
            })),
        );
        await expect(downloadGithubZip('https://github.com/nope/nope')).rejects.toThrow(/Repository not found/);
        vi.unstubAllGlobals();
    });

    it('rejects an empty archive', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(new Uint8Array(), { status: 200, headers: { 'Content-Type': 'application/zip' } })),
        );
        await expect(downloadGithubZip('https://github.com/facebook/react')).rejects.toThrow(/empty archive/);
        vi.unstubAllGlobals();
    });
});
