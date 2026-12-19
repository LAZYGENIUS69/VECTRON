import dns from "dns/promises";
import https from "https";
import net from "net";

/**
 * SSRF guard for user-supplied LLM base URLs.
 *
 * Rules:
 *  - https only, no credentials in the URL, default port only
 *  - host must be on the provider allowlist (built-in providers are pinned to
 *    their official host; custom providers use a fixed allowlist plus the
 *    optional LLM_ALLOWED_HOSTS env var)
 *  - every resolved address must be public (no private, loopback, link-local,
 *    metadata, CGNAT, multicast or reserved ranges)
 *  - the validated address is pinned for the actual connection, so a DNS
 *    answer cannot change between the check and the request (DNS rebinding)
 *  - redirects are followed at most 3 times and every hop is validated again
 */

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

const PROVIDER_DEFAULT_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  groq: "https://api.groq.com",
  cerebras: "https://api.cerebras.ai",
  auto: "https://api.z.ai",
};

const PROVIDER_ALLOWED_HOSTS: Record<string, string[]> = {
  openai: ["api.openai.com"],
  anthropic: ["api.anthropic.com"],
  groq: ["api.groq.com"],
  cerebras: ["api.cerebras.ai"],
  auto: ["api.z.ai"],
};

export const CUSTOM_PROVIDER_DEFAULT_HOSTS = [
  "api.openai.com",
  "api.anthropic.com",
  "api.groq.com",
  "api.cerebras.ai",
  "api.z.ai",
  "openrouter.ai",
  "api.together.xyz",
  "api.deepseek.com",
  "api.mistral.ai",
  "api.x.ai",
  "generativelanguage.googleapis.com",
];

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = parseIpv4(ip);
  if (!parts) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let value = ip.toLowerCase().split("%")[0];
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tailGroups = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tailGroups.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill("0"), ...tailGroups];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const nums = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n))) return null;
  return nums;
}

export function isBlockedIpv6(ip: string): boolean {
  const g = expandIpv6(ip);
  if (!g) return true;
  if (g.every((n) => n === 0)) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96): block all.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
    return true;
  }
  // NAT64 (64:ff9b::/96): block all.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const stripped = address.replace(/^\[|\]$/g, "");
  if (net.isIPv4(stripped)) return isBlockedIpv4(stripped);
  if (net.isIPv6(stripped)) return isBlockedIpv6(stripped);
  return true;
}

function customAllowedHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const extra = (env.LLM_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...CUSTOM_PROVIDER_DEFAULT_HOSTS, ...extra]);
}

function rejectLocalHostname(hostname: string): void {
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localdomain")
  ) {
    throw new BlockedUrlError(`Host "${hostname}" is not allowed`);
  }
}

/**
 * Validate an LLM base URL against the provider allowlist.
 * Returns the normalized URL. Throws BlockedUrlError when not allowed.
 */
export function validateLlmBaseUrl(
  provider: string,
  baseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): URL {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmed = (baseUrl ?? "").trim();
  const defaultUrl = PROVIDER_DEFAULT_URLS[normalizedProvider];

  let raw = trimmed;
  if (!raw) {
    if (!defaultUrl) {
      throw new BlockedUrlError("A base URL is required for the custom provider");
    }
    raw = defaultUrl;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BlockedUrlError("Invalid base URL");
  }

  if (parsed.protocol !== "https:") {
    throw new BlockedUrlError("Base URL must use https");
  }
  if (parsed.username || parsed.password) {
    throw new BlockedUrlError("Base URL must not include credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new BlockedUrlError("Base URL must use the default https port");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    throw new BlockedUrlError("Base URL has no host");
  }
  rejectLocalHostname(hostname);
  if (net.isIP(hostname.replace(/^\[|\]$/g, ""))) {
    throw new BlockedUrlError("Base URL must use a hostname, not an IP address");
  }

  if (normalizedProvider === "custom") {
    const allowed = customAllowedHosts(env);
    if (!allowed.has(hostname)) {
      throw new BlockedUrlError(
        `Host "${hostname}" is not in the LLM provider allowlist. Add it to LLM_ALLOWED_HOSTS to permit it.`,
      );
    }
  } else {
    const allowedHosts = PROVIDER_ALLOWED_HOSTS[normalizedProvider];
    if (!allowedHosts) {
      throw new BlockedUrlError(`Unknown LLM provider "${provider}"`);
    }
    if (!allowedHosts.includes(hostname)) {
      throw new BlockedUrlError(
        `Base URL host "${hostname}" is not allowed for provider "${normalizedProvider}"`,
      );
    }
  }

  return parsed;
}

export interface LookupAddressLike {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupAddressLike[]>;

const defaultLookup: LookupFn = (hostname) => dns.lookup(hostname, { all: true });

/**
 * Resolve a hostname and reject it when any answer is a blocked address.
 * Returns the single address that must be pinned for the real connection.
 */
export async function resolvePinnedAddress(
  hostname: string,
  lookup: LookupFn = defaultLookup,
): Promise<LookupAddressLike> {
  const cleanHost = hostname.replace(/^\[|\]$/g, "");
  let answers: LookupAddressLike[];
  try {
    answers = await lookup(cleanHost, { all: true });
  } catch {
    throw new BlockedUrlError(`Could not resolve host "${cleanHost}"`);
  }
  if (!answers || answers.length === 0) {
    throw new BlockedUrlError(`Host "${cleanHost}" did not resolve`);
  }
  for (const answer of answers) {
    if (isBlockedAddress(answer.address)) {
      throw new BlockedUrlError(`Host "${cleanHost}" resolves to a blocked address`);
    }
  }
  return answers[0];
}

export type RawResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};

export type SendFn = (
  url: URL,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    address: string;
    family: number;
    signal?: AbortSignal;
  },
) => Promise<RawResponse>;

export type HeaderBag =
  | Record<string, string | undefined | null>
  | { forEach(callback: (value: string, key: string) => void): void };

export interface SafeFetchInit {
  method?: string;
  headers?: HeaderBag;
  body?: string | Buffer | Uint8Array | null;
  signal?: AbortSignal;
}

export interface SafeFetchDeps {
  provider?: string;
  env?: NodeJS.ProcessEnv;
  lookup?: LookupFn;
  send?: SendFn;
}

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function normalizeHeaders(headers: SafeFetchInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (value !== undefined && value !== null) result[key] = String(value);
  }
  return result;
}

function toBuffer(body: SafeFetchInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf-8");
  return Buffer.from(body);
}

function getHeader(response: RawResponse, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

const defaultSend: SendFn = (url, options) =>
  new Promise<RawResponse>((resolve, reject) => {
    const headers: Record<string, string> = {
      ...options.headers,
      host: url.host,
    };
    if (options.body) {
      headers["content-length"] = String(options.body.length);
    }

    const request = https.request(
      url,
      {
        method: options.method,
        headers,
        servername: url.hostname,
        signal: options.signal,
        // Pinned lookup: the TLS connection always goes to the address we
        // validated, never to a fresh DNS answer.
        lookup: (_hostname, _opts, callback) => {
          callback(null, options.address, options.family);
        },
      } as Parameters<typeof https.request>[1],
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });

/**
 * fetch() replacement for LLM provider calls. The URL must pass
 * validateLlmBaseUrl for the given provider, DNS answers must be public,
 * the connection is pinned to the validated address, and redirects are
 * re-validated on every hop.
 */
export async function safeFetch(
  input: string | URL | { url: string },
  init: SafeFetchInit = {},
  deps: SafeFetchDeps = {},
): Promise<Response> {
  const provider = deps.provider ?? "custom";
  const env = deps.env ?? process.env;
  const lookup = deps.lookup ?? defaultLookup;
  const send = deps.send ?? defaultSend;

  let currentUrl =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  let method = (init.method ?? "GET").toUpperCase();
  let headers = normalizeHeaders(init.headers);
  let body = toBuffer(init.body);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsedUrl = validateLlmBaseUrl(provider, currentUrl, env);
    const pinned = await resolvePinnedAddress(parsedUrl.hostname, lookup);
    const response = await send(parsedUrl, {
      method,
      headers,
      body,
      address: pinned.address,
      family: pinned.family,
      signal: init.signal,
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.set(key, value);
        }
      }
      return new Response(response.body.length > 0 ? new Uint8Array(response.body) : null, {
        status: response.status,
        headers: responseHeaders,
      });
    }

    const location = getHeader(response, "location");
    if (!location) {
      throw new BlockedUrlError("Redirect response without a Location header");
    }
    if (hop === MAX_REDIRECTS) {
      throw new BlockedUrlError("Too many redirects");
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, parsedUrl);
    } catch {
      throw new BlockedUrlError("Invalid redirect target");
    }

    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      delete headers["content-type"];
      delete headers["content-length"];
    }
    currentUrl = nextUrl.toString();
  }

  throw new BlockedUrlError("Too many redirects");
}

/** Build a fetch function bound to one provider for the provider SDKs. */
export function createSafeFetch(provider: string): typeof fetch {
  const bound = ((input: string | URL | { url: string }, init?: SafeFetchInit) =>
    safeFetch(input, init ?? {}, { provider })) as unknown as typeof fetch;
  return bound;
}
