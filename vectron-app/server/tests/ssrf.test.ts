/**
 * SSRF guard tests: URL allowlist, blocked IP ranges, DNS rebinding
 * (address pinning) and redirects.
 */
import { describe, expect, it } from "vitest";
import {
  BlockedUrlError,
  isBlockedAddress,
  isBlockedIpv4,
  isBlockedIpv6,
  resolvePinnedAddress,
  safeFetch,
  validateLlmBaseUrl,
  type LookupFn,
  type RawResponse,
  type SendFn,
} from "../src/ssrf";

const env = { LLM_ALLOWED_HOSTS: "rebind.example,public.example" } as unknown as NodeJS.ProcessEnv;

function lookupFrom(map: Record<string, Array<{ address: string; family: number }>>): LookupFn {
  return async (hostname) => {
    const answers = map[hostname];
    if (!answers) throw new Error(`ENOTFOUND ${hostname}`);
    return answers;
  };
}

function jsonResponse(body: unknown): RawResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(body)),
  };
}

describe("blocked IP ranges", () => {
  it("blocks private, loopback, link-local, metadata, CGNAT and reserved IPv4", () => {
    const blocked = [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpv4(ip), ip).toBe(true);
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1"]) {
      expect(isBlockedIpv4(ip), ip).toBe(false);
    }
  });

  it("blocks loopback, unique-local, link-local and mapped IPv6", () => {
    const blocked = [
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::7f00:1",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpv6(ip), ip).toBe(true);
    }
    expect(isBlockedIpv6("2606:4700:4700::1111")).toBe(false);
  });
});

describe("LLM base URL allowlist", () => {
  it("accepts official provider hosts and allowlisted custom hosts", () => {
    expect(validateLlmBaseUrl("openai", "https://api.openai.com/v1", env).hostname).toBe("api.openai.com");
    expect(validateLlmBaseUrl("openai", undefined, env).hostname).toBe("api.openai.com");
    expect(validateLlmBaseUrl("custom", "https://openrouter.ai/api/v1", env).hostname).toBe("openrouter.ai");
    expect(validateLlmBaseUrl("custom", "https://rebind.example/v1", env).hostname).toBe("rebind.example");
  });

  it("rejects non-https, credentials, non-default ports and unknown hosts", () => {
    const bad = [
      "http://api.openai.com/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com:8443/v1",
      "https://evil.example/v1",
      "https://api.openai.com.evil.example/v1",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://169.254.169.254/latest",
      "https://[::1]/v1",
      "https://10.0.0.5/v1",
    ];
    for (const url of bad) {
      expect(() => validateLlmBaseUrl("custom", url, env), url).toThrow(BlockedUrlError);
    }
    expect(() => validateLlmBaseUrl("openai", "https://evil.example/v1", env)).toThrow(BlockedUrlError);
    expect(() => validateLlmBaseUrl("custom", undefined, env)).toThrow(BlockedUrlError);
  });

  it("rejects a hostname that resolves to a private or metadata address", async () => {
    const lookup = lookupFrom({
      "rebind.example": [{ address: "127.0.0.1", family: 4 }],
      "public.example": [{ address: "93.184.216.34", family: 4 }],
      "mixed.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ],
    });
    await expect(resolvePinnedAddress("rebind.example", lookup)).rejects.toThrow(BlockedUrlError);
    await expect(resolvePinnedAddress("mixed.example", lookup)).rejects.toThrow(BlockedUrlError);
    const pinned = await resolvePinnedAddress("public.example", lookup);
    expect(pinned.address).toBe("93.184.216.34");
  });
});

describe("DNS rebinding and redirects", () => {
  it("pins the validated IP so a changed DNS answer is never used", async () => {
    let lookups = 0;
    const lookup: LookupFn = async () => {
      lookups += 1;
      return lookups === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    let connectedTo: string | undefined;
    const send: SendFn = async (_url, options) => {
      connectedTo = options.address;
      return jsonResponse({ ok: true });
    };

    const res = await safeFetch(
      "https://rebind.example/v1/chat/completions",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      { provider: "custom", env, lookup, send },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(connectedTo).toBe("93.184.216.34");
    expect(lookups).toBe(1);
  });

  it("rejects a redirect to a private or metadata address before following it", async () => {
    const lookup = lookupFrom({ "rebind.example": [{ address: "93.184.216.34", family: 4 }] });
    let sends = 0;
    const send: SendFn = async () => {
      sends += 1;
      return { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" }, body: Buffer.alloc(0) };
    };

    await expect(
      safeFetch("https://rebind.example/v1", {}, { provider: "custom", env, lookup, send }),
    ).rejects.toThrow(BlockedUrlError);
    expect(sends).toBe(1);
  });

  it("rejects a redirect to a host outside the allowlist", async () => {
    const lookup = lookupFrom({ "rebind.example": [{ address: "93.184.216.34", family: 4 }] });
    const send: SendFn = async () => ({
      status: 301,
      headers: { location: "https://evil.example/v1" },
      body: Buffer.alloc(0),
    });

    await expect(
      safeFetch("https://rebind.example/v1", {}, { provider: "custom", env, lookup, send }),
    ).rejects.toThrow(BlockedUrlError);
  });

  it("stops after 3 redirects and follows a valid redirect to an allowed public host", async () => {
    const lookup = lookupFrom({
      "rebind.example": [{ address: "93.184.216.34", family: 4 }],
      "public.example": [{ address: "93.184.216.34", family: 4 }],
    });

    const redirectingSend: SendFn = async () => ({
      status: 302,
      headers: { location: "https://rebind.example/v1/loop" },
      body: Buffer.alloc(0),
    });
    await expect(
      safeFetch("https://rebind.example/v1", {}, { provider: "custom", env, lookup, send: redirectingSend }),
    ).rejects.toThrow(/Too many redirects/);

    let calls = 0;
    const oneRedirectSend: SendFn = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 302,
          headers: { location: "https://public.example/v1/ok" },
          body: Buffer.alloc(0),
        };
      }
      return jsonResponse({ redirected: true });
    };
    const res = await safeFetch(
      "https://rebind.example/v1",
      {},
      { provider: "custom", env, lookup, send: oneRedirectSend },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ redirected: true });
    expect(calls).toBe(2);
  });
});
