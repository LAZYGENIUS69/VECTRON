import { useMemo, useState } from 'react';
import type { IngestReport } from '../lib/ingest/protocol';

type ReportTab = 'skipped' | 'ambiguous' | 'large' | 'warnings';

const MAX_ROWS = 300;

const REASON_LABELS: Record<string, string> = {
    ignored_dir: 'Ignored folder',
    binary: 'Binary',
    lockfile: 'Lockfile',
    minified: 'Minified',
    generated: 'Generated',
    vendored: 'Vendored',
    unsupported_type: 'Unsupported type',
};

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function formatMs(ms: number | undefined): string {
    if (ms === undefined) return '--';
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
    return `${Math.round(ms)} ms`;
}

export default function IndexReportPanel({ report, onClose }: { report: IngestReport; onClose: () => void }) {
    const [tab, setTab] = useState<ReportTab>('skipped');

    const skippedByReason = useMemo(() => {
        const counts = new Map<string, number>();
        for (const item of report.skipped) {
            counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
        }
        return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    }, [report]);

    return (
        <aside className="index-report-panel" aria-label="Index report">
            <div className="index-report-head">
                <div>
                    <strong>Index report</strong>
                    <span className="index-report-project" title={report.projectId}>
                        {report.projectId.slice(0, 12)}
                    </span>
                </div>
                <button type="button" className="index-report-close" onClick={onClose} aria-label="Close index report">
                    &times;
                </button>
            </div>

            <div className="index-report-stats">
                <span>{report.totalFiles} files</span>
                <span>{report.parsedFiles} parsed</span>
                <span>{report.skippedFiles} skipped</span>
                <span>{report.ambiguousCalls.length} ambiguous calls</span>
                {report.warnings.length > 0 && <span>{report.warnings.length} warnings</span>}
            </div>

            <div className="index-report-stats" aria-label="Phase timings">
                <span>Parse {formatMs(report.timings?.parseMs)}</span>
                <span>Resolve {formatMs(report.timings?.resolveMs)}</span>
                <span>Layout {formatMs(report.timings?.layoutMs)}</span>
            </div>

            <div className="index-report-tabs" role="tablist">
                <button
                    type="button"
                    className={`index-report-tab ${tab === 'skipped' ? 'active' : ''}`}
                    onClick={() => setTab('skipped')}
                >
                    Skipped ({report.skippedFiles})
                </button>
                <button
                    type="button"
                    className={`index-report-tab ${tab === 'ambiguous' ? 'active' : ''}`}
                    onClick={() => setTab('ambiguous')}
                >
                    Ambiguous ({report.ambiguousCalls.length})
                </button>
                <button
                    type="button"
                    className={`index-report-tab ${tab === 'large' ? 'active' : ''}`}
                    onClick={() => setTab('large')}
                >
                    Large ({report.tooLargeForAst.length})
                </button>
                <button
                    type="button"
                    className={`index-report-tab ${tab === 'warnings' ? 'active' : ''}`}
                    onClick={() => setTab('warnings')}
                >
                    Warnings ({report.warnings.length})
                </button>
            </div>

            <div className="index-report-body">
                {tab === 'skipped' && (
                    <>
                        {skippedByReason.length > 0 && (
                            <div className="index-report-chips">
                                {skippedByReason.map(([reason, count]) => (
                                    <span key={reason} className="index-report-chip">
                                        {REASON_LABELS[reason] ?? reason}: {count}
                                    </span>
                                ))}
                            </div>
                        )}
                        {report.skipped.length === 0 ? (
                            <div className="index-report-empty">No files skipped.</div>
                        ) : (
                            report.skipped.slice(0, MAX_ROWS).map((item) => (
                                <div key={`${item.reason}:${item.path}`} className="index-report-row">
                                    <span className="index-report-row-path" title={item.path}>{item.path}</span>
                                    <span className="index-report-row-meta">{REASON_LABELS[item.reason] ?? item.reason}</span>
                                    <span className="index-report-row-meta">{formatBytes(item.bytes)}</span>
                                </div>
                            ))
                        )}
                        {report.skipped.length > MAX_ROWS && (
                            <div className="index-report-more">+ {report.skipped.length - MAX_ROWS} more files</div>
                        )}
                    </>
                )}

                {tab === 'ambiguous' && (
                    <>
                        {report.ambiguousCalls.length === 0 ? (
                            <div className="index-report-empty">No ambiguous calls. No CALLS edge was guessed.</div>
                        ) : (
                            report.ambiguousCalls.slice(0, MAX_ROWS).map((item) => (
                                <div key={`${item.file}:${item.callee}`} className="index-report-row">
                                    <span className="index-report-row-path" title={item.file}>{item.file}</span>
                                    <span className="index-report-row-meta">{item.callee}()</span>
                                    <span className="index-report-row-meta">{item.candidates} targets</span>
                                </div>
                            ))
                        )}
                        {report.ambiguousCalls.length > MAX_ROWS && (
                            <div className="index-report-more">+ {report.ambiguousCalls.length - MAX_ROWS} more calls</div>
                        )}
                    </>
                )}

                {tab === 'large' && (
                    <>
                        {report.tooLargeForAst.length === 0 ? (
                            <div className="index-report-empty">No file was over the AST parse limit.</div>
                        ) : (
                            report.tooLargeForAst.slice(0, MAX_ROWS).map((item) => (
                                <div key={item.path} className="index-report-row">
                                    <span className="index-report-row-path" title={item.path}>{item.path}</span>
                                    <span className="index-report-row-meta">import scan only</span>
                                    <span className="index-report-row-meta">{formatBytes(item.bytes)}</span>
                                </div>
                            ))
                        )}
                        {report.tooLargeForAst.length > MAX_ROWS && (
                            <div className="index-report-more">+ {report.tooLargeForAst.length - MAX_ROWS} more files</div>
                        )}
                    </>
                )}

                {tab === 'warnings' && (
                    <>
                        {report.warnings.length === 0 ? (
                            <div className="index-report-empty">No parse warnings.</div>
                        ) : (
                            report.warnings.slice(0, MAX_ROWS).map((item, index) => (
                                <div key={`${item.path}:${item.code}:${index}`} className="index-report-row">
                                    <span className="index-report-row-path" title={item.path}>{item.path}</span>
                                    <span className="index-report-row-meta">{item.code}{item.line ? ` L${item.line}` : ''}</span>
                                    <span className="index-report-row-meta" title={item.message}>{item.message}</span>
                                </div>
                            ))
                        )}
                        {report.warnings.length > MAX_ROWS && (
                            <div className="index-report-more">+ {report.warnings.length - MAX_ROWS} more warnings</div>
                        )}
                    </>
                )}
            </div>
        </aside>
    );
}
