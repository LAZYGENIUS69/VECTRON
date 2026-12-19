import type { AgentAnalysisResponse, DetectedProcess, GraphData, LLMConfig } from '../types/graph';
import { detectProcessesLocally, getLocalFileContent, parseZipLocally } from './local-parser';
import { getTurnstileToken } from './turnstile';

const BASE = '/api';
const HEALTH_ENDPOINT = '/health';

// Session id for the server-side graph created by POST /api/clone (or
// /api/upload). The server is session-scoped: every upload/clone creates
// its own session, and /api/file + the AI routes resolve the graph from
// this id. Kept in sessionStorage (not localStorage) so it dies with the
// tab, matching the server's 30-min idle / 60-min absolute TTL.
const SESSION_STORAGE_KEY = 'vectron_session_id';

export function getSessionId(): string | null {
    try {
        return sessionStorage.getItem(SESSION_STORAGE_KEY);
    } catch {
        return null;
    }
}

export function setSessionId(sessionId: string | null): void {
    try {
        if (sessionId) {
            sessionStorage.setItem(SESSION_STORAGE_KEY, sessionId);
        } else {
            sessionStorage.removeItem(SESSION_STORAGE_KEY);
        }
    } catch {
        // sessionStorage unavailable (private mode, etc.) — server calls
        // still work for the local-parse path, which sends graphData.
    }
}

/** Headers carrying the current Vectron session, when one exists. */
function sessionHeaders(): Record<string, string> {
    const sessionId = getSessionId();
    return sessionId ? { 'X-Vectron-Session': sessionId } : {};
}

function withSessionHeaders(headers: Record<string, string>): Record<string, string> {
    return { ...headers, ...sessionHeaders() };
}

/** Turnstile token for heavy routes, when Turnstile is configured. */
async function turnstileHeaders(): Promise<Record<string, string>> {
    const token = await getTurnstileToken();
    return token ? { 'X-Turnstile-Token': token } : {};
}

async function isLocalBackendReachable(): Promise<boolean> {
    try {
        const res = await fetch(HEALTH_ENDPOINT, { method: 'GET' });
        return res.ok;
    } catch {
        return false;
    }
}

async function buildApiError(res: Response): Promise<Error> {
    const contentType = res.headers.get('content-type') || '';
    let message = res.statusText || `Server error ${res.status}`;

    if (contentType.includes('application/json')) {
        const body = await res.json().catch(() => null) as { error?: string; explanation?: string } | null;
        message = body?.error ?? body?.explanation ?? message;
    } else {
        const text = await res.text().catch(() => '');
        if (text.trim()) {
            message = text
                .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
        }
    }

    if (!message || /^error$/i.test(message)) {
        message = `Server error ${res.status}`;
    }

    if (res.status === 413) {
        return new Error(message || 'Repository archive is too large for the current VECTRON upload limit.');
    }

    if (res.status >= 500 && /internal server error/i.test(message)) {
        return new Error('VECTRON could not process this repository. Try a smaller ZIP or a repo root without build artifacts.');
    }

    if (
        res.status >= 500 &&
        message.toLowerCase().includes('internal server error') &&
        !(await isLocalBackendReachable())
    ) {
        return new Error('VECTRON backend is not reachable. Start the server in `vectron-app` and refresh the page.');
    }

    return new Error(message || `Server error ${res.status}`);
}

async function fetchFromApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    try {
        return await fetch(input, init);
    } catch (error) {
        if (!(await isLocalBackendReachable())) {
            throw new Error('VECTRON backend is not reachable. Start the server in `vectron-app` and refresh the page.');
        }

        throw error instanceof Error ? error : new Error('Network request failed');
    }
}

/** Upload a zip file and receive the parsed graph JSON. */
export async function uploadZip(file: File): Promise<GraphData> {
    return parseZipLocally(file);
}

function graphPayloadIsLarge(graphData: GraphData): boolean {
    if (graphData.nodes.length > 1500 || graphData.edges.length > 4000) return true;

    try {
        return new TextEncoder().encode(JSON.stringify({ graphData })).length > 3 * 1024 * 1024;
    } catch {
        return true;
    }
}

export async function cloneGithubRepo(githubUrl: string): Promise<GraphData> {
    const res = await fetchFromApi(`${BASE}/clone`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ githubUrl }),
    });

    if (!res.ok) {
        throw await buildApiError(res);
    }

    const body = (await res.json()) as GraphData & { sessionId?: string };
    if (typeof body.sessionId === 'string' && body.sessionId) {
        setSessionId(body.sessionId);
    }
    return body;
}

/** Fetch source code of a specific file from the server cache. */
export async function fetchFile(filePath: string): Promise<string> {
    const localContent = getLocalFileContent(filePath);
    if (localContent !== undefined) {
        return localContent;
    }

    const sessionId = getSessionId();
    const fileUrl = sessionId
        ? `${BASE}/file?path=${encodeURIComponent(filePath)}&sessionId=${encodeURIComponent(sessionId)}`
        : `${BASE}/file?path=${encodeURIComponent(filePath)}`;
    const res = await fetchFromApi(fileUrl, { headers: sessionHeaders() });
    if (!res.ok) {
        throw await buildApiError(res);
    }
    const data = await res.json();
    return data.content;
}

export async function detectProcesses(graphData: GraphData, focusNode?: string | null): Promise<DetectedProcess[]> {
    if (graphPayloadIsLarge(graphData)) {
        return detectProcessesLocally(graphData, focusNode);
    }

    const res = await fetchFromApi(`${BASE}/processes`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ graphData, focusNode: focusNode || undefined }),
    });

    if (!res.ok) {
        const error = await buildApiError(res);
        if (/cors origin not allowed|payload too large|request entity too large/i.test(error.message)) {
            return detectProcessesLocally(graphData, focusNode);
        }
        throw error;
    }

    const body = await res.json().catch(() => ({ processes: [] }));
    const processes = Array.isArray(body.processes) ? body.processes : [];
    return processes.length > 0 ? processes : detectProcessesLocally(graphData, focusNode);
}

export async function queryCodebase(
    graphData: GraphData,
    question: string,
    llmConfig?: LLMConfig,
): Promise<{ explanation: string; relevantNodes: string[]; provider: string }> {
    const res = await fetchFromApi(`${BASE}/query`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ graphData, question, llmConfig }),
    });

    if (!res.ok) {
        throw await buildApiError(res);
    }

    const body = await res.json().catch(() => ({
        explanation: '',
        relevantNodes: [],
        provider: '',
    }));

    return {
        explanation: typeof body.explanation === 'string' ? body.explanation : '',
        relevantNodes: Array.isArray(body.relevantNodes) ? body.relevantNodes : [],
        provider: typeof body.provider === 'string' ? body.provider : '',
    };
}

export async function fetchNodeSummary(
    graphData: GraphData,
    nodeId: string,
    label: string,
    type: string,
): Promise<string> {
    const res = await fetchFromApi(`${BASE}/node-summary`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ graphData, nodeId, label, type }),
    });

    if (!res.ok) {
        throw await buildApiError(res);
    }

    const body = await res.json().catch(() => ({
        summary: '',
    }));

    return typeof body.summary === 'string' ? body.summary : '';
}

export async function generateReport(graphData: GraphData): Promise<string> {
    const res = await fetchFromApi(`${BASE}/report`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ graphData }),
    });

    if (!res.ok) {
        throw await buildApiError(res);
    }

    const body = await res.json().catch(() => ({ report: '' }));
    return typeof body.report === 'string' ? body.report : '';
}

export async function generateAgentAnalysis(graphData: GraphData): Promise<AgentAnalysisResponse> {
    const res = await fetchFromApi(`${BASE}/agent-analysis`, {
        method: 'POST',
        headers: withSessionHeaders({ 'Content-Type': 'application/json', ...(await turnstileHeaders()) }),
        body: JSON.stringify({ graphData }),
    });

    if (!res.ok) {
        throw await buildApiError(res);
    }

    const body = await res.json().catch(() => ({
        agents: {
            security: { title: 'Security Analysis', icon: '🔴', content: '' },
            architecture: { title: 'Architecture Review', icon: '🔵', content: '' },
            performance: { title: 'Performance Audit', icon: '🟡', content: '' },
            quality: { title: 'Code Quality', icon: '🟢', content: '' },
            onboarding: { title: 'Onboarding Guide', icon: '⚡', content: '' },
        },
        generatedAt: '',
    }));

    return body as AgentAnalysisResponse;
}
