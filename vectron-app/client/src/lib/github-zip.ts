/**
 * GitHub URL support for browser ingest.
 *
 * The client asks the same-origin /api/gh-zip endpoint for the repository ZIP
 * (GitHub does not allow cross-origin downloads from codeload.github.com), then
 * returns the archive as a File so the normal browser ingest pipeline can run.
 */

export interface GithubRepoRef {
    owner: string;
    repo: string;
}

export interface DownloadGithubZipOptions {
    onProgress?: (bytes: number) => void;
    signal?: AbortSignal;
    /** API base path. Tests override this; the app uses '/api'. */
    baseUrl?: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

function validName(value: string): boolean {
    return NAME_PATTERN.test(value) && value !== '.' && value !== '..';
}

/** Parse a GitHub repository URL or 'owner/repo' into owner and repo. */
export function parseGithubRepoUrl(input: string): GithubRepoRef {
    const raw = input.trim();
    if (!raw) {
        throw new Error('Paste a public GitHub repository URL.');
    }

    // Accept 'owner/repo' shortcuts as well as full GitHub URLs.
    let withScheme = raw;
    if (!raw.includes('://')) {
        const shortcut = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
        withScheme = shortcut && !shortcut[1].includes('.')
            ? `https://github.com/${shortcut[1]}/${shortcut[2]}`
            : `https://${raw}`;
    }
    let parsed: URL;
    try {
        parsed = new URL(withScheme);
    } catch {
        throw new Error('Enter a GitHub URL like https://github.com/facebook/react.');
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'github.com') {
        throw new Error('Only github.com repository URLs are supported.');
    }

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
        throw new Error('Enter a GitHub URL with an owner and a repository name, like https://github.com/facebook/react.');
    }

    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    if (!validName(owner) || !validName(repo)) {
        throw new Error('Enter a valid GitHub repository URL.');
    }

    return { owner, repo };
}

async function readErrorMessage(res: Response): Promise<string> {
    const fallback = `GitHub download failed (${res.status})`;
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
        return fallback;
    }
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return typeof body?.error === 'string' && body.error ? body.error : fallback;
}

/** Download a public GitHub repository snapshot ZIP through the app server. */
export async function downloadGithubZip(
    input: string,
    options: DownloadGithubZipOptions = {},
): Promise<File> {
    const { owner, repo } = parseGithubRepoUrl(input);
    const base = options.baseUrl ?? '/api';
    const res = await fetch(
        `${base}/gh-zip?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`,
        { signal: options.signal },
    );

    if (!res.ok) {
        throw new Error(await readErrorMessage(res));
    }

    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (res.body) {
        const reader = res.body.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            bytes += value.byteLength;
            options.onProgress?.(bytes);
        }
    } else {
        const buffer = new Uint8Array(await res.arrayBuffer());
        chunks.push(buffer);
        bytes = buffer.byteLength;
        options.onProgress?.(bytes);
    }

    if (bytes === 0) {
        throw new Error('GitHub returned an empty archive. Try again.');
    }

    return new File(chunks as BlobPart[], `${owner}-${repo}.zip`, { type: 'application/zip' });
}
