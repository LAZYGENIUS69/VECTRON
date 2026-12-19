/**
 * Cloudflare Turnstile helper (env-guarded).
 *
 * When VITE_TURNSTILE_SITE_KEY is not set, getTurnstileToken() returns null
 * and the app works as before (local dev). When it is set, an invisible
 * widget issues a single-use token that the API client sends in the
 * X-Turnstile-Token header on heavy routes (clone, LLM).
 */

interface TurnstileApi {
    render(
        container: HTMLElement,
        options: {
            sitekey: string;
            size?: 'normal' | 'compact' | 'flexible' | 'invisible';
            callback?: (token: string) => void;
            'error-callback'?: () => void;
            'expired-callback'?: () => void;
            'timeout-callback'?: () => void;
        },
    ): string;
    reset(widgetId?: string): void;
    remove(widgetId?: string): void;
}

declare global {
    interface Window {
        turnstile?: TurnstileApi;
    }
}

const SITE_KEY = ((import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) ?? '').trim();
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise: Promise<void> | null = null;
let widgetId: string | null = null;
let container: HTMLDivElement | null = null;
let pendingResolve: ((token: string | null) => void) | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function isTurnstileConfigured(): boolean {
    return Boolean(SITE_KEY);
}

function loadScript(): Promise<void> {
    if (typeof window === 'undefined') return Promise.resolve();
    if (window.turnstile) return Promise.resolve();
    if (!scriptPromise) {
        scriptPromise = new Promise<void>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = SCRIPT_URL;
            script.async = true;
            script.defer = true;
            script.onload = () => resolve();
            script.onerror = () => {
                scriptPromise = null;
                reject(new Error('Could not load Turnstile'));
            };
            document.head.appendChild(script);
        });
    }
    return scriptPromise;
}

function settle(token: string | null): void {
    const resolve = pendingResolve;
    pendingResolve = null;
    if (resolve) resolve(token);
}

async function ensureWidget(): Promise<void> {
    const turnstile = window.turnstile;
    if (!turnstile) throw new Error('Turnstile is not available');
    if (widgetId) return;

    if (!container) {
        container = document.createElement('div');
        container.id = 'vectron-turnstile';
        container.style.position = 'fixed';
        container.style.bottom = '0';
        container.style.right = '0';
        container.style.visibility = 'hidden';
        document.body.appendChild(container);
    }

    widgetId = await new Promise<string>((resolve) => {
        const id = turnstile.render(container as HTMLDivElement, {
            sitekey: SITE_KEY,
            size: 'invisible',
            callback: (token) => settle(token),
            'error-callback': () => settle(null),
            'expired-callback': () => undefined,
            'timeout-callback': () => settle(null),
        });
        resolve(id);
    });
}

async function issueToken(timeoutMs: number): Promise<string | null> {
    try {
        await loadScript();
        if (!window.turnstile) return null;
        await ensureWidget();
        const turnstile = window.turnstile;
        return await new Promise<string | null>((resolve) => {
            pendingResolve = resolve;
            turnstile.reset(widgetId ?? undefined);
            setTimeout(() => settle(null), timeoutMs);
        });
    } catch {
        return null;
    }
}

/**
 * Returns a fresh Turnstile token, or null when Turnstile is not configured
 * or could not produce a token within the timeout. Calls are serialized
 * because tokens are single-use and the widget has one pending callback.
 */
export function getTurnstileToken(timeoutMs = 12_000): Promise<string | null> {
    if (!SITE_KEY || typeof window === 'undefined') return Promise.resolve(null);
    const next = queue.then(() => issueToken(timeoutMs), () => issueToken(timeoutMs));
    queue = next.catch(() => undefined);
    return next;
}
