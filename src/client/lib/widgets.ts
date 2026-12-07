import type {
  CfgEdgePort,
  CfgEdgeTone,
  CfgNodeShape,
  CfgWidgetEdge,
  CfgWidgetMetric,
  CfgWidgetNode,
  CfgWidgetPath,
  CfgWidgetSpec,
  EhWidgetSpec,
} from '../../shared/types';

export const WIDGET_FENCE_LANG = 'eh-widget';
const WIDGET_BLOCK_RE = /```eh-widget[ \t]*\r?\n?([\s\S]*?)```/gi;
const MAX_NODES = 64;
const MAX_EDGES = 160;
const MAX_PATHS = 24;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asPointPair(v: unknown): [number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const x = asFiniteNumber(v[0]);
  const y = asFiniteNumber(v[1]);
  if (x === undefined || y === undefined) return undefined;
  return [x, y];
}

function normalizeShape(raw: unknown): CfgNodeShape {
  return raw === 'diamond' ? 'diamond' : 'rect';
}

function normalizePort(raw: unknown): CfgEdgePort | undefined {
  if (raw === 'top' || raw === 'bottom' || raw === 'left' || raw === 'right' || raw === 'auto') {
    return raw;
  }
  return undefined;
}

function normalizeTone(raw: unknown): CfgEdgeTone | undefined {
  if (raw === 'true' || raw === 'false' || raw === 'default') return raw;
  return undefined;
}

/**
 * Parses and validates a declarative `eh-widget` JSON specification.
 * Never executes arbitrary JS/HTML; invalid schemas return a friendly diagnostic message
 * so Admin Live Preview catches mistakes immediately before saving.
 */
export function parseWidgetSpec(
  rawJson: string
): { ok: true; spec: EhWidgetSpec } | { ok: false; error: string } {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, error: 'eh-widget 代码块内容为空' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'JSON 语法错误';
    return { ok: false, error: `eh-widget JSON 解析失败：${detail}` };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'eh-widget 根节点必须是 JSON 对象' };
  }

  const kind = typeof parsed.kind === 'string' ? parsed.kind.trim().toLowerCase() : '';
  if (kind !== 'cfg') {
    return {
      ok: false,
      error: `暂不支持的组件类型 "${kind || '(未填写)'}"，当前支持：cfg（控制流图）`,
    };
  }

  if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    return { ok: false, error: 'cfg 组件缺少非空的 nodes 数组' };
  }
  if (parsed.nodes.length > MAX_NODES) {
    return { ok: false, error: `nodes 数量超过上限（最多 ${MAX_NODES} 个节点）` };
  }

  const seenNodeIds = new Set<string>();
  const nodes: CfgWidgetNode[] = [];
  for (let i = 0; i < parsed.nodes.length; i++) {
    const item = parsed.nodes[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `第 ${i + 1} 个节点必须是对象` };
    }
    const id =
      typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id).trim() : '';
    if (!id) {
      return { ok: false, error: `第 ${i + 1} 个节点缺少 id` };
    }
    if (seenNodeIds.has(id)) {
      return { ok: false, error: `节点 id "${id}" 重复` };
    }
    seenNodeIds.add(id);

    const label = typeof item.label === 'string' ? item.label.trim() : id;
    const code = typeof item.code === 'string' && item.code.trim() ? item.code.trim() : undefined;
    const width = asFiniteNumber(item.width);
    const height = asFiniteNumber(item.height);
    const x = asFiniteNumber(item.x);
    const y = asFiniteNumber(item.y);
    const row = asFiniteNumber(item.row);
    const col = asFiniteNumber(item.col);

    nodes.push({
      id,
      label,
      shape: normalizeShape(item.shape),
      ...(code ? { code } : {}),
      ...(width !== undefined && width > 20 ? { width } : {}),
      ...(height !== undefined && height > 16 ? { height } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(row !== undefined ? { row } : {}),
      ...(col !== undefined ? { col } : {}),
    });
  }

  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  if (rawEdges.length > MAX_EDGES) {
    return { ok: false, error: `edges 数量超过上限（最多 ${MAX_EDGES} 条边）` };
  }

  const edges: CfgWidgetEdge[] = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `第 ${i + 1} 条边必须是对象` };
    }
    const from =
      typeof item.from === 'string' || typeof item.from === 'number'
        ? String(item.from).trim()
        : '';
    const to =
      typeof item.to === 'string' || typeof item.to === 'number' ? String(item.to).trim() : '';
    if (!seenNodeIds.has(from) || !seenNodeIds.has(to)) {
      return {
        ok: false,
        error: `第 ${i + 1} 条边 (${from} → ${to}) 引用了不存在的节点 id`,
      };
    }

    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined;
    const tone = normalizeTone(item.tone);
    const fromPort = normalizePort(item.fromPort);
    const toPort = normalizePort(item.toPort);
    const labelPos = asPointPair(item.labelPos);
    const via = Array.isArray(item.via)
      ? item.via.map(asPointPair).filter((pt): pt is [number, number] => pt !== undefined)
      : undefined;

    edges.push({
      from,
      to,
      ...(label ? { label } : {}),
      ...(tone ? { tone } : {}),
      ...(fromPort ? { fromPort } : {}),
      ...(toPort ? { toPort } : {}),
      ...(via && via.length > 0 ? { via } : {}),
      ...(labelPos ? { labelPos } : {}),
    });
  }

  const metrics: CfgWidgetMetric[] = [];
  if (Array.isArray(parsed.metrics)) {
    for (const m of parsed.metrics) {
      if (!isPlainObject(m)) continue;
      const label = typeof m.label === 'string' ? m.label.trim() : '';
      const value =
        typeof m.value === 'string' || typeof m.value === 'number' ? String(m.value).trim() : '';
      if (!label && !value) continue;
      metrics.push({ label, value, ...(m.accent ? { accent: true } : {}) });
    }
  }

  const paths: CfgWidgetPath[] = [];
  if (Array.isArray(parsed.paths)) {
    for (let i = 0; i < Math.min(parsed.paths.length, MAX_PATHS); i++) {
      const p = parsed.paths[i];
      if (!isPlainObject(p)) continue;
      const pNodes = Array.isArray(p.nodes)
        ? p.nodes
            .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : ''))
            .filter((id) => seenNodeIds.has(id))
        : [];
      if (pNodes.length === 0) continue;
      const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `p${i + 1}`;
      const label =
        typeof p.label === 'string' && p.label.trim() ? p.label.trim() : `路径 ${i + 1}`;
      const subtitle =
        typeof p.subtitle === 'string' && p.subtitle.trim() ? p.subtitle.trim() : undefined;
      const condition =
        typeof p.condition === 'string' && p.condition.trim() ? p.condition.trim() : undefined;
      const sequence =
        typeof p.sequence === 'string' && p.sequence.trim() ? p.sequence.trim() : undefined;
      paths.push({
        id,
        label,
        ...(subtitle ? { subtitle } : {}),
        ...(condition ? { condition } : {}),
        nodes: pNodes,
        ...(sequence ? { sequence } : {}),
      });
    }
  }

  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined;
  const codeLang =
    typeof parsed.codeLang === 'string' && parsed.codeLang.trim()
      ? parsed.codeLang.trim()
      : 'Java';
  const viewBox = asPointPair(parsed.viewBox);
  const defaultPath =
    typeof parsed.defaultPath === 'string' && parsed.defaultPath.trim()
      ? parsed.defaultPath.trim()
      : undefined;

  const spec: CfgWidgetSpec = {
    kind: 'cfg',
    ...(title ? { title } : {}),
    ...(metrics.length > 0 ? { metrics } : {}),
    ...(viewBox && viewBox[0] >= 120 && viewBox[1] >= 120 ? { viewBox } : {}),
    codeLang,
    nodes,
    edges,
    ...(paths.length > 0 ? { paths } : {}),
    ...(defaultPath ? { defaultPath } : {}),
  };

  return { ok: true, spec };
}

/**
 * Removes `eh-widget` blocks before running plain-text deduplication heuristics in AnswerBox.
 */
export function stripWidgetBlocks(text: string): string {
  if (!text || !text.includes('```')) return text;
  WIDGET_BLOCK_RE.lastIndex = 0;
  return text.replace(WIDGET_BLOCK_RE, '').trim();
}

/**
 * Extracts validated `eh-widget` specs embedded in a text string (used so AnswerBox can display
 * interactive diagrams from `detail` inside the default `points` view without duplicating prose).
 */
export function extractWidgetSpecs(text: string): EhWidgetSpec[] {
  if (!text || !text.includes('eh-widget')) return [];
  const specs: EhWidgetSpec[] = [];
  WIDGET_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIDGET_BLOCK_RE.exec(text)) !== null) {
    const res = parseWidgetSpec(match[1] ?? '');
    if (res.ok) specs.push(res.spec);
  }
  return specs;
}

// ---------------------------------------------------------------------------
// Generic CFG Geometry & Auto-Layout Solver
// ---------------------------------------------------------------------------

export interface LaidOutCfgNode {
  raw: CfgWidgetNode;
  id: string;
  label: string;
  shape: CfgNodeShape;
  code: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LaidOutCfgEdge {
  raw: CfgWidgetEdge;
  key: string;
  from: string;
  to: string;
  label?: string;
  tone: CfgEdgeTone;
  pathD: string;
  labelX: number;
  labelY: number;
}

export interface LaidOutCfgGraph {
  width: number;
  height: number;
  nodes: LaidOutCfgNode[];
  edges: LaidOutCfgEdge[];
}

/**
 * Estimates visual text width in SVG px so boxes/diamonds fit both ASCII code and CJK labels.
 */
function estimateTextWidth(text: string): number {
  let px = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 32;
    if (cp > 0x2e80) px += 12.2;
    else if (ch >= 'A' && ch <= 'Z') px += 7.8;
    else if (ch === ' ' || ch === 'i' || ch === 'l' || ch === '1' || ch === '.' || ch === ';') px += 4.6;
    else px += 6.9;
  }
  return px;
}

function computeNodeSize(node: CfgWidgetNode): { w: number; h: number } {
  const labelW = estimateTextWidth(node.label);
  const badgeW = Math.max(20, node.id.length * 7.5 + 10);
  if (node.shape === 'diamond') {
    // Diamond horizontal interior shrinks at vertical offset, so add extra width margin.
    const w = node.width ?? Math.min(208, Math.max(132, Math.ceil(labelW + 58)));
    const h = node.height ?? 54;
    return { w, h };
  }
  const w = node.width ?? Math.min(224, Math.max(82, Math.ceil(labelW + badgeW + 26)));
  const h = node.height ?? 34;
  return { w, h };
}

function computeAutoPositions(
  nodes: CfgWidgetNode[],
  edges: CfgWidgetEdge[]
): Map<string, { x: number; y: number }> {
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of edges) {
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    outgoing.get(e.from)?.push(e.to);
  }

  // Assign topological rows via longest-path BFS (breaking cycles safely via visit count).
  const rowOf = new Map<string, number>();
  const roots = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0);
  const startNodes = roots.length > 0 ? roots : [nodes[0]];
  const queue: string[] = [];
  for (const r of startNodes) {
    rowOf.set(r.id, r.row ?? 0);
    queue.push(r.id);
  }

  const maxDepth = nodes.length + 2;
  let guard = 0;
  while (queue.length > 0 && guard < nodes.length * nodes.length + 32) {
    guard += 1;
    const cur = queue.shift()!;
    const curRow = rowOf.get(cur) ?? 0;
    for (const nxt of outgoing.get(cur) ?? []) {
      const targetNode = nodes.find((n) => n.id === nxt);
      const proposed = targetNode?.row !== undefined ? targetNode.row : Math.min(maxDepth, curRow + 1);
      if ((rowOf.get(nxt) ?? -1) < proposed) {
        rowOf.set(nxt, proposed);
        queue.push(nxt);
      }
    }
  }

  // Place any unreachable nodes cleanly on rows after the rest.
  let fallbackRow = Math.max(0, ...Array.from(rowOf.values()));
  for (const n of nodes) {
    if (n.row !== undefined) {
      rowOf.set(n.id, n.row);
    } else if (!rowOf.has(n.id)) {
      fallbackRow += 1;
      rowOf.set(n.id, fallbackRow);
    }
  }

  // Group by row and order columns symmetrically.
  const rows = new Map<number, CfgWidgetNode[]>();
  for (const n of nodes) {
    const r = rowOf.get(n.id) ?? 0;
    const arr = rows.get(r) ?? [];
    arr.push(n);
    rows.set(r, arr);
  }

  const sortedRowKeys = Array.from(rows.keys()).sort((a, b) => a - b);
  const pos = new Map<string, { x: number; y: number }>();
  const rowSpacing = 82;
  const colSpacing = 186;
  const topPad = 42;

  // Determine global column bounds so explicit `col` aligns strictly across rows.
  const allExplicitCols = nodes.map((n) => n.col).filter((c): c is number => c !== undefined);
  const globalMinCol = allExplicitCols.length > 0 ? Math.min(...allExplicitCols) : 0;
  const globalMaxCol = allExplicitCols.length > 0 ? Math.max(...allExplicitCols) : 0;
  const globalMidCol = (globalMinCol + globalMaxCol) / 2;

  let maxCols = 1;
  for (const r of sortedRowKeys) {
    const rowNodes = rows.get(r)!;
    maxCols = Math.max(maxCols, rowNodes.length);
  }
  if (allExplicitCols.length > 0) {
    maxCols = Math.max(maxCols, Math.ceil(globalMaxCol - globalMinCol) + 1);
  }
  const centerX = Math.max(280, (maxCols * colSpacing) / 2 + 24);

  sortedRowKeys.forEach((rowKey, rowIdx) => {
    const rowNodes = rows.get(rowKey)!;
    const y = topPad + rowIdx * rowSpacing;
    const hasExplicitCols = rowNodes.every((n) => n.col !== undefined);

    if (hasExplicitCols) {
      for (const n of rowNodes) {
        const x = centerX + (n.col! - globalMidCol) * colSpacing;
        pos.set(n.id, { x: Math.round(x), y });
      }
    } else {
      const count = rowNodes.length;
      rowNodes.forEach((n, idx) => {
        const offset = (idx - (count - 1) / 2) * colSpacing;
        pos.set(n.id, { x: Math.round(centerX + offset), y });
      });
    }
  });

  return pos;
}

function getPortPoint(node: LaidOutCfgNode, port: Exclude<CfgEdgePort, 'auto'>): [number, number] {
  const hw = node.w / 2;
  const hh = node.h / 2;
  switch (port) {
    case 'top':
      return [node.x, node.y - hh];
    case 'bottom':
      return [node.x, node.y + hh];
    case 'left':
      return [node.x - hw, node.y];
    case 'right':
      return [node.x + hw, node.y];
  }
}

function choosePorts(
  from: LaidOutCfgNode,
  to: LaidOutCfgNode,
  edge: CfgWidgetEdge
): { fromPort: Exclude<CfgEdgePort, 'auto'>; toPort: Exclude<CfgEdgePort, 'auto'> } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;

  let fromPort: Exclude<CfgEdgePort, 'auto'>;
  if (edge.fromPort && edge.fromPort !== 'auto') {
    fromPort = edge.fromPort;
  } else if (from.shape === 'diamond' && Math.abs(dx) >= 36) {
    fromPort = dx < 0 ? 'left' : 'right';
  } else if (dy < -16) {
    fromPort = dx < 0 ? 'left' : 'right';
  } else {
    fromPort = 'bottom';
  }

  let toPort: Exclude<CfgEdgePort, 'auto'>;
  if (edge.toPort && edge.toPort !== 'auto') {
    toPort = edge.toPort;
  } else if (Math.abs(dy) < 28 && Math.abs(dx) > 40) {
    toPort = dx > 0 ? 'left' : 'right';
  } else if (dy < -16) {
    toPort = dx < 0 ? 'right' : 'left';
  } else {
    toPort = 'top';
  }

  return { fromPort, toPort };
}

function buildRoundedPolyline(points: [number, number][], radius = 14): string {
  if (points.length < 2) return '';
  if (points.length === 2) {
    return `M ${points[0][0]} ${points[0][1]} L ${points[1][0]} ${points[1][1]}`;
  }
  const cmds: string[] = [`M ${points[0][0]} ${points[0][1]}`];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const d1 = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
    const d2 = Math.hypot(next[0] - curr[0], next[1] - curr[1]);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) {
      cmds.push(`L ${curr[0]} ${curr[1]}`);
      continue;
    }
    const p1x = curr[0] - ((curr[0] - prev[0]) / d1) * r;
    const p1y = curr[1] - ((curr[1] - prev[1]) / d1) * r;
    const p2x = curr[0] + ((next[0] - curr[0]) / d2) * r;
    const p2y = curr[1] + ((next[1] - curr[1]) / d2) * r;
    cmds.push(`L ${p1x.toFixed(1)} ${p1y.toFixed(1)}`);
    cmds.push(`Q ${curr[0]} ${curr[1]} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`);
  }
  const last = points[points.length - 1];
  cmds.push(`L ${last[0]} ${last[1]}`);
  return cmds.join(' ');
}

function buildEdgePath(
  from: LaidOutCfgNode,
  to: LaidOutCfgNode,
  edge: CfgWidgetEdge
): { pathD: string; labelX: number; labelY: number } {
  const { fromPort, toPort } = choosePorts(from, to, edge);
  const start = getPortPoint(from, fromPort);
  const end = getPortPoint(to, toPort);

  // Pull end slightly short of border so the crisp arrow tip touches cleanly without overlap.
  const pull = 3;
  const adjustedEnd: [number, number] = [...end];
  if (toPort === 'top') adjustedEnd[1] -= pull;
  else if (toPort === 'bottom') adjustedEnd[1] += pull;
  else if (toPort === 'left') adjustedEnd[0] -= pull;
  else if (toPort === 'right') adjustedEnd[0] += pull;

  if (edge.via && edge.via.length > 0) {
    const pts: [number, number][] = [start, ...edge.via, adjustedEnd];
    const pathD = buildRoundedPolyline(pts, 16);
    const midIdx = Math.floor(pts.length / 2);
    const a = pts[Math.max(0, midIdx - 1)];
    const b = pts[midIdx];
    const labelX = edge.labelPos ? edge.labelPos[0] : (a[0] + b[0]) / 2;
    const labelY = edge.labelPos ? edge.labelPos[1] : (a[1] + b[1]) / 2;
    return { pathD, labelX, labelY };
  }

  const [sx, sy] = start;
  const [ex, ey] = adjustedEnd;
  const dx = ex - sx;
  const dy = ey - sy;

  // Straight vertical or horizontal segment when nearly aligned.
  if (Math.abs(dx) < 2 && fromPort === 'bottom' && toPort === 'top') {
    const pathD = `M ${sx} ${sy} L ${ex} ${ey}`;
    return {
      pathD,
      labelX: edge.labelPos ? edge.labelPos[0] : sx + 16,
      labelY: edge.labelPos ? edge.labelPos[1] : (sy + ey) / 2,
    };
  }

  // Side exit from diamond/rect going downward into target top: smooth orthogonal-feeling cubic curve.
  if ((fromPort === 'left' || fromPort === 'right') && toPort === 'top') {
    const c1x = sx + (fromPort === 'left' ? -Math.min(34, Math.abs(dx) * 0.45 + 16) : Math.min(34, Math.abs(dx) * 0.45 + 16));
    const c1y = sy;
    const c2x = ex;
    const c2y = sy + Math.max(18, dy * 0.35);
    const pathD = `M ${sx} ${sy} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex} ${ey}`;
    // Evaluate cubic at t = 0.42 for a natural branch label placement near the shoulder.
    const t = 0.42;
    const mt = 1 - t;
    const bx = mt ** 3 * sx + 3 * mt ** 2 * t * c1x + 3 * mt * t ** 2 * c2x + t ** 3 * ex;
    const by = mt ** 3 * sy + 3 * mt ** 2 * t * c1y + 3 * mt * t ** 2 * c2y + t ** 3 * ey;
    return {
      pathD,
      labelX: edge.labelPos ? edge.labelPos[0] : bx + (fromPort === 'left' ? -14 : 14),
      labelY: edge.labelPos ? edge.labelPos[1] : by - 6,
    };
  }

  // Bottom exit into left/right side of a converging node (e.g. 10 -> 15 or 13 -> 15).
  if (fromPort === 'bottom' && (toPort === 'left' || toPort === 'right')) {
    const elbow: [number, number] = [sx, ey];
    const pathD = buildRoundedPolyline([start, elbow, adjustedEnd], 16);
    return {
      pathD,
      labelX: edge.labelPos ? edge.labelPos[0] : (sx + ex) / 2,
      labelY: edge.labelPos ? edge.labelPos[1] : ey - 12,
    };
  }

  // Default gentle vertical S-curve.
  const midY = (sy + ey) / 2;
  const pathD = `M ${sx} ${sy} C ${sx} ${midY.toFixed(1)}, ${ex} ${midY.toFixed(1)}, ${ex} ${ey}`;
  return {
    pathD,
    labelX: edge.labelPos ? edge.labelPos[0] : (sx + ex) / 2 + (dx >= 0 ? 14 : -14),
    labelY: edge.labelPos ? edge.labelPos[1] : midY,
  };
}

export function layoutCfgSpec(spec: CfgWidgetSpec): LaidOutCfgGraph {
  const needsAuto = spec.nodes.some((n) => n.x === undefined || n.y === undefined);
  const autoPos = needsAuto ? computeAutoPositions(spec.nodes, spec.edges) : new Map();

  const laidNodes: LaidOutCfgNode[] = spec.nodes.map((n) => {
    const { w, h } = computeNodeSize(n);
    const fallback = autoPos.get(n.id) ?? { x: 240, y: 60 };
    return {
      raw: n,
      id: n.id,
      label: n.label,
      shape: n.shape ?? 'rect',
      code: n.code ?? `${n.id}  ${n.label}`,
      x: n.x ?? fallback.x,
      y: n.y ?? fallback.y,
      w,
      h,
    };
  });

  // Auto-normalize bounds when viewBox isn't explicitly given so graph is always centered with crisp margin.
  let width: number;
  let height: number;
  if (spec.viewBox) {
    width = spec.viewBox[0];
    height = spec.viewBox[1];
  } else {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of laidNodes) {
      minX = Math.min(minX, n.x - n.w / 2);
      maxX = Math.max(maxX, n.x + n.w / 2);
      minY = Math.min(minY, n.y - n.h / 2);
      maxY = Math.max(maxY, n.y + n.h / 2);
    }
    const padX = 28;
    const padY = 24;
    const shiftX = padX - minX;
    const shiftY = padY - minY;
    for (const n of laidNodes) {
      n.x = Math.round(n.x + shiftX);
      n.y = Math.round(n.y + shiftY);
    }
    width = Math.max(360, Math.ceil(maxX - minX + padX * 2));
    height = Math.max(240, Math.ceil(maxY - minY + padY * 2));
  }

  const nodeMap = new Map(laidNodes.map((n) => [n.id, n]));
  const laidEdges: LaidOutCfgEdge[] = [];
  for (let i = 0; i < spec.edges.length; i++) {
    const e = spec.edges[i];
    const fromNode = nodeMap.get(e.from);
    const toNode = nodeMap.get(e.to);
    if (!fromNode || !toNode) continue;
    const geom = buildEdgePath(fromNode, toNode, e);
    laidEdges.push({
      raw: e,
      key: `${e.from}->${e.to}#${i}`,
      from: e.from,
      to: e.to,
      label: e.label,
      tone: e.tone ?? 'default',
      ...geom,
    });
  }

  return { width, height, nodes: laidNodes, edges: laidEdges };
}

// ---------------------------------------------------------------------------
// Admin Authoring Helpers (Template + AI Generation Spec)
// ---------------------------------------------------------------------------

export const CFG_WIDGET_TEMPLATE = `\`\`\`eh-widget
{
  "kind": "cfg",
  "title": "控制流图与基本路径",
  "codeLang": "Java",
  "metrics": [
    { "label": "N", "value": "5" },
    { "label": "E", "value": "5" },
    { "label": "判定节点", "value": "1" },
    { "label": "V(G)", "value": "5 - 5 + 2 = 2", "accent": true }
  ],
  "nodes": [
    { "id": "1", "label": "int res = 0;", "code": "1  int res = 0;", "row": 0, "col": 1 },
    { "id": "2", "label": "if (x > 0)", "shape": "diamond", "code": "2  if (x > 0) {", "row": 1, "col": 1 },
    { "id": "3", "label": "res = x;", "code": "3      res = x;", "row": 2, "col": 0 },
    { "id": "4", "label": "res = -x;", "code": "4  } else { res = -x; }", "row": 2, "col": 2 },
    { "id": "5", "label": "return res;", "code": "5  return res;", "row": 3, "col": 1 }
  ],
  "edges": [
    { "from": "1", "to": "2" },
    { "from": "2", "to": "3", "label": "真", "tone": "true" },
    { "from": "2", "to": "4", "label": "假", "tone": "false" },
    { "from": "3", "to": "5" },
    { "from": "4", "to": "5" }
  ],
  "paths": [
    {
      "id": "p1",
      "label": "路径 1",
      "subtitle": "x > 0",
      "condition": "x > 0，直接返回正值",
      "nodes": ["1", "2", "3", "5"]
    },
    {
      "id": "p2",
      "label": "路径 2",
      "subtitle": "x ≤ 0",
      "condition": "x <= 0，取反后返回",
      "nodes": ["1", "2", "4", "5"]
    }
  ]
}
\`\`\``;

export const CFG_AI_PROMPT_SPEC = `请按 Exam Hub 的 \`eh-widget\` 规范，为本题生成一个 \`\`\`eh-widget\`\`\` 代码块（纯合法 JSON，不要注释，不要写 HTML/JS/CSS）：

1. 根字段：
   - "kind": "cfg"
   - "title": 图表短标题（可选）
   - "codeLang": 代码语言，默认 "Java"
   - "metrics": 顶部指标数组，元素格式 { "label": "N", "value": "11", "accent": false }（结论项可设 "accent": true）
   - "nodes": 节点数组，每项 { "id": "行号字符串", "label": "简短展示文案", "shape": "rect" | "diamond", "code": "完整源码行", "row": 整数层号, "col": 列号(可小数) }（也可改用显式像素 "x", "y" + 根级 "viewBox": [宽, 高]；省略坐标时系统自动布局）
   - "edges": 有向边数组，每项 { "from": "起点id", "to": "终点id", "label": "真/假(可选)", "tone": "true" | "false" | "default" }（可选 "fromPort"/"toPort": "top"|"bottom"|"left"|"right" 与 "via": [[x,y]] 拐点）
   - "paths": 基本路径数组，每项 { "id": "p1", "label": "路径 1", "subtitle": "场景简述", "condition": "触发条件说明", "nodes": ["2","3",...] }（系统会自动高亮对应节点与连续边）

2. 要求：
   - 所有 edges 与 paths 引用的节点 id 必须存在于 nodes 中；
   - 判定节点设置 "shape": "diamond"，其余默认 "rect"；
   - 节点 label 精简清晰，完整代码放入 "code" 字段用于悬停/点击查看；
   - 直接输出可粘贴到解析（detail）中的 \`\`\`eh-widget ... \`\`\` 代码块。`;
