import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { uploadZip } from '../lib/api';
import { downloadGithubZip } from '../lib/github-zip';
import type { GraphData } from '../types/graph';
import type { IngestProgress, IngestReport } from '../lib/ingest/protocol';

interface UploadZoneProps {
    onGraph: (data: GraphData, report?: IngestReport) => void;
}

type UploadMode = 'zip' | 'github';
type LoadingMode = 'zip' | 'github' | null;

const EXAMPLE_REPOS = [
    'google/gson',
    'facebook/react',
    'sindresorhus/got',
    'microsoft/typescript',
] as const;

const PHASE_LABELS: Record<IngestProgress['phase'], string> = {
    reading: 'Reading archive...',
    parsing: 'Parsing files in workers...',
    resolving: 'Resolving imports and calls...',
};

const MAX_TREE_ROWS = 80;

function buildGithubUrl(example: string) {
    return `https://github.com/${example}`;
}

interface TreeDir {
    name: string;
    dirs: Map<string, TreeDir>;
    files: string[];
}

function insertPath(root: TreeDir, filePath: string) {
    const parts = filePath.split('/');
    let current = root;
    parts.forEach((part, index) => {
        if (index === parts.length - 1) {
            current.files.push(part);
            return;
        }
        let next = current.dirs.get(part);
        if (!next) {
            next = { name: part, dirs: new Map(), files: [] };
            current.dirs.set(part, next);
        }
        current = next;
    });
}

function PartialFileTree({ paths }: { paths: string[] }) {
    const rows = useMemo(() => {
        const root: TreeDir = { name: '', dirs: new Map(), files: [] };
        paths.forEach((filePath) => insertPath(root, filePath));
        const output: { depth: number; label: string; kind: 'dir' | 'file' }[] = [];
        const walk = (dir: TreeDir, depth: number) => {
            if (output.length >= MAX_TREE_ROWS) return;
            const dirNames = Array.from(dir.dirs.keys()).sort((a, b) => a.localeCompare(b));
            for (const name of dirNames) {
                if (output.length >= MAX_TREE_ROWS) return;
                output.push({ depth, label: name, kind: 'dir' });
                walk(dir.dirs.get(name)!, depth + 1);
            }
            const fileNames = [...dir.files].sort((a, b) => a.localeCompare(b));
            for (const name of fileNames) {
                if (output.length >= MAX_TREE_ROWS) return;
                output.push({ depth, label: name, kind: 'file' });
            }
        };
        walk(root, 0);
        return output;
    }, [paths]);

    return (
        <div className="upload-file-tree" aria-label="Files found so far">
            {rows.map((row, index) => (
                <div
                    key={`${row.kind}-${index}-${row.label}`}
                    className={`upload-file-tree-row ${row.kind === 'dir' ? 'is-dir' : ''}`}
                    style={{ paddingLeft: 10 + row.depth * 12 }}
                    title={row.label}
                >
                    {row.kind === 'dir' ? `${row.label}/` : row.label}
                </div>
            ))}
            {paths.length > rows.length && (
                <div className="upload-file-tree-more">+ {paths.length - rows.length} more files...</div>
            )}
        </div>
    );
}

export default function UploadZone({ onGraph }: UploadZoneProps) {
    const inputRef = useRef<HTMLInputElement>(null);
    const abortRef = useRef<AbortController | null>(null);
    const [mode, setMode] = useState<UploadMode>('zip');
    const [dragging, setDragging] = useState(false);
    const [loadingMode, setLoadingMode] = useState<LoadingMode>(null);
    const [githubUrl, setGithubUrl] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [progress, setProgress] = useState<IngestProgress | null>(null);
    const [partialFiles, setPartialFiles] = useState<string[]>([]);

    const isLoading = loadingMode !== null;
    const canAnalyzeGithub = githubUrl.trim().length > 0 && !isLoading;

    useEffect(() => () => abortRef.current?.abort(), []);

    const runIngest = useCallback(async (file: File, controller: AbortController) => {
        setMode('zip');
        setLoadingMode('zip');
        setProgress({ phase: 'reading', filesDone: 0, filesTotal: 0, bytes: 0 });
        setPartialFiles([]);

        try {
            const result = await uploadZip(file, {
                signal: controller.signal,
                onProgress: (next) => setProgress(next),
                onFiles: (paths) => setPartialFiles(paths),
            });
            onGraph(result.graph, result.report);
        } catch (e) {
            if (controller.signal.aborted) {
                setError('Ingest canceled.');
            } else {
                setError(e instanceof Error ? e.message : 'Upload failed');
            }
        } finally {
            abortRef.current = null;
            setLoadingMode(null);
            setProgress(null);
            setPartialFiles([]);
        }
    }, [onGraph]);

    const handleFile = useCallback(async (file: File) => {
        if (!file.name.endsWith('.zip')) {
            setError('Please upload a .zip file.');
            return;
        }

        setError(null);
        const controller = new AbortController();
        abortRef.current = controller;
        await runIngest(file, controller);
    }, [runIngest]);

    const handleCancel = useCallback(() => {
        abortRef.current?.abort();
    }, []);

    const handleGithubAnalyze = useCallback(async () => {
        setError(null);
        setLoadingMode('github');
        setProgress({ phase: 'reading', filesDone: 0, filesTotal: 0, bytes: 0 });
        setPartialFiles([]);

        const controller = new AbortController();
        abortRef.current = controller;

        try {
            const file = await downloadGithubZip(githubUrl, {
                signal: controller.signal,
                onProgress: (bytes) => setProgress({ phase: 'reading', filesDone: 0, filesTotal: 0, bytes }),
            });
            await runIngest(file, controller);
        } catch (e) {
            abortRef.current = null;
            setLoadingMode(null);
            setProgress(null);
            setPartialFiles([]);
            if (controller.signal.aborted) {
                setError('Ingest canceled.');
            } else {
                setError(e instanceof Error ? e.message : 'Repository analysis failed');
            }
        }
    }, [githubUrl, runIngest]);

    const percent = progress && progress.filesTotal > 0
        ? Math.min(100, Math.round((progress.filesDone / progress.filesTotal) * 100))
        : 0;
    const mb = progress ? (progress.bytes / (1024 * 1024)).toFixed(1) : '0.0';

    return (
        <div className="upload-overlay">
            <input
                ref={inputRef}
                type="file"
                accept=".zip"
                style={{ display: 'none' }}
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFile(f);
                }}
            />

            <div className={`upload-box ${dragging ? 'drag' : ''} ${mode === 'github' ? 'is-form' : ''}`}>
                <div className="upload-tabs" role="tablist" aria-label="Repository input mode">
                    <button
                        type="button"
                        className={`upload-tab ${mode === 'zip' ? 'active' : ''}`}
                        onClick={() => {
                            setMode('zip');
                            setError(null);
                        }}
                        disabled={isLoading}
                    >
                        Upload ZIP
                    </button>
                    <button
                        type="button"
                        className={`upload-tab ${mode === 'github' ? 'active' : ''}`}
                        onClick={() => {
                            setMode('github');
                            setError(null);
                        }}
                        disabled={isLoading}
                    >
                        GitHub URL
                    </button>
                </div>

                {mode === 'zip' ? (
                    <div
                        className="upload-pane"
                        onClick={() => !isLoading && inputRef.current?.click()}
                        onDragOver={(e) => {
                            e.preventDefault();
                            setDragging(true);
                        }}
                        onDragLeave={() => setDragging(false)}
                        onDrop={(e) => {
                            e.preventDefault();
                            setDragging(false);
                            const f = e.dataTransfer.files[0];
                            if (f) handleFile(f);
                        }}
                    >
                        <div className="upload-icon" aria-hidden="true">
                            {loadingMode === 'zip' ? (
                                <div style={{ display: 'flex', justifyContent: 'center' }}>
                                    <div className="spinner" />
                                </div>
                            ) : '^'}
                        </div>

                        <div className="upload-title">
                            {loadingMode === 'zip' ? 'Parsing repository...' : 'Upload Repository'}
                        </div>
                        <div className="upload-sub">
                            {loadingMode === 'zip'
                                ? 'Building knowledge graph from AST in your browser'
                                : 'Drag and drop a .zip file or click to browse'}
                        </div>

                        {loadingMode === 'zip' && progress ? (
                            <div
                                className="upload-progress"
                                onClick={(event) => event.stopPropagation()}
                            >
                                <div className="upload-progress-row">
                                    <span>{PHASE_LABELS[progress.phase]}</span>
                                    <span>
                                        {progress.filesDone} / {progress.filesTotal} files &middot; {mb} MB
                                    </span>
                                </div>
                                <div
                                    className="upload-progress-bar"
                                    role="progressbar"
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-valuenow={percent}
                                >
                                    <div className="upload-progress-fill" style={{ width: `${percent}%` }} />
                                </div>
                                {partialFiles.length > 0 && <PartialFileTree paths={partialFiles} />}
                                <button
                                    type="button"
                                    className="upload-cancel-btn"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        handleCancel();
                                    }}
                                >
                                    Cancel
                                </button>
                            </div>
                        ) : (
                            <div className="upload-hint">Supports JS / TS / JSX / TSX / PY / Java / Kotlin / JSON / YAML / MD</div>
                        )}
                    </div>
                ) : (
                    <div className="upload-pane upload-pane-form">
                        <div className="upload-icon" aria-hidden="true">
                            {loadingMode === 'github' ? (
                                <div style={{ display: 'flex', justifyContent: 'center' }}>
                                    <div className="spinner" />
                                </div>
                            ) : '>'}
                        </div>

                        <div className="upload-title">
                            {loadingMode === 'github' ? 'Downloading repository...' : 'Analyze GitHub Repository'}
                        </div>
                        <div className="upload-sub">
                            {loadingMode === 'github'
                                ? `Fetching the latest snapshot from GitHub${progress && progress.bytes > 0 ? ` (${mb} MB)` : ''}`
                                : 'Paste a public GitHub repository URL to analyze it instantly'}
                        </div>

                        <input
                            type="url"
                            className="upload-github-input"
                            value={githubUrl}
                            onChange={(event) => setGithubUrl(event.target.value)}
                            placeholder="https://github.com/username/repository"
                            disabled={isLoading}
                        />

                        <button
                            type="button"
                            className="upload-analyze-btn"
                            onClick={handleGithubAnalyze}
                            disabled={!canAnalyzeGithub}
                        >
                            {loadingMode === 'github' ? (
                                <>
                                    <span className="spinner" />
                                    Downloading...
                                </>
                            ) : (
                                'ANALYZE REPOSITORY ->'
                            )}
                        </button>

                        {loadingMode === 'github' && (
                            <button
                                type="button"
                                className="upload-cancel-btn"
                                onClick={handleCancel}
                            >
                                Cancel
                            </button>
                        )}

                        <div className="upload-examples">
                            <span className="upload-examples-label">Try these:</span>
                            <div className="upload-example-list">
                                {EXAMPLE_REPOS.map((example) => (
                                    <button
                                        key={example}
                                        type="button"
                                        className="upload-example-chip"
                                        onClick={() => setGithubUrl(buildGithubUrl(example))}
                                        disabled={isLoading}
                                    >
                                        {example}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                )}

                {error && <div className="upload-error">{error}</div>}
            </div>
        </div>
    );
}
