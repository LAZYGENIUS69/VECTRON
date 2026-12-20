// Vercel Edge Function: stream a public GitHub repository ZIP to the browser.
// The browser cannot fetch codeload.github.com directly (CORS and CSP), so the
// client calls this same-origin endpoint and then ingests the ZIP locally.

export const config = { runtime: 'edge' };

const MAX_ZIP_BYTES = 150 * 1024 * 1024;
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const USER_AGENT = 'VECTRON';

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function validName(value: string): boolean {
  return NAME_PATTERN.test(value) && value !== '.' && value !== '..';
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonError(405, 'Method not allowed');
  }

  const params = new URL(request.url).searchParams;
  const owner = (params.get('owner') ?? '').trim();
  const repo = (params.get('repo') ?? '').trim();
  if (!validName(owner) || !validName(repo)) {
    return jsonError(400, 'Enter a public GitHub repository URL, like https://github.com/facebook/react.');
  }

  const upstreamUrl = `https://github.com/${owner}/${repo}/archive/HEAD.zip`;
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/zip' },
      redirect: 'follow',
    });
  } catch {
    return jsonError(502, 'Could not reach GitHub. Try again.');
  }

  if (!upstream.ok || !upstream.body) {
    if (upstream.status === 404 || upstream.status === 403 || upstream.status === 401) {
      return jsonError(404, 'Repository not found. Check that it exists and is public.');
    }
    return jsonError(502, 'GitHub could not return this repository. Try again.');
  }

  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.includes('zip')) {
    return jsonError(502, 'GitHub did not return a ZIP archive for this repository.');
  }

  const declaredLength = Number(upstream.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ZIP_BYTES) {
    void upstream.body.cancel().catch(() => undefined);
    return jsonError(413, 'Repository archive is too large (limit 150 MB).');
  }

  let total = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > MAX_ZIP_BYTES) {
        controller.error(new Error('archive too large'));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  return new Response(upstream.body.pipeThrough(limiter), {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
