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
  GridStepperCell,
  GridStepperColumn,
  GridStepperMode,
  GridStepperStep,
  GridStepperWidgetSpec,
} from '../../shared/types';

export const WIDGET_FENCE_LANG = 'eh-widget';
const WIDGET_BLOCK_RE = /```eh-widget[ \t]*\r?\n?([\s\S]*?)```/gi;
const MAX_NODES = 64;
const MAX_EDGES = 160;
const MAX_PATHS = 24;
const MAX_GS_MODES = 12;
const MAX_GS_COLUMNS = 16;
const MAX_GS_CELLS_PER_COL = 32;
const MAX_GS_STEPS = 64;
const MAX_METRICS = 12;
const MAX_VIA_POINTS = 32;
const MAX_PATH_NODES = 128;
// 几何量级上限：eh-widget 可来自 AI 输出，坐标/尺寸只验有限数时
// x=1e9、width=1e9、col=1e9 会把 SVG viewBox 撑到天文数字、图缩成
// 不可见且布局溢出。超限的几何字段直接丢弃，回退自动布局。
const MAX_COORD = 10_000;
const MAX_NODE_SIZE = 2_000;
const MAX_GRID_INDEX = 64;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asBoundedCoord(v: unknown): number | undefined {
  const n = asFiniteNumber(v);
  return n !== undefined && Math.abs(n) <= MAX_COORD ? n : undefined;
}

function asPointPair(v: unknown): [number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const x = asBoundedCoord(v[0]);
  const y = asBoundedCoord(v[1]);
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
 * Supports root-level `bank.widgets` reuse via `{ "use": "<key>", ...overrides }`
 * (shallow merge) while staying 100% backward compatible with inline JSON specs.
 * Never executes arbitrary JS/HTML; invalid schemas return a friendly diagnostic message
 * so Admin Live Preview catches mistakes immediately before saving.
 */
export function parseWidgetSpec(
  rawJson: string,
  bankWidgets?: Record<string, unknown>
): { ok: true; spec: EhWidgetSpec } | { ok: false; error: string } {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, error: 'eh-widget 代码块内容为空' };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'JSON 语法错误';
    return { ok: false, error: `eh-widget JSON 解析失败：${detail}` };
  }

  if (!isPlainObject(parsedRaw)) {
    return { ok: false, error: 'eh-widget 根节点必须是 JSON 对象' };
  }

  let parsed: Record<string, unknown> = parsedRaw;
  if ('use' in parsedRaw) {
    const useKey = typeof parsedRaw.use === 'string' ? parsedRaw.use.trim() : '';
    if (!useKey) {
      return { ok: false, error: 'eh-widget 的 "use" 字段必须是非空字符串' };
    }
    const base =
      bankWidgets && Object.prototype.hasOwnProperty.call(bankWidgets, useKey)
        ? bankWidgets[useKey]
        : undefined;
    if (!isPlainObject(base)) {
      return {
        ok: false,
        error: `eh-widget 引用的模板 "${useKey}" 在当前题库 widgets 中不存在`,
      };
    }
    const { use: _ignoredUse, ...overrides } = parsedRaw;
    parsed = { ...base, ...overrides };
  }

  const kind = typeof parsed.kind === 'string' ? parsed.kind.trim().toLowerCase() : '';
  if (kind === 'cfg') {
    return parseCfgWidgetObject(parsed);
  }
  if (kind === 'grid-stepper') {
    return parseGridStepperWidgetObject(parsed);
  }
  return {
    ok: false,
    error: `暂不支持的组件类型 "${kind || '(未填写)'}"，当前支持：cfg（控制流图）、grid-stepper（分步网格）`,
  };
}

function parseCfgWidgetObject(
  parsed: Record<string, unknown>
): { ok: true; spec: CfgWidgetSpec } | { ok: false; error: string } {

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
    const x = asBoundedCoord(item.x);
    const y = asBoundedCoord(item.y);
    const rowRaw = asFiniteNumber(item.row);
    const colRaw = asFiniteNumber(item.col);
    const row = rowRaw !== undefined && Math.abs(rowRaw) <= MAX_GRID_INDEX ? rowRaw : undefined;
    const col = colRaw !== undefined && Math.abs(colRaw) <= MAX_GRID_INDEX ? colRaw : undefined;

    nodes.push({
      id,
      label,
      shape: normalizeShape(item.shape),
      ...(code ? { code } : {}),
      ...(width !== undefined && width > 20 && width <= MAX_NODE_SIZE ? { width } : {}),
      ...(height !== undefined && height > 16 && height <= MAX_NODE_SIZE ? { height } : {}),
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
      ? item.via.slice(0, MAX_VIA_POINTS).map(asPointPair).filter((pt): pt is [number, number] => pt !== undefined)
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
    for (const m of parsed.metrics.slice(0, MAX_METRICS)) {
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
            .slice(0, MAX_PATH_NODES)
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
  const activePath =
    typeof parsed.activePath === 'string' && parsed.activePath.trim()
      ? parsed.activePath.trim()
      : undefined;
  const defaultPath =
    typeof parsed.defaultPath === 'string' && parsed.defaultPath.trim()
      ? parsed.defaultPath.trim()
      : undefined;

  if (activePath && activePath !== 'all' && !paths.some((p) => p.id === activePath)) {
    return {
      ok: false,
      error: `eh-widget 指定的 activePath "${activePath}" 在对应 paths 中不存在`,
    };
  }

  const spec: CfgWidgetSpec = {
    kind: 'cfg',
    ...(title ? { title } : {}),
    ...(metrics.length > 0 ? { metrics } : {}),
    ...(viewBox && viewBox[0] >= 120 && viewBox[1] >= 120 && viewBox[0] <= MAX_COORD && viewBox[1] <= MAX_COORD ? { viewBox } : {}),
    codeLang,
    nodes,
    edges,
    ...(paths.length > 0 ? { paths } : {}),
    ...(activePath ? { activePath } : {}),
    ...(defaultPath ? { defaultPath } : {}),
  };

  return { ok: true, spec };
}

function parseGridStepperWidgetObject(
  parsed: Record<string, unknown>
): { ok: true; spec: GridStepperWidgetSpec } | { ok: false; error: string } {
  if (!Array.isArray(parsed.modes) || parsed.modes.length === 0) {
    return { ok: false, error: 'grid-stepper 组件缺少非空的 modes 数组' };
  }
  if (parsed.modes.length > MAX_GS_MODES) {
    return { ok: false, error: `modes 数量超过上限（最多 ${MAX_GS_MODES} 个模式）` };
  }

  const seenModeIds = new Set<string>();
  const modes: GridStepperMode[] = [];

  for (let mIdx = 0; mIdx < parsed.modes.length; mIdx++) {
    const rawMode = parsed.modes[mIdx];
    if (!isPlainObject(rawMode)) {
      return { ok: false, error: `第 ${mIdx + 1} 个模式必须是对象` };
    }
    const modeId =
      typeof rawMode.id === 'string' || typeof rawMode.id === 'number'
        ? String(rawMode.id).trim()
        : '';
    if (!modeId) {
      return { ok: false, error: `第 ${mIdx + 1} 个模式缺少 id` };
    }
    if (seenModeIds.has(modeId)) {
      return { ok: false, error: `模式 id "${modeId}" 重复` };
    }
    seenModeIds.add(modeId);

    const modeLabel = typeof rawMode.label === 'string' ? rawMode.label.trim() : '';
    if (!modeLabel) {
      return { ok: false, error: `模式 "${modeId}" 缺少 label` };
    }

    if (!Array.isArray(rawMode.columns) || rawMode.columns.length === 0) {
      return { ok: false, error: `模式 "${modeId}" 缺少非空的 columns 数组` };
    }
    if (rawMode.columns.length > MAX_GS_COLUMNS) {
      return {
        ok: false,
        error: `模式 "${modeId}" 的 columns 数量超过上限（最多 ${MAX_GS_COLUMNS} 列）`,
      };
    }

    const seenColIds = new Set<string>();
    const seenCellIds = new Set<string>();
    const columns: GridStepperColumn[] = [];

    for (let cIdx = 0; cIdx < rawMode.columns.length; cIdx++) {
      const rawCol = rawMode.columns[cIdx];
      if (!isPlainObject(rawCol)) {
        return { ok: false, error: `模式 "${modeId}" 第 ${cIdx + 1} 列必须是对象` };
      }
      const colId =
        typeof rawCol.id === 'string' || typeof rawCol.id === 'number'
          ? String(rawCol.id).trim()
          : '';
      if (!colId) {
        return { ok: false, error: `模式 "${modeId}" 第 ${cIdx + 1} 列缺少 id` };
      }
      if (seenColIds.has(colId)) {
        return { ok: false, error: `模式 "${modeId}" 列 id "${colId}" 重复` };
      }
      seenColIds.add(colId);

      const colTitle = typeof rawCol.title === 'string' ? rawCol.title.trim() : '';
      if (!colTitle) {
        return { ok: false, error: `模式 "${modeId}" 列 "${colId}" 缺少 title` };
      }

      if (!Array.isArray(rawCol.cells) || rawCol.cells.length === 0) {
        return { ok: false, error: `模式 "${modeId}" 列 "${colId}" 缺少非空的 cells 数组` };
      }
      if (rawCol.cells.length > MAX_GS_CELLS_PER_COL) {
        return {
          ok: false,
          error: `模式 "${modeId}" 列 "${colId}" 格子数超过上限（最多 ${MAX_GS_CELLS_PER_COL} 个）`,
        };
      }

      const cells: GridStepperCell[] = [];
      for (let cellIdx = 0; cellIdx < rawCol.cells.length; cellIdx++) {
        const rawCell = rawCol.cells[cellIdx];
        if (!isPlainObject(rawCell)) {
          return {
            ok: false,
            error: `模式 "${modeId}" 列 "${colId}" 第 ${cellIdx + 1} 个格子必须是对象`,
          };
        }
        const cellId =
          typeof rawCell.id === 'string' || typeof rawCell.id === 'number'
            ? String(rawCell.id).trim()
            : '';
        if (!cellId) {
          return {
            ok: false,
            error: `模式 "${modeId}" 列 "${colId}" 第 ${cellIdx + 1} 个格子缺少 id`,
          };
        }
        if (seenCellIds.has(cellId)) {
          return { ok: false, error: `模式 "${modeId}" 中格子 id "${cellId}" 重复` };
        }
        seenCellIds.add(cellId);

        const cellTitle = typeof rawCell.title === 'string' ? rawCell.title.trim() : '';
        if (!cellTitle) {
          return { ok: false, error: `模式 "${modeId}" 格子 "${cellId}" 缺少 title` };
        }
        const sub =
          typeof rawCell.sub === 'string' && rawCell.sub.trim() ? rawCell.sub.trim() : undefined;

        cells.push({ id: cellId, title: cellTitle, ...(sub ? { sub } : {}) });
      }

      columns.push({ id: colId, title: colTitle, cells });
    }

    if (!Array.isArray(rawMode.steps) || rawMode.steps.length === 0) {
      return { ok: false, error: `模式 "${modeId}" 缺少非空的 steps 数组` };
    }
    if (rawMode.steps.length > MAX_GS_STEPS) {
      return {
        ok: false,
        error: `模式 "${modeId}" 的 steps 数量超过上限（最多 ${MAX_GS_STEPS} 步）`,
      };
    }

    const steps: GridStepperStep[] = [];
    for (let sIdx = 0; sIdx < rawMode.steps.length; sIdx++) {
      const rawStep = rawMode.steps[sIdx];
      if (!isPlainObject(rawStep)) {
        return { ok: false, error: `模式 "${modeId}" 第 ${sIdx + 1} 步必须是对象` };
      }
      const stepLabel = typeof rawStep.label === 'string' ? rawStep.label.trim() : '';
      if (!stepLabel) {
        return { ok: false, error: `模式 "${modeId}" 第 ${sIdx + 1} 步缺少 label` };
      }
      const stepId =
        typeof rawStep.id === 'string' && rawStep.id.trim() ? rawStep.id.trim() : undefined;

      let activeCol: string | undefined;
      if (rawStep.activeCol !== undefined && rawStep.activeCol !== null && rawStep.activeCol !== '') {
        const colRef =
          typeof rawStep.activeCol === 'string' || typeof rawStep.activeCol === 'number'
            ? String(rawStep.activeCol).trim()
            : '';
        if (!colRef || !seenColIds.has(colRef)) {
          return {
            ok: false,
            error: `模式 "${modeId}" 第 ${sIdx + 1} 步的 activeCol "${colRef}" 在 columns 中不存在`,
          };
        }
        activeCol = colRef;
      }

      const activeCells: string[] = [];
      if (rawStep.activeCells !== undefined && rawStep.activeCells !== null) {
        if (!Array.isArray(rawStep.activeCells)) {
          return {
            ok: false,
            error: `模式 "${modeId}" 第 ${sIdx + 1} 步的 activeCells 必须是数组`,
          };
        }
        for (const rawCellRef of rawStep.activeCells) {
          const cellRef =
            typeof rawCellRef === 'string' || typeof rawCellRef === 'number'
              ? String(rawCellRef).trim()
              : '';
          if (!cellRef || !seenCellIds.has(cellRef)) {
            return {
              ok: false,
              error: `模式 "${modeId}" 第 ${sIdx + 1} 步的 activeCells 引用了不存在的格子 "${cellRef}"`,
            };
          }
          if (!activeCells.includes(cellRef)) activeCells.push(cellRef);
        }
      }

      const desc =
        typeof rawStep.desc === 'string' && rawStep.desc.trim() ? rawStep.desc.trim() : undefined;

      steps.push({
        ...(stepId ? { id: stepId } : {}),
        label: stepLabel,
        ...(activeCol ? { activeCol } : {}),
        activeCells,
        ...(desc ? { desc } : {}),
      });
    }

    const summary =
      typeof rawMode.summary === 'string' && rawMode.summary.trim()
        ? rawMode.summary.trim()
        : undefined;

    modes.push({
      id: modeId,
      label: modeLabel,
      ...(summary ? { summary } : {}),
      columns,
      steps,
    });
  }

  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined;

  let activeMode: string | undefined;
  if (parsed.activeMode !== undefined && parsed.activeMode !== null && parsed.activeMode !== '') {
    const modeRef = typeof parsed.activeMode === 'string' ? parsed.activeMode.trim() : '';
    if (!modeRef || !seenModeIds.has(modeRef)) {
      return {
        ok: false,
        error: `grid-stepper 指定的 activeMode "${modeRef}" 在 modes 中不存在`,
      };
    }
    activeMode = modeRef;
  }

  const targetMode = activeMode ? modes.find((m) => m.id === activeMode)! : modes[0];
  let activeStep: number | string | undefined;
  if (parsed.activeStep !== undefined && parsed.activeStep !== null && parsed.activeStep !== '') {
    if (typeof parsed.activeStep === 'number') {
      if (
        !Number.isInteger(parsed.activeStep) ||
        parsed.activeStep < 0 ||
        parsed.activeStep >= targetMode.steps.length
      ) {
        return {
          ok: false,
          error: `grid-stepper 指定的 activeStep (${parsed.activeStep}) 超出范围（应为 0–${targetMode.steps.length - 1}）`,
        };
      }
      activeStep = parsed.activeStep;
    } else if (typeof parsed.activeStep === 'string') {
      const stepRef = parsed.activeStep.trim();
      const matched = targetMode.steps.some((s) => s.id === stepRef || s.label === stepRef);
      if (!matched) {
        return {
          ok: false,
          error: `grid-stepper 指定的 activeStep "${stepRef}" 在模式 "${targetMode.id}" 的 steps 中不存在`,
        };
      }
      activeStep = stepRef;
    } else {
      return {
        ok: false,
        error: 'grid-stepper 的 activeStep 必须是步骤索引（整数）或步骤 label 字符串',
      };
    }
  }

  return {
    ok: true,
    spec: {
      kind: 'grid-stepper',
      ...(title ? { title } : {}),
      modes,
      ...(activeMode ? { activeMode } : {}),
      ...(activeStep !== undefined ? { activeStep } : {}),
    },
  };
}

/**
 * Resolves the initial 0-based step index for a grid-stepper mode given an optional `activeStep`.
 */
export function resolveGridStepperInitialStep(
  mode: GridStepperMode,
  activeStep?: number | string
): number {
  if (mode.steps.length === 0) return 0;
  if (typeof activeStep === 'number' && Number.isInteger(activeStep)) {
    return Math.max(0, Math.min(mode.steps.length - 1, activeStep));
  }
  if (typeof activeStep === 'string' && activeStep.trim()) {
    const key = activeStep.trim();
    const idx = mode.steps.findIndex((s) => s.id === key || s.label === key);
    if (idx >= 0) return idx;
  }
  return 0;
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
// 单段文本最多提取的 widget 数与最多扫描的围栏块数：AI 输出/题库内容
// 塞几百个 eh-widget 块时不逐个解析+渲染，正常解析文本至多一两张图。
const MAX_EXTRACTED_WIDGETS = 8;
const MAX_SCANNED_WIDGET_BLOCKS = 32;

export function extractWidgetSpecs(
  text: string,
  bankWidgets?: Record<string, unknown>
): EhWidgetSpec[] {
  if (!text || !text.includes('eh-widget')) return [];
  const specs: EhWidgetSpec[] = [];
  WIDGET_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let scanned = 0;
  while ((match = WIDGET_BLOCK_RE.exec(text)) !== null) {
    scanned += 1;
    if (scanned > MAX_SCANNED_WIDGET_BLOCKS) break;
    const res = parseWidgetSpec(match[1] ?? '', bankWidgets);
    if (res.ok) specs.push(res.spec);
    if (specs.length >= MAX_EXTRACTED_WIDGETS) break;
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

  deoverlapEdgeLabels(laidEdges, width, height);

  return { width, height, nodes: laidNodes, edges: laidEdges };
}

/**
 * Edge labels default to curve midpoints, so branches fanning out of one
 * decision node can land on nearly the same spot and collide (e.g. the two
 * arms of a diamond). Relax label centers apart vertically — labels are wide
 * and short, so vertical separation reads best — while respecting explicit
 * `labelPos` placements from the spec author.
 */
function deoverlapEdgeLabels(edges: LaidOutCfgEdge[], width: number, height: number): void {
  const labeled = edges.filter((e) => e.label);
  if (labeled.length < 2) return;
  const halfW = (e: LaidOutCfgEdge) => {
    let w = 12;
    for (const ch of e.label ?? '') w += ch.charCodeAt(0) > 0x2e7f ? 11 : 6.5;
    return w / 2;
  };
  const MIN_DY = 19;
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let i = 0; i < labeled.length; i++) {
      for (let j = i + 1; j < labeled.length; j++) {
        const a = labeled[i];
        const b = labeled[j];
        const dx = Math.abs(a.labelX - b.labelX);
        const dy = Math.abs(a.labelY - b.labelY);
        if (dx >= halfW(a) + halfW(b) + 4 || dy >= MIN_DY) continue;
        const need = (MIN_DY - dy) / 2 + 1;
        const aFixed = Boolean(a.raw.labelPos);
        const bFixed = Boolean(b.raw.labelPos);
        if (aFixed && bFixed) continue;
        const dir = a.labelY <= b.labelY ? 1 : -1;
        if (!aFixed) a.labelY -= dir * (bFixed ? need * 2 : need);
        if (!bFixed) b.labelY += dir * (aFixed ? need * 2 : need);
        moved = true;
      }
    }
    if (!moved) break;
  }
  for (const e of labeled) {
    e.labelX = Math.max(10, Math.min(width - 10, e.labelX));
    e.labelY = Math.max(12, Math.min(height - 8, e.labelY));
  }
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

export const GRID_STEPPER_WIDGET_TEMPLATE = `\`\`\`eh-widget
{
  "kind": "grid-stepper",
  "title": "主存 4 体交叉编址对比",
  "modes": [
    {
      "id": "low",
      "label": "低位交叉编址",
      "summary": "连续访存 0→1→2→3 目标模块流向：M0 → M1 → M2 → M3（4 体并行）",
      "columns": [
        {
          "id": "m0",
          "title": "M0",
          "cells": [
            { "id": "a0", "title": "地址 0", "sub": "000 · 体内0" },
            { "id": "a4", "title": "地址 4", "sub": "100 · 体内1" }
          ]
        },
        {
          "id": "m1",
          "title": "M1",
          "cells": [
            { "id": "a1", "title": "地址 1", "sub": "001 · 体内0" },
            { "id": "a5", "title": "地址 5", "sub": "101 · 体内1" }
          ]
        },
        {
          "id": "m2",
          "title": "M2",
          "cells": [
            { "id": "a2", "title": "地址 2", "sub": "010 · 体内0" },
            { "id": "a6", "title": "地址 6", "sub": "110 · 体内1" }
          ]
        },
        {
          "id": "m3",
          "title": "M3",
          "cells": [
            { "id": "a3", "title": "地址 3", "sub": "011 · 体内0" },
            { "id": "a7", "title": "地址 7", "sub": "111 · 体内1" }
          ]
        }
      ],
      "steps": [
        {
          "label": "地址 0",
          "activeCol": "m0",
          "activeCells": ["a0"],
          "desc": "低位交叉编址：地址 0 (000) 低 2 位为 00，命中 M0 体内单元 0。"
        },
        {
          "label": "地址 1",
          "activeCol": "m1",
          "activeCells": ["a1"],
          "desc": "地址 1 (001) 低 2 位为 01，立即轮转至 M1 并行启动，无需等待 M0 恢复。"
        },
        {
          "label": "地址 2",
          "activeCol": "m2",
          "activeCells": ["a2"],
          "desc": "地址 2 (010) 低 2 位为 10，命中 M2 体内单元 0，保持流水线满载。"
        },
        {
          "label": "地址 3",
          "activeCol": "m3",
          "activeCells": ["a3"],
          "desc": "地址 3 (011) 低 2 位为 11，命中 M3 体内单元 0；连续 4 个字分布在 4 个不同模块。"
        }
      ]
    },
    {
      "id": "high",
      "label": "高位交叉编址",
      "summary": "连续访存 0→1→2→3 目标模块流向：M0 → M0 → M1 → M1（串行瓶颈）",
      "columns": [
        {
          "id": "m0",
          "title": "M0",
          "cells": [
            { "id": "h0", "title": "地址 0", "sub": "000 · 体内0" },
            { "id": "h1", "title": "地址 1", "sub": "001 · 体内1" }
          ]
        },
        {
          "id": "m1",
          "title": "M1",
          "cells": [
            { "id": "h2", "title": "地址 2", "sub": "010 · 体内0" },
            { "id": "h3", "title": "地址 3", "sub": "011 · 体内1" }
          ]
        },
        {
          "id": "m2",
          "title": "M2",
          "cells": [
            { "id": "h4", "title": "地址 4", "sub": "100 · 体内0" },
            { "id": "h5", "title": "地址 5", "sub": "101 · 体内1" }
          ]
        },
        {
          "id": "m3",
          "title": "M3",
          "cells": [
            { "id": "h6", "title": "地址 6", "sub": "110 · 体内0" },
            { "id": "h7", "title": "地址 7", "sub": "111 · 体内1" }
          ]
        }
      ],
      "steps": [
        {
          "label": "地址 0",
          "activeCol": "m0",
          "activeCells": ["h0"],
          "desc": "高位交叉编址：地址 0 (000) 高 2 位为 00，选中模块 M0 体内单元 0。"
        },
        {
          "label": "地址 1",
          "activeCol": "m0",
          "activeCells": ["h1"],
          "desc": "地址 1 (001) 高 2 位仍为 00，仍落在 M0 内，必须等待 M0 存取周期结束（无法并行）。"
        },
        {
          "label": "地址 2",
          "activeCol": "m1",
          "activeCells": ["h2"],
          "desc": "地址 2 (010) 高 2 位为 01，切换到模块 M1 体内单元 0。"
        },
        {
          "label": "地址 3",
          "activeCol": "m1",
          "activeCells": ["h3"],
          "desc": "地址 3 (011) 高 2 位仍为 01，再次落在 M1，局部连续访问带宽受单模块限制。"
        }
      ]
    }
  ]
}
\`\`\``;

export const GRID_STEPPER_AI_PROMPT_SPEC = `请按 Exam Hub 的 \`eh-widget\` 规范，为本题生成一个 \`kind: "grid-stepper"\` 分步网格交互图解代码块（纯合法 JSON，不要注释，不要写 HTML/JS/CSS）：

1. 根字段：
   - "kind": "grid-stepper"
   - "title": 图表标题（可选）
   - "modes": 非空模式数组（仅 1 个模式时前端自动隐藏模式切换胶囊；多个模式可用于如低位/高位交叉编址对比）
   - 若复用于题库根级 widgets，可在引用处使用 { "use": "<模板键>", "activeMode": "<模式id>", "activeStep": 0 } 指定默认模式与初始步骤。

2. 每个 mode 对象：
   - "id": 模式唯一标识（如 "low" / "high"）
   - "label": 切换胶囊文案（如 "低位交叉编址"）
   - "summary": 展示在网格下方居中位置的总结文案（可选）
   - "columns": 非空列数组，每列 { "id": "m0", "title": "M0", "cells": [{ "id": "a0", "title": "地址 0", "sub": "000 · 体内0" }] }
   - "steps": 非空步骤数组，每步 { "label": "地址 0", "activeCol": "m0", "activeCells": ["a0"], "desc": "步骤详细解说" }

3. 校验要求：
   - 同模式内所有 column.id 与 cell.id 必须唯一；
   - 每步的 activeCol（若填写）必须存在于该模式 columns 中，activeCells 中所有 id 必须存在于该模式 cells 中；
   - 直接输出可粘贴到解析（detail）中的 \`\`\`eh-widget ... \`\`\` 代码块。`;
