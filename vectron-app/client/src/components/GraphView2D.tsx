/**
 * VECTRON — Dependency Propagation Canvas
 * 
 * WebGL graph renderer using Sigma.js with ForceAtlas2 layout.
 * Visualizes code dependency graphs with blast-radius simulation
 * for structural impact analysis.
 * 
 * Architecture:
 *  - Hierarchical seed layout: anchor nodes placed on Fermat spiral,
 *    dependents scattered near their anchor with gaussian jitter
 *  - Adaptive FA2: runtime-inferred base settings merged with
 *    density-aware overrides for organic cluster emergence
 *  - Type-keyed visual encoding: distinct hue per entity kind,
 *    tinted by module membership for cluster-level differentiation
 *  - Depth-graded blast overlay with per-hop color ramp
 */

import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import Graph from 'graphology';
import Sigma from 'sigma';
import FA2Layout from 'graphology-layout-forceatlas2/worker';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import noverlap from 'graphology-layout-noverlap';
import EdgeCurveProgram from '@sigma/edge-curve';
import type { GraphData, GraphNode, GraphEdge } from '../types/graph';
import { createSeededRandom, graphSeed, isTestOrFixturePath } from '../lib/graph-layers';

/* ═══════════════════════════════════════════════════════════════════
   VISUAL ENCODING TABLES
   ═══════════════════════════════════════════════════════════════════ */

// Entity kind → hue. Chosen for maximum mutual contrast on dark bg.
const KIND_HUES: Record<string, string> = {
  file:     '#FF2D55',   // hot rose
  function: '#00C7BE',   // caribbean teal
  class:    '#FF9F0A',   // signal amber
  method:   '#30D158',   // spring green
  python_function: '#3572A5',
  python_class: '#FFD43B',
  config: '#FF9F0A',
  doc: '#888888',
  import:   '#636366',   // neutral gray
  _fallback:'#BF5AF2',   // electric violet
};

// Module membership palette — assigned round-robin by discovery order.
const CLUSTER_HUES = [
  '#ff2d55', '#ff9f0a', '#30d158', '#00c7be',
  '#0a84ff', '#bf5af2', '#ff6b35', '#ffd60a',
  '#5ac8fa', '#ff375f', '#34c759', '#ff8c00',
];

// Relationship kind → visual treatment.
// Structural links (DEFINES) are subtle; semantic links (CALLS) pop.
const LINK_VISUALS: Record<string, { hue: string; opacity: string; width: number }> = {
  CONTAINS: { hue: '#22c55e', opacity: '33', width: 0.3 },
  DEFINES:  { hue: '#06b6d4', opacity: '33', width: 0.3 },
  DOCUMENTS:{ hue: '#94a3b8', opacity: '55', width: 0.4 },
  IMPORTS:  { hue: '#3b82f6', opacity: '44', width: 0.5 },
  CALLS:    { hue: '#8b5cf6', opacity: '33', width: 0.5 },
  EXTENDS:  { hue: '#f97316', opacity: '44', width: 0.7 },
  _fallback:{ hue: '#475569', opacity: '22', width: 0.4 },
};

// Legend data
const NODE_LEGEND = [
  { hue: '#FF2D55', tag: 'File' },
  { hue: '#00C7BE', tag: 'Function' },
  { hue: '#FF9F0A', tag: 'Class' },
  { hue: '#30D158', tag: 'Method' },
  { hue: '#3572A5', tag: 'Python' },
  { hue: '#FF9F0A', tag: 'Config' },
  { hue: '#888888', tag: 'Docs' },
];
const EDGE_LEGEND = [
  { hue: '#06b6d4', tag: 'DEFINES' },
  { hue: '#3b82f6', tag: 'IMPORTS' },
  { hue: '#8b5cf6', tag: 'CALLS' },
  { hue: '#f97316', tag: 'EXTENDS' },
  { hue: '#94a3b8', tag: 'DOCUMENTS' },
];

const POLISH_FRAMES = 18;
const LARGE_GRAPH_THRESHOLD = 15000;
const FAR_NODE_RADIUS = 460;
const BALANCED_RADIUS = 330;
const ISOLATED_RADIUS = 120;
const MAX_EDGE_LENGTH = 280;
const MIN_NODE_GAP = 18;
const CONVERGENCE_SAMPLE_MS = 250;
const CONVERGENCE_EPSILON = 0.004;
const CONVERGENCE_K = 16;

/* ═══════════════════════════════════════════════════════════════════
   UTILITY FUNCTIONS
   ═══════════════════════════════════════════════════════════════════ */

/** Parse 6-char hex to RGB triple */
function hexRgb(h: string): [number, number, number] {
  return [
    parseInt(h.slice(1, 3), 16),
    parseInt(h.slice(3, 5), 16),
    parseInt(h.slice(5, 7), 16),
  ];
}

/** RGB triple back to 6-char hex */
function rgbHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return '#' + [c(r), c(g), c(b)].map(v => v.toString(16).padStart(2, '0')).join('');
}

/**
 * Attenuate a color toward the canvas background (#06060a).
 * `keep` = 1.0 → full brightness.  `keep` = 0.0 → pure background.
 */
function attenuate(hex: string, keep: number): string {
  const [r, g, b] = hexRgb(hex);
  const BG_R = 6, BG_G = 6, BG_B = 10;
  return rgbHex(
    BG_R + (r - BG_R) * keep,
    BG_G + (g - BG_G) * keep,
    BG_B + (b - BG_B) * keep,
  );
}

/**
 * Boost a color toward white for emphasis.
 * `factor` > 1 → brighter.
 */
function brighten(hex: string, factor: number): string {
  const [r, g, b] = hexRgb(hex);
  return rgbHex(
    r + (255 - r) * (factor - 1) / factor,
    g + (255 - g) * (factor - 1) / factor,
    b + (255 - b) * (factor - 1) / factor,
  );
}

/** Linear RGB blend.  t=0 → a,  t=1 → b. */
function tint(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexRgb(a);
  const [br, bg, bb] = hexRgb(b);
  return rgbHex(
    ar + (br - ar) * t,
    ag + (bg - ag) * t,
    ab + (bb - ab) * t,
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes rendered node radius from entity kind and connectivity.
 * Logarithmic degree bonus ensures hub nodes stand out without
 * overwhelming leaf nodes. Hard-capped at 12 px.
 */
function computeNodeRadius(kind: string, degree: number, totalNodes: number): number {
  const BASE: Record<string, number> = {
    file: 5.2, function: 2.3, class: 6.8, method: 1.9, python_function: 2.6, python_class: 6.2, config: 2.4, doc: 3, import: 1.2, _fallback: 3,
  };
  const b     = BASE[kind] ?? BASE._fallback;
  const bonus = Math.log1p(degree) * 0.55;
  const density = totalNodes > 5000 ? 0.34 : totalNodes > 1000 ? 0.5 : 0.72;
  return Math.max(1.2, Math.min((b + bonus) * density, 8.5));
}

/**
 * FA2 mass — heavier nodes repel more, creating natural spacing.
 * Classes are heaviest (central hubs), imports lightest.
 */
function computeNodeMass(kind: string, totalNodes: number): number {
  const scale = totalNodes > 5000 ? 2 : totalNodes > 1000 ? 1.5 : 1;
  const base: Record<string, number> = {
    class: 5, file: 3, function: 2, method: 1.5, python_function: 2, python_class: 4, config: 1.8, doc: 1.8, import: 1, _fallback: 2,
  };
  return (base[kind] ?? base._fallback) * (kind === 'import' ? 1 : scale);
}

function buildSubgraph(source: Graph, includeNode: (nodeId: string) => boolean): Graph {
  const sub = new Graph();
  source.forEachNode((nodeId, attrs) => {
    if (!includeNode(nodeId)) return;
    sub.addNode(nodeId, {
      x: attrs.x as number,
      y: attrs.y as number,
      size: attrs.size as number,
      mass: attrs.mass as number,
    });
  });
  source.forEachEdge((_edgeId, _attrs, sourceId, targetId) => {
    if (sub.hasNode(sourceId) && sub.hasNode(targetId)) {
      sub.addEdge(sourceId, targetId, { weight: 1 });
    }
  });
  return sub;
}

function copyPositions(from: Graph, to: Graph): void {
  from.forEachNode((nodeId, attrs) => {
    if (!to.hasNode(nodeId)) return;
    to.setNodeAttribute(nodeId, 'x', attrs.x as number);
    to.setNodeAttribute(nodeId, 'y', attrs.y as number);
  });
}

function gentlyShapeGraph(graph: Graph, strength = 0.12, includeNode?: (nodeId: string) => boolean) {
  const nodeIds = includeNode ? graph.nodes().filter(includeNode) : graph.nodes();
  if (nodeIds.length === 0) return;
  const degreeOf = (nodeId: string) => {
    if (!includeNode) return graph.degree(nodeId);
    return graph.neighbors(nodeId).filter(includeNode).length;
  };

  let weightedX = 0;
  let weightedY = 0;
  let totalWeight = 0;
  nodeIds.forEach((nodeId) => {
    const attrs = graph.getNodeAttributes(nodeId);
    const degree = degreeOf(nodeId);
    const weight = degree > 0 ? Math.min(8, degree) : 0.35;
    weightedX += (attrs.x as number) * weight;
    weightedY += (attrs.y as number) * weight;
    totalWeight += weight;
  });

  const centerX = weightedX / Math.max(1, totalWeight);
  const centerY = weightedY / Math.max(1, totalWeight);
  const isolated = nodeIds.filter((nodeId) => degreeOf(nodeId) === 0);
  const isolatedIndex = new Map(isolated.map((nodeId, index) => [nodeId, index]));
  const phi = Math.PI * (3 - Math.sqrt(5));

  nodeIds.forEach((nodeId) => {
    const attrs = graph.getNodeAttributes(nodeId);
    const degree = degreeOf(nodeId);
    const x = attrs.x as number;
    const y = attrs.y as number;
    const dx = x - centerX;
    const dy = y - centerY;
    const distance = Math.hypot(dx, dy) || 1;

    if (degree === 0) {
      const index = isolatedIndex.get(nodeId) ?? 0;
      const angle = index * phi;
      const radius = ISOLATED_RADIUS * Math.sqrt((index + 1) / Math.max(1, isolated.length));
      graph.setNodeAttribute(nodeId, 'x', x + (centerX + Math.cos(angle) * radius - x) * strength);
      graph.setNodeAttribute(nodeId, 'y', y + (centerY + Math.sin(angle) * radius - y) * strength);
      return;
    }

    if (distance > FAR_NODE_RADIUS) {
      const targetDistance = BALANCED_RADIUS + Math.min(70, Math.log1p(degree) * 16);
      const pull = strength * clamp((distance - FAR_NODE_RADIUS) / FAR_NODE_RADIUS, 0.08, 0.45);
      graph.setNodeAttribute(nodeId, 'x', x + (centerX + (dx / distance) * targetDistance - x) * pull);
      graph.setNodeAttribute(nodeId, 'y', y + (centerY + (dy / distance) * targetDistance - y) * pull);
    } else {
      graph.setNodeAttribute(nodeId, 'x', x + (centerX - x) * strength * 0.012);
      graph.setNodeAttribute(nodeId, 'y', y + (centerY - y) * strength * 0.012);
    }
  });

  graph.forEachEdge((edgeId, attrs, source, target) => {
    if (includeNode && (!includeNode(source) || !includeNode(target))) return;
    const sourceAttrs = graph.getNodeAttributes(source);
    const targetAttrs = graph.getNodeAttributes(target);
    const sx = sourceAttrs.x as number;
    const sy = sourceAttrs.y as number;
    const tx = targetAttrs.x as number;
    const ty = targetAttrs.y as number;
    const dx = tx - sx;
    const dy = ty - sy;
    const length = Math.hypot(dx, dy);
    if (length <= MAX_EDGE_LENGTH) return;

    const excess = (length - MAX_EDGE_LENGTH) / length;
    const move = excess * strength * 0.35;
    if (degreeOf(source) > 0) {
      graph.setNodeAttribute(source, 'x', sx + dx * move);
      graph.setNodeAttribute(source, 'y', sy + dy * move);
    }
    if (degreeOf(target) > 0) {
      graph.setNodeAttribute(target, 'x', tx - dx * move);
      graph.setNodeAttribute(target, 'y', ty - dy * move);
    }
  });

  if (nodeIds.length <= 4000) {
  for (let i = 0; i < nodeIds.length; i++) {
    const a = nodeIds[i];
    if (degreeOf(a) === 0) continue;
    const aAttrs = graph.getNodeAttributes(a);
    const ax = aAttrs.x as number;
    const ay = aAttrs.y as number;

    for (let j = i + 1; j < nodeIds.length; j++) {
      const b = nodeIds[j];
      if (degreeOf(b) === 0) continue;
      const bAttrs = graph.getNodeAttributes(b);
      const bx = bAttrs.x as number;
      const by = bAttrs.y as number;
      const dx = bx - ax;
      const dy = by - ay;
      const distance = Math.hypot(dx, dy) || 0.001;
      if (distance >= MIN_NODE_GAP) continue;

      const push = (MIN_NODE_GAP - distance) * strength * 0.2;
      const nx = dx / distance;
      const ny = dy / distance;
      graph.setNodeAttribute(a, 'x', ax - nx * push);
      graph.setNodeAttribute(a, 'y', ay - ny * push);
      graph.setNodeAttribute(b, 'x', bx + nx * push);
      graph.setNodeAttribute(b, 'y', by + ny * push);
    }
  }
  }
}

/* ═══════════════════════════════════════════════════════════════════
   COMPONENT
   ═══════════════════════════════════════════════════════════════════ */

/* ═══════════════════════════════════════════════════════════════════
   LOD — module aggregation helpers (huge-graph mode)
   ═══════════════════════════════════════════════════════════════════ */

function lodDirOf(filePath: string): string {
  const parts = (filePath || '').replace(/\\/g, '/').split('/');
  parts.pop();
  return parts.filter(Boolean).join('/');
}

function lodAdaptiveDepth(dirs: string[], target = 300): number {
  let bestDepth = 1;
  let bestDiff = Infinity;
  for (let d = 1; d <= 6; d++) {
    const set = new Set(dirs.map((dir) => {
      const segs = dir.split('/').filter(Boolean);
      return segs.slice(0, d).join('/') || 'root';
    }));
    const diff = Math.abs(set.size - target);
    if (diff < bestDiff) { bestDiff = diff; bestDepth = d; }
  }
  return bestDepth;
}

function lodAggregate(data: GraphData, pathPrefix: string | null): GraphData {
  const prefix = pathPrefix ? pathPrefix.replace(/\\/g, '/').replace(/\/$/, '') : null;
  const nodes = prefix
    ? data.nodes.filter((n) => {
        const p = (n.filePath || '').replace(/\\/g, '/');
        return p === prefix || p.startsWith(prefix + '/');
      })
    : data.nodes;
  if (nodes.length === 0) return { nodes: [], edges: [], crossModuleEdges: 0 };
  const dirs = nodes.map((n) => lodDirOf(n.filePath));
  const depth = lodAdaptiveDepth(dirs);
  const moduleKey = (dir: string) => {
    const segs = dir.split('/').filter(Boolean);
    const d = Math.min(depth, Math.max(1, segs.length));
    return segs.slice(0, d).join('/') || 'root';
  };
  const nodeToMod = new Map<string, string>();
  nodes.forEach((n) => nodeToMod.set(n.id, moduleKey(lodDirOf(n.filePath))));
  const modSet = Array.from(new Set(nodeToMod.values()));
  const modNodes = modSet.map((mod) => {
    const children = nodes.filter((n) => nodeToMod.get(n.id) === mod);
    return {
      id: 'mod:' + mod,
      label: mod.split('/').pop() || mod || 'root',
      type: 'file' as GraphNode['type'],
      fileId: 'mod:' + mod,
      filePath: mod,
      centrality: children.length / Math.max(1, nodes.length),
      module: mod.split('/')[0] || 'root',
    };
  });
  const edgeMap = new Map<string, { source: string; target: string; weight: number }>();
  data.edges.forEach((e) => {
    const sm = nodeToMod.get(e.source);
    const tm = nodeToMod.get(e.target);
    if (!sm || !tm || sm === tm) return;
    const a = 'mod:' + sm;
    const b = 'mod:' + tm;
    const key = a + '->' + b;
    const existing = edgeMap.get(key);
    if (existing) existing.weight += 1;
    else edgeMap.set(key, { source: a, target: b, weight: 1 });
  });
  const modEdges = Array.from(edgeMap.values()).map((e, i) => ({
    id: 'me' + i,
    source: e.source,
    target: e.target,
    kind: 'IMPORTS' as GraphEdge['kind'],
    weight: e.weight,
  }));
  return { nodes: modNodes, edges: modEdges, crossModuleEdges: modEdges.length };
}

interface Props {
  data:           GraphData;
  vectronMode:    boolean;
  fileViewMode:   boolean;
  blastIds:       Set<string>;
  depthMap:       Map<string, number>;
  selectedId:     string | null;
  focusedFileId?: string | null;
  onNodeClick:    (id: string) => void;
  onFileView:     (id: string) => void;
  nodeFilters:    Record<string, boolean>;
  edgeFilters:    Record<string, boolean>;
  queryIds:       Set<string>;
  interactive?:   boolean;
  showControls?:  boolean;
  showLegend?:    boolean;
  showStats?:     boolean;
  hideEdgesOnMove?: boolean;
  allowInvalidContainer?: boolean;
  renderEdgeLabels?: boolean;
  enableEdgeEvents?: boolean;
  onLayoutTiming?: (layoutMs: number) => void;
}

export default function GraphView2D({
  data, vectronMode, fileViewMode, blastIds, depthMap, selectedId, focusedFileId, onNodeClick, onFileView, nodeFilters, edgeFilters, queryIds, interactive = true, showControls = true, showLegend = true, showStats = true, hideEdgesOnMove = true, allowInvalidContainer = false, renderEdgeLabels = false, enableEdgeEvents = false, onLayoutTiming,
}: Props) {

  /* ─── refs ─────────────────────────────────────────────────────── */
  const containerRef = useRef<HTMLDivElement>(null);
  const sigmaRef     = useRef<Sigma | null>(null);
  const graphRef     = useRef<Graph | null>(null);
  const layoutRef    = useRef<FA2Layout | null>(null);
  const timerRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const polishFrameRef = useRef<number | null>(null);
  const layoutStartedAtRef = useRef<number | null>(null);
  const remainingDurationRef = useRef(0);
  const convergenceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const layoutElapsedRef = useRef(0);
  const layoutGraphRef = useRef<Graph | null>(null);
  const lastSampleRef = useRef<Map<string, { x: number; y: number }> | null>(null);
  const sampleNodeIdsRef = useRef<string[] | null>(null);
  const samplePositionsRef = useRef<Float32Array | null>(null);
  const sampleHasPrevRef = useRef(false);
  const lowSamplesRef = useRef(0);
  const restartLayoutRef = useRef<((includeTests: boolean) => void) | null>(null);
  const showTestsRef = useRef(false);
  const onLayoutTimingRef = useRef(onLayoutTiming);

  // Prop mirrors for closure-safe reducer access
  const vModeRef  = useRef(vectronMode);
  const blastRef  = useRef(blastIds);
  const depthRef  = useRef(depthMap);
  const selRef    = useRef(selectedId);
  const clickRef  = useRef(onNodeClick);
  const fileViewModeRef = useRef(fileViewMode);
  const fileViewRef = useRef(onFileView);
  const interactiveRef = useRef(interactive);
  const nFilterRef = useRef(nodeFilters);
  const eFilterRef = useRef(edgeFilters);
  const queryRef  = useRef(queryIds);

  useEffect(() => { setLodShowAll(false); setLodPath(null); }, [data]);
  useEffect(() => { vModeRef.current = vectronMode; }, [vectronMode]);
  useEffect(() => { fileViewModeRef.current = fileViewMode; }, [fileViewMode]);
  useEffect(() => { interactiveRef.current = interactive; }, [interactive]);
  useEffect(() => { blastRef.current = blastIds;     }, [blastIds]);
  useEffect(() => { depthRef.current = depthMap;     }, [depthMap]);
  useEffect(() => { selRef.current   = selectedId;   }, [selectedId]);
  useEffect(() => { clickRef.current = onNodeClick;  }, [onNodeClick]);
  useEffect(() => { fileViewRef.current = onFileView; }, [onFileView]);
  useEffect(() => { nFilterRef.current = nodeFilters; }, [nodeFilters]);
  useEffect(() => { eFilterRef.current = edgeFilters; }, [edgeFilters]);
    useEffect(() => { queryRef.current   = queryIds;     }, [queryIds]);
  useEffect(() => { onLayoutTimingRef.current = onLayoutTiming; }, [onLayoutTiming]);

  const [computing, setComputing] = useState(false);
  const [layoutPaused, setLayoutPaused] = useState(false);
  const [showTests, setShowTests] = useState(false);
  const [lodShowAll, setLodShowAll] = useState(false);
  const [lodPath, setLodPath] = useState<string | null>(null);
  const [lodBudget, setLodBudget] = useState(15000);
  const [lodWarning, setLodWarning] = useState(false);
  const testNodeCount = useMemo(
    () => data.nodes.filter((node) => isTestOrFixturePath(node.filePath || '')).length,
    [data],
  );

  const effectiveData = useMemo(() => {
    if (!data || !data.nodes || data.nodes.length === 0) return data;
    if (lodShowAll) {
      if (data.nodes.length <= lodBudget) return data;
      const keep = new Set(data.nodes.slice(0, lodBudget).map((n) => n.id));
      return {
        nodes: data.nodes.filter((n) => keep.has(n.id)),
        edges: data.edges.filter((e) => keep.has(e.source) && keep.has(e.target)),
        crossModuleEdges: data.crossModuleEdges,
      };
    }
    if (data.nodes.length <= LARGE_GRAPH_THRESHOLD) return data;
    if (lodPath) {
      const prefix = lodPath;
      const filteredNodes = data.nodes.filter((n) => {
        const p = (n.filePath || '').replace(/\\/g, '/');
        return p === prefix || p.startsWith(prefix + '/');
      });
      if (filteredNodes.length > 0 && filteredNodes.length <= Math.max(LARGE_GRAPH_THRESHOLD, lodBudget)) {
        const keep = new Set(filteredNodes.map((n) => n.id));
        return {
          nodes: filteredNodes,
          edges: data.edges.filter((e) => keep.has(e.source) && keep.has(e.target)),
          crossModuleEdges: data.crossModuleEdges,
        };
      }
      return lodAggregate(data, lodPath);
    }
    return lodAggregate(data, null);
  }, [data, lodShowAll, lodPath, lodBudget]);

  /* ─── lifecycle ────────────────────────────────────────────────── */

  const cleanup = useCallback(() => {
    timerRef.current && clearTimeout(timerRef.current);
    timerRef.current = null;
    if (polishFrameRef.current !== null) {
      cancelAnimationFrame(polishFrameRef.current);
      polishFrameRef.current = null;
    }
    if (convergenceTimerRef.current) {
      clearInterval(convergenceTimerRef.current);
      convergenceTimerRef.current = null;
    }
    layoutRef.current?.kill();
    layoutRef.current = null;
    layoutStartedAtRef.current = null;
    remainingDurationRef.current = 0;
    layoutElapsedRef.current = 0;
    layoutGraphRef.current = null;
    lastSampleRef.current = null;
    sampleNodeIdsRef.current = null;
    samplePositionsRef.current = null;
    sampleHasPrevRef.current = false;
    lowSamplesRef.current = 0;
    restartLayoutRef.current = null;
    sigmaRef.current?.kill();
    sigmaRef.current = null;
    graphRef.current = null;
    setComputing(false);
    setLayoutPaused(false);
  }, []);

  // Handle data changes and initialization
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !effectiveData) return;

    let didBoot = false;
    const ro = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      if (!width || !height || didBoot) return;
      didBoot = true;
      ro.disconnect();
      
      cleanup();
      bootstrap(el);
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      cleanup();
    };
      }, [effectiveData, cleanup]); // eslint-disable-line react-hooks/exhaustive-deps

  // Trigger repaint when highlight state or filters change
  useEffect(() => { 
    if (sigmaRef.current) {
        sigmaRef.current.refresh();
    }
  }, [vectronMode, blastIds, depthMap, selectedId, nodeFilters, edgeFilters, queryIds]);

  // Fly camera to file node selected in explorer
  useEffect(() => {
    const s = sigmaRef.current, g = graphRef.current;
    if (!s || !g || !focusedFileId || !g.hasNode(focusedFileId)) return;
    const { x, y } = g.getNodeAttributes(focusedFileId);
    s.getCamera().animate({ x, y, ratio: 0.12 }, { duration: 400 });
  }, [focusedFileId]);

  /* ─── camera controls ──────────────────────────────────────────── */
  const zoomIn  = useCallback(() => sigmaRef.current?.getCamera().animatedZoom({ duration: 180 }), []);
  const zoomOut = useCallback(() => sigmaRef.current?.getCamera().animatedUnzoom({ duration: 180 }), []);
  const finalizeLayout = useCallback(() => {
    const layout = layoutRef.current;
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    if (!layout || !graph || !sigma) return;

    if (layoutStartedAtRef.current !== null) {
      layoutElapsedRef.current += Date.now() - layoutStartedAtRef.current;
      layoutStartedAtRef.current = null;
    }
    timerRef.current && clearTimeout(timerRef.current);
    timerRef.current = null;
    if (convergenceTimerRef.current) {
      clearInterval(convergenceTimerRef.current);
      convergenceTimerRef.current = null;
    }
    restartLayoutRef.current = null;
    layoutRef.current = null;
    layoutGraphRef.current = null;
    remainingDurationRef.current = 0;
    layout.kill();

    const includeTests = showTestsRef.current;
    const visibleGraph = buildSubgraph(
      graph,
      (id) => includeTests || !graph.getNodeAttribute(id, 'isTestFixture'),
    );
    const noverlapIters = visibleGraph.order > 10000 ? 6 : visibleGraph.order > 5000 ? 12 : 26;
    noverlap.assign(visibleGraph, { maxIterations: noverlapIters, settings: { ratio: 1.18, margin: 8 } });
    copyPositions(visibleGraph, graph);

    onLayoutTimingRef.current?.(Math.round(layoutElapsedRef.current));

    const polishFrames = visibleGraph.order > 10000 ? 2 : visibleGraph.order > 5000 ? 6 : POLISH_FRAMES;
    let frame = 0;
    const polish = () => {
      if (visibleGraph.order <= 10000) gentlyShapeGraph(visibleGraph, 0.1);
      copyPositions(visibleGraph, graph);
      sigma.refresh();
      frame += 1;

      if (frame < polishFrames) {
        polishFrameRef.current = requestAnimationFrame(polish);
        return;
      }

      polishFrameRef.current = null;
    };
    polishFrameRef.current = requestAnimationFrame(polish);

    setComputing(false);
    setLayoutPaused(false);
  }, []);

  const startConvergenceSampling = useCallback(() => {
    if (convergenceTimerRef.current) {
      clearInterval(convergenceTimerRef.current);
      convergenceTimerRef.current = null;
    }
    const layoutGraph = layoutGraphRef.current;
    if (!layoutGraph || layoutGraph.order === 0 || layoutGraph.order > 5000) return;
    // Allocate reusable Float32Array for positions (no per-sample Map).
    if (!sampleNodeIdsRef.current || sampleNodeIdsRef.current.length !== layoutGraph.order) {
      const ids: string[] = [];
      layoutGraph.forEachNode((nodeId) => { ids.push(nodeId); });
      sampleNodeIdsRef.current = ids;
      samplePositionsRef.current = new Float32Array(ids.length * 2);
      sampleHasPrevRef.current = false;
    }
    convergenceTimerRef.current = setInterval(() => {
      const lg = layoutGraphRef.current;
      if (!lg || !layoutRef.current || layoutStartedAtRef.current === null) return;
      if (lg.order > 5000) return;
      const ids = sampleNodeIdsRef.current;
      const positions = samplePositionsRef.current;
      if (!ids || !positions || ids.length !== lg.order) return;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      let dispSum = 0;
      let count = 0;
      for (let i = 0; i < ids.length; i++) {
        const attrs = lg.getNodeAttributes(ids[i]);
        const x = attrs.x as number;
        const y = attrs.y as number;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        const px = positions[i * 2];
        const py = positions[i * 2 + 1];
        if (sampleHasPrevRef.current) {
          dispSum += Math.hypot(x - px, y - py);
          count += 1;
        }
        positions[i * 2] = x;
        positions[i * 2 + 1] = y;
      }
      if (!sampleHasPrevRef.current) {
        sampleHasPrevRef.current = true;
        return;
      }
      if (count === 0) return;
      const diag = Math.hypot(maxX - minX, maxY - minY) || 1;
      const meanDisplacement = dispSum / count;
      const normalized = meanDisplacement / diag;
      if (normalized < CONVERGENCE_EPSILON) {
        lowSamplesRef.current += 1;
        if (lowSamplesRef.current >= CONVERGENCE_K) finalizeLayout();
      } else {
        lowSamplesRef.current = 0;
      }
    }, CONVERGENCE_SAMPLE_MS);
  }, [finalizeLayout]);

  const handleToggleTests = useCallback(() => {
    const next = !showTestsRef.current;
    showTestsRef.current = next;
    setShowTests(next);
    restartLayoutRef.current?.(next);
    sigmaRef.current?.refresh();
  }, []);

  const toggleLayoutPause = useCallback(() => {
    const layout = layoutRef.current;
    if (!layout) return;

    if (computing) {
      timerRef.current && clearTimeout(timerRef.current);
      timerRef.current = null;
      if (convergenceTimerRef.current) {
        clearInterval(convergenceTimerRef.current);
        convergenceTimerRef.current = null;
      }

      if (layoutStartedAtRef.current !== null) {
        const elapsed = Date.now() - layoutStartedAtRef.current;
        layoutElapsedRef.current += elapsed;
        remainingDurationRef.current = Math.max(0, remainingDurationRef.current - elapsed);
        layoutStartedAtRef.current = null;
      }

      layout.stop();
      setComputing(false);
      setLayoutPaused(true);
      sigmaRef.current?.refresh();
      return;
    }

    if (!layoutPaused) return;

    layout.start();
    layoutStartedAtRef.current = Date.now();
    lastSampleRef.current = null;
    lowSamplesRef.current = 0;
    startConvergenceSampling();
    setComputing(true);
    setLayoutPaused(false);
    timerRef.current = setTimeout(() => {
      finalizeLayout();
    }, Math.max(remainingDurationRef.current, 0));
  }, [computing, finalizeLayout, layoutPaused, startConvergenceSampling]);

  /* ═════════════════════════════════════════════════════════════════
     BOOTSTRAP — builds the graph, launches layout
     ═════════════════════════════════════════════════════════════════ */

  function bootstrap(container: HTMLDivElement) {
    const { nodes, edges } = effectiveData;
    const N = nodes.length;
    const rand = createSeededRandom(graphSeed(nodes.length, edges.length));

    /* ── 1. SEED LAYOUT — Fermat spiral for anchors ─────────────── */
    const SPIRAL_RADIUS  = Math.sqrt(N) * 30;
    const SCATTER_RADIUS = Math.sqrt(N) * 2.4;
    const PHI            = Math.PI * (3 - Math.sqrt(5));

    const anchors    = nodes.filter(n => n.type === 'file');
    const dependents = nodes.filter(n => n.type !== 'file');

    const anchorPos = new Map<string, { x: number; y: number }>();
    anchors.forEach((node, i) => {
      const theta = i * PHI;
      const r     = SPIRAL_RADIUS * Math.sqrt((i + 1) / Math.max(anchors.length, 1));
      const jitter = SPIRAL_RADIUS * 0.12;
      anchorPos.set(node.id, {
        x: r * Math.cos(theta) + (rand() - 0.5) * jitter,
        y: r * Math.sin(theta) + (rand() - 0.5) * jitter,
      });
    });

    const seedPos = new Map<string, { x: number; y: number }>();
    anchors.forEach(n => seedPos.set(n.id, anchorPos.get(n.id)!));

    dependents.forEach(n => {
      if (n.type === 'import') {
        seedPos.set(n.id, { x: (rand() - 0.5) * 5, y: (rand() - 0.5) * 5 });
        return;
      }
      const parent = n.fileId ? anchorPos.get(n.fileId) : null;
      if (parent) {
        seedPos.set(n.id, {
          x: parent.x + (rand() - 0.5) * SCATTER_RADIUS,
          y: parent.y + (rand() - 0.5) * SCATTER_RADIUS,
        });
      } else {
        seedPos.set(n.id, { x: (rand() - 0.5) * SPIRAL_RADIUS * 0.3, y: (rand() - 0.5) * SPIRAL_RADIUS * 0.3 });
      }
    });

    /* ── 2. DEGREE MAP ───────────────────────────────────────────── */
    const degree = new Map<string, number>();
    nodes.forEach(n => degree.set(n.id, 0));
    edges.forEach(e => {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    });

    /* ── 3. MODULE → HUE MAPPING ────────────────────────────────── */
    const moduleHue = new Map<string, string>();
    nodes.forEach(n => {
      const mod = n.module || 'root';
      if (!moduleHue.has(mod)) {
        moduleHue.set(mod, CLUSTER_HUES[moduleHue.size % CLUSTER_HUES.length]);
      }
    });

    /* ── 4. COMPUTE FINAL NODE COLORS ───────────────────────────── */
    const nodeColor = new Map<string, string>();
    nodes.forEach(n => {
      const kindHue = KIND_HUES[n.type] ?? KIND_HUES._fallback;
      if (n.type === 'import') {
        nodeColor.set(n.id, KIND_HUES.import);
        return;
      }
      const modHue = moduleHue.get(n.module || 'root') ?? CLUSTER_HUES[0];
      nodeColor.set(n.id, tint(kindHue, modHue, 0.30));
    });

    /* ── 5. BUILD GRAPHOLOGY INSTANCE ───────────────────────────── */
    const graph = new Graph();
    graphRef.current = graph;

    nodes.forEach(n => {
      const pos = seedPos.get(n.id) ?? { x: 0, y: 0 };
      graph.addNode(n.id, {
        x:        pos.x,
        y:        pos.y,
        size:     computeNodeRadius(n.type, degree.get(n.id) ?? 0, N),
        color:    nodeColor.get(n.id) ?? KIND_HUES._fallback,
        label:    n.label ?? n.id,
        nodeType: n.type,
        filePath: n.filePath,
        isTestFixture: isTestOrFixturePath(n.filePath || ''),
        mass:     computeNodeMass(n.type, N),
      });
    });

    /* ── 6. ADD EDGES ───────────────────────────────────────────── */
    edges.forEach(e => {
      if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) return;
      if (graph.hasEdge(e.source, e.target)) return;
      const vis = LINK_VISUALS[e.kind] ?? LINK_VISUALS._fallback;
      const w = (e as { weight?: number }).weight ?? 1;
      graph.addEdge(e.source, e.target, {
        kind:      e.kind,
        size:      Math.max(0.5, vis.width * (1 + Math.log1p(w) * 0.35)),
        color:     vis.hue + vis.opacity,
        type:      N > 10000 ? 'line' : 'curved',
        curvature: 0.12 + rand() * 0.08,
      });
    });


    /* ── 7. SIGMA RENDERER ──────────────────────────────────────── */
    const sigma = new Sigma(graph, container, {
      renderLabels: N <= 12000,
      labelFont:    '"Courier New", Courier, monospace',
      labelSize:    11,
      labelWeight:  '600',
      labelColor:   { color: '#e4e4ed' },
      labelRenderedSizeThreshold: N > 5000 ? 12 : 8,
      labelDensity:               N > 5000 ? 0.06 : 0.12,
      labelGridCellSize:          65,
      renderEdgeLabels,
      defaultEdgeType:    'curved',
      edgeProgramClasses: { curved: EdgeCurveProgram },
      defaultEdgeColor:   '#1f2937',
      hideEdgesOnMove,
      enableEdgeEvents,
      allowInvalidContainer,
      minCameraRatio:  0.002,
      maxCameraRatio:  50,
      zIndex:          true,

      nodeReducer: (nid, attrs) => {
        const out = { ...attrs };

        // ── Tests and fixtures layer (hidden by default) ──
        if (!showTestsRef.current && attrs.isTestFixture) {
          out.hidden = true;
          return out;
        }

        // ── Filter visibility ──
        const nodeType = attrs.nodeType as string;
        if (nFilterRef.current[nodeType] === false) {
          out.hidden = true;
          return out;
        }

        const isBlast  = vModeRef.current;
        const blast    = blastRef.current;
        const sel      = selRef.current;
        const query    = queryRef.current;
        const origClr  = attrs.color as string;
        const origSize = attrs.size  as number;

        // ── Blast-radius overlay ──
        if (isBlast && blast.size > 0) {
          if (nid === sel) {
            return { ...out, color: '#FF3B30', size: origSize * 1.8, highlighted: true, zIndex: 4 };
          }
          if (blast.has(nid)) {
            const hop = depthRef.current.get(nid) ?? 99;
            const hopClr = hop === 1 ? '#FF9500' : hop === 2 ? '#FFCC00' : '#30D158';
            const hopMul = hop === 1 ? 1.6 : hop === 2 ? 1.3 : 1.1;
            return { ...out, color: hopClr, size: origSize * hopMul, zIndex: Math.max(1, 4 - hop) };
          }
          return { ...out, color: attenuate(origClr, 0.15), size: origSize * 0.4, zIndex: 0 };
        }

        // ── Selection highlighting ──
        if (sel) {
          const g = graphRef.current;
          if (nid === sel) {
            return { ...out, size: origSize * 1.8, highlighted: true, zIndex: 3 };
          }
          if (g && (g.hasEdge(nid, sel) || g.hasEdge(sel, nid))) {
            return { ...out, size: origSize * 1.3, zIndex: 2 };
          }
          return { ...out, color: attenuate(origClr, 0.20), size: origSize * 0.5, zIndex: 0 };
        }

        // ── AI Query highlighting ──
        if (query.size > 0 && !isBlast) {
          if (query.has(nid)) {
            return { ...out, color: '#FFFFFF', size: origSize * 1.8, zIndex: 3, highlighted: true };
          } else {
            return { ...out, color: attenuate(origClr, 0.12), size: origSize * 0.4, zIndex: 0 };
          }
        }

        return out;
      },

      edgeReducer: (eid, attrs) => {
        const out  = { ...attrs };

        // ── Filter visibility ──
        const edgeKind = attrs.kind as string;
        if (eFilterRef.current[edgeKind] === false) {
          out.hidden = true;
          return out;
        }

        const isV  = vModeRef.current;
        const blast= blastRef.current;
        const sel  = selRef.current;
        const query= queryRef.current;
        const g    = graphRef.current;
        if (!g) return out;
        const [src, tgt] = g.extremities(eid);

        if (!showTestsRef.current && (g.getNodeAttribute(src, 'isTestFixture') || g.getNodeAttribute(tgt, 'isTestFixture'))) {
          out.hidden = true;
          return out;
        }

        if (isV && blast.size > 0) {
          const sIn = blast.has(src) || src === sel;
          const tIn = blast.has(tgt) || tgt === sel;
          if (sIn && tIn) return { ...out, color: '#F59E0B', size: Math.max(2, (attrs.size as number) * 3), zIndex: 3 };
          return { ...out, hidden: true };
        }

        if (sel) {
          if (src === sel || tgt === sel) {
            return { ...out, color: brighten(attrs.color as string, 1.5), size: Math.max(2, (attrs.size as number) * 3), zIndex: 2 };
          }
          return { ...out, color: attenuate(attrs.color as string, 0.08), size: 0.2, zIndex: 0 };
        }

        // ── AI Query highlighting ──
        if (query.size > 0 && !isV) {
          if (query.has(src) && query.has(tgt)) {
            return { ...out, color: '#FFFFFF44', size: (attrs.size as number) * 2, zIndex: 2 };
          }
          return { ...out, color: '#06060a', size: 0.1, zIndex: 0 };
        }

        return out;
      },

      defaultDrawNodeHover: (ctx, d) => {
        const label = d.label as string | undefined;
        if (!label) return;
        ctx.font = '600 11px "Courier New", monospace';
        const tw = ctx.measureText(label).width;
        const ns = (d.size as number) || 6;
        const px = 8, py = 4;
        const w  = tw + px * 2;
        const h  = 11 + py * 2;
        const cx = d.x as number;
        const cy = (d.y as number) - ns - 12;

        ctx.fillStyle = '#0d1117';
        ctx.beginPath();
        ctx.roundRect(cx - w / 2, cy - h / 2, w, h, 3);
        ctx.fill();

        ctx.strokeStyle = (d.color as string) || '#FF2D55';
        ctx.lineWidth   = 1.5;
        ctx.stroke();

        ctx.fillStyle    = '#e4e4ed';
        ctx.textAlign    = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, cx, cy);

        ctx.beginPath();
        ctx.arc(d.x as number, d.y as number, ns + 5, 0, Math.PI * 2);
        ctx.strokeStyle = (d.color as string) || '#FF2D55';
        ctx.lineWidth   = 1.5;
        ctx.globalAlpha = 0.35;
        ctx.stroke();
        ctx.globalAlpha = 1;
      },
    });

    sigmaRef.current = sigma;
    setTimeout(() => sigma.refresh(), 100);

    sigma.on('clickNode',  ({ node }) => {
      if (!interactiveRef.current) return;
      const attrs = graph.getNodeAttributes(node);
      console.log('Clicked node:', attrs.label ?? node);
      if (typeof node === 'string' && node.startsWith('mod:')) {
        setLodPath(node.slice(4));
        return;
      }
      clickRef.current(node);
      if (fileViewModeRef.current) {
        fileViewRef.current(node);
      }
    });
    sigma.on('clickStage', ()         => {
      if (!interactiveRef.current) return;
      clickRef.current('');
    });
    sigma.on('enterNode',  ()         => {
      container.style.cursor = interactiveRef.current ? 'pointer' : 'default';
    });
    sigma.on('leaveNode',  ()         => { container.style.cursor = 'default'; });

    const duration = N > 10000 ? 12000 : N > 5000 ? 10000 : N > 2000 ? 14000 : N > 500 ? 10000 : 7000;
    remainingDurationRef.current = duration;
    layoutElapsedRef.current = 0;

    const overridesFor = (count: number) => ({
      gravity:                        count < 500 ? 0.8 : count < 2000 ? 0.5 : count < 10000 ? 0.3 : 0.15,
      scalingRatio:                   count < 500 ? 15  : count < 2000 ? 30  : count < 10000 ? 60  : 100,
      slowDown:                       count < 500 ? 1   : count < 2000 ? 2   : count < 10000 ? 3   : 5,
      barnesHutOptimize:              count > 200,
      barnesHutTheta:                 count > 2000 ? 0.8 : 0.6,
      strongGravityMode:              false,
      outboundAttractionDistribution: true,
      linLogMode:                     false,
      adjustSizes:                    true,
      edgeWeightInfluence:            1,
    });

    // Layout runs on a subgraph: tests and fixtures are excluded while hidden.
    const launchLayout = (includeTests: boolean, startNow: boolean) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (convergenceTimerRef.current) {
        clearInterval(convergenceTimerRef.current);
        convergenceTimerRef.current = null;
      }
      layoutRef.current?.kill();
      layoutRef.current = null;
      layoutGraphRef.current = null;

      const layoutGraph = buildSubgraph(
        graph,
        (id) => includeTests || !graph.getNodeAttribute(id, 'isTestFixture'),
      );
      if (layoutGraph.order === 0) return;

      const settings = { ...forceAtlas2.inferSettings(layoutGraph), ...overridesFor(layoutGraph.order) };
      const layout = new FA2Layout(layoutGraph, { settings });
      let lastWorkerRefresh = 0;
      (layout as unknown as { worker: Worker }).worker.addEventListener('message', () => {
        copyPositions(layoutGraph, graph);
        const now = performance.now();
        if (now - lastWorkerRefresh > 120) {
          sigma.refresh();
          lastWorkerRefresh = now;
        }
      });
      layoutRef.current = layout;
      layoutGraphRef.current = layoutGraph;
      lastSampleRef.current = null;
      sampleNodeIdsRef.current = null;
      samplePositionsRef.current = null;
      sampleHasPrevRef.current = false;
      lowSamplesRef.current = 0;

      restartLayoutRef.current = (nextIncludeTests: boolean) => {
        if (!layoutRef.current) return;
        const wasRunning = layoutStartedAtRef.current !== null;
        if (wasRunning && layoutStartedAtRef.current !== null) {
          layoutElapsedRef.current += Date.now() - layoutStartedAtRef.current;
          layoutStartedAtRef.current = null;
        }
        remainingDurationRef.current = Math.max(0, duration - layoutElapsedRef.current);
        launchLayout(nextIncludeTests, wasRunning);
        if (!wasRunning) setComputing(false);
      };

      if (!startNow) return;
      layout.start();
      layoutStartedAtRef.current = Date.now();
      startConvergenceSampling();
      setComputing(true);
      setLayoutPaused(false);
      timerRef.current = setTimeout(() => {
        finalizeLayout();
      }, Math.max(remainingDurationRef.current, 0));
    };

    launchLayout(showTestsRef.current, true);
  }

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', background: '#06060a', overflow: 'hidden' }}>
      <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 0, backgroundImage: 'linear-gradient(rgba(0,217,255,0.02) 1px, transparent 1px), linear-gradient(90deg, rgba(0,217,255,0.02) 1px, transparent 1px)', backgroundSize: '48px 48px' }} />
      <div ref={containerRef} style={{ width: '100%', height: '100%', position: 'relative', zIndex: 1 }} />
      {testNodeCount > 0 && (
        <button
          type="button"
          onClick={handleToggleTests}
          aria-pressed={showTests}
          title={showTests ? 'Hide tests and fixtures' : 'Show tests and fixtures'}
          style={{
            position: 'absolute', top: 12, left: 12, zIndex: 10,
            background: showTests ? 'rgba(0,217,255,0.12)' : 'rgba(13,17,23,0.82)',
            border: '1px solid rgba(0,217,255,0.28)',
            color: showTests ? '#00D9FF' : 'rgba(228,228,237,0.65)',
            borderRadius: 4, padding: '5px 10px', cursor: 'pointer',
            fontSize: 10, fontFamily: '"Courier New", monospace', letterSpacing: 0.5,
          }}
        >
          {showTests ? 'HIDE' : 'SHOW'} TESTS &amp; FIXTURES ({testNodeCount})
        </button>
      )}
      {data.nodes.length > LARGE_GRAPH_THRESHOLD && (
        <div style={{ position: 'absolute', top: 12, right: 14, zIndex: 12, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', background: 'rgba(13,17,23,0.82)', border: '1px solid rgba(0,217,255,0.28)', borderRadius: 4, padding: '4px 8px' }}>
            <span style={{ color: 'rgba(228,228,237,0.65)', fontSize: 9, fontFamily: 'monospace' }}>NODE CAP</span>
            <input type="range" min={5000} max={50000} step={1000} value={lodBudget} onChange={(e) => setLodBudget(Number(e.target.value))} style={{ width: 90 }} />
            <span style={{ color: '#00D9FF', fontSize: 9, fontFamily: 'monospace' }}>{lodBudget}</span>
          </div>
          {lodPath && (
            <button type="button" onClick={() => setLodPath(null)} style={{ background: 'rgba(13,17,23,0.82)', border: '1px solid rgba(0,217,255,0.28)', color: '#00D9FF', borderRadius: 4, padding: '4px 8px', fontSize: 10, fontFamily: 'monospace', cursor: 'pointer' }}>
              BACK (module view)
            </button>
          )}
          {!lodShowAll ? (
            <button type="button" onClick={() => setLodWarning(true)} style={{ background: 'rgba(13,17,23,0.82)', border: '1px solid rgba(0,217,255,0.28)', color: '#00D9FF', borderRadius: 4, padding: '4px 8px', fontSize: 10, fontFamily: 'monospace', cursor: 'pointer' }}>
              SHOW ALL NODES
            </button>
          ) : (
            <button type="button" onClick={() => setLodShowAll(false)} style={{ background: 'rgba(13,17,23,0.82)', border: '1px solid rgba(0,217,255,0.28)', color: '#00D9FF', borderRadius: 4, padding: '4px 8px', fontSize: 10, fontFamily: 'monospace', cursor: 'pointer' }}>
              MODULE VIEW
            </button>
          )}
          {lodPath && (
            <div style={{ color: 'rgba(228,228,237,0.5)', fontSize: 9, fontFamily: 'monospace', maxWidth: 220, textAlign: 'right' }}>
              {lodPath}
            </div>
          )}
        </div>
      )}
      {lodWarning && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#0d1117', border: '1px solid rgba(255,159,10,0.45)', borderRadius: 8, padding: 20, maxWidth: 360, color: '#e4e4ed', fontFamily: 'monospace', fontSize: 12 }}>
            <div style={{ marginBottom: 10, color: '#FF9F0A', fontWeight: 700 }}>WARNING</div>
            <div style={{ marginBottom: 16 }}>Rendering all {data.nodes.length} nodes may freeze the browser. Continue?</div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setLodWarning(false)} style={{ background: 'transparent', border: '1px solid rgba(228,228,237,0.3)', color: '#e4e4ed', borderRadius: 4, padding: '4px 10px', cursor: 'pointer', fontFamily: 'monospace', fontSize: 11 }}>Cancel</button>
              <button type="button" onClick={() => { setLodShowAll(true); setLodWarning(false); }} style={{ background: 'rgba(255,159,10,0.2)', border: '1px solid #FF9F0A', color: '#FF9F0A', borderRadius: 4, padding: '4px 10px', cursor: 'pointer', fontFamily: 'monospace', fontSize: 11 }}>Show all</button>
            </div>
          </div>
        </div>
      )}
      {vectronMode && <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2, background: 'repeating-linear-gradient(0deg, transparent, transparent 3px, rgba(0,255,148,0.01) 3px, rgba(0,255,148,0.01) 4px)' }} />}
      {vectronMode && blastIds.size > 0 && (
        <div style={{ position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', background: 'rgba(255,59,48,0.1)', border: '1px solid rgba(255,59,48,0.45)', color: '#FF3B30', padding: '5px 18px', borderRadius: 20, fontSize: 12, fontFamily: '"Courier New", monospace', fontWeight: 700, letterSpacing: 1, zIndex: 10 }}>◈ {blastIds.size} NODES AFFECTED</div>
      )}
      {computing && (
        <div style={{ position: 'absolute', bottom: 42, left: '50%', transform: 'translateX(-50%)', color: 'rgba(0,217,255,0.35)', fontSize: 10, fontFamily: '"Courier New", monospace', pointerEvents: 'none', zIndex: 10, letterSpacing: 2 }}>COMPUTING LAYOUT...</div>
      )}
      {layoutPaused && (
        <div style={{ position: 'absolute', bottom: 42, left: '50%', transform: 'translateX(-50%)', color: 'rgba(255,204,0,0.55)', fontSize: 10, fontFamily: '"Courier New", monospace', pointerEvents: 'none', zIndex: 10, letterSpacing: 2 }}>LAYOUT PAUSED</div>
      )}
      <div style={{ position: 'absolute', right: 14, top: '50%', transform: 'translateY(-50%)', display: 'flex', flexDirection: 'column', gap: 4, zIndex: 10 }}>
        {([
          { ch: '+', fn: zoomIn, title: 'Zoom In', disabled: false },
          { ch: '−', fn: zoomOut, title: 'Zoom Out', disabled: false },
          { ch: layoutPaused ? '>' : '||', fn: toggleLayoutPause, title: layoutPaused ? 'Resume Layout' : 'Pause Layout', disabled: !computing && !layoutPaused },
        ] as const).map(b => (
          <button
            key={b.title}
            onClick={b.fn}
            title={b.title}
            disabled={b.disabled}
            style={{
              width: 30,
              height: 30,
              background: 'transparent',
              border: '1px solid rgba(0,217,255,0.22)',
              color: b.disabled ? 'rgba(0,217,255,0.35)' : '#00D9FF',
              borderRadius: 2,
              cursor: b.disabled ? 'not-allowed' : 'pointer',
              fontSize: 15,
              fontFamily: 'monospace',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              opacity: b.disabled ? 0.6 : 1,
            }}
          >
            {b.ch}
          </button>
        ))}
      </div>
      <div style={{ position: 'absolute', bottom: 38, left: 12, display: 'flex', flexDirection: 'column', gap: 3, zIndex: 10, pointerEvents: 'none' }}>
        {NODE_LEGEND.map(({ hue, tag }) => (
          <div key={tag} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ width: 7, height: 7, borderRadius: '50%', background: hue, boxShadow: `0 0 4px ${hue}88`, flexShrink: 0 }} />
            <span style={{ color: 'rgba(228,228,237,0.35)', fontSize: 9, fontFamily: 'monospace' }}>{tag}</span>
          </div>
        ))}
        <div style={{ height: 3 }} />
        {EDGE_LEGEND.map(({ hue, tag }) => (
          <div key={tag} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ width: 14, height: 2, background: hue, opacity: 0.75, flexShrink: 0 }} />
            <span style={{ color: 'rgba(228,228,237,0.35)', fontSize: 9, fontFamily: 'monospace' }}>{tag}</span>
          </div>
        ))}
      </div>
      <div style={{ position: 'absolute', bottom: 14, left: 12, color: 'rgba(228,228,237,0.18)', fontSize: 10, fontFamily: '"Courier New", monospace', pointerEvents: 'none', zIndex: 10, letterSpacing: 1 }}>{data.nodes.length} nodes · {data.edges.length} edges</div>
    </div>
  );
}
