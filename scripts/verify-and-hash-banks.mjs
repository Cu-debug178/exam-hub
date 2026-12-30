#!/usr/bin/env node
/**
 * Build-time static bank verification & SHA-256 short content hash generator.
 *
 * Verifies:
 * 1. `public/banks/catalog.json`, the Worker-private catalog
 *    (`src/worker/private-banks/catalog.json`, key-hidden banks never in `public/`),
 *    and every referenced bank JSON are valid JSON.
 * 2. Bank ID, subjectId, questionCount, and typeCounts (when present) match catalog.json.
 * 3. Every question has a unique, non-empty ID and valid shape.
 * 4. Every root `bank.widgets` entry and every fenced ```` ```eh-widget ```` block across
 *    `stem` / `answerFormats.{points,brief,detail}` is valid JSON:
 *    - `{ "use": key }` references an existing object in root `bank.widgets[key]`.
 *    - `activePath` (and `defaultPath`, if set and not `"all"`) exists in the resolved widget's `paths`.
 *
 * Outputs `src/shared/bank-hashes.generated.ts` with deterministic 8-char SHA-256 content hashes
 * and per-topic catalog summaries for the Cloudflare Worker.
 */

import { isFenluQuestion, validFenluPayload } from '../src/shared/fenlu.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CATALOG_PATH = path.join(PUBLIC_DIR, 'banks', 'catalog.json');
// 密钥隐藏题库只打包进 Worker：私有目录与题库 JSON 都不在 public/ 下，
// 静态 catalog 与 /banks/*.json 直链拿不到题目，只能经 /api/banks/:id 激活后下发。
const PRIVATE_BANKS_DIR = path.join(ROOT_DIR, 'src', 'worker', 'private-banks');
const PRIVATE_CATALOG_PATH = path.join(PRIVATE_BANKS_DIR, 'catalog.json');
const OUTPUT_HASHES_PATH = path.join(ROOT_DIR, 'src', 'shared', 'bank-hashes.generated.ts');

const VALID_QUESTION_TYPES = new Set(['single', 'multi', 'judge', 'blank', 'short', 'application', 'fenlu']);
const WIDGET_FENCE_RE = /```eh-widget[ \t]*\r?\n?([\s\S]*?)```/gi;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readJsonFile(filePath, errors) {
  let rawBuf;
  try {
    rawBuf = fs.readFileSync(filePath);
  } catch (err) {
    errors.push(`无法读取文件 ${path.relative(ROOT_DIR, filePath)}: ${err.message}`);
    return null;
  }
  try {
    const data = JSON.parse(rawBuf.toString('utf8'));
    return { rawBuf, data };
  } catch (err) {
    errors.push(`JSON 语法错误 (${path.relative(ROOT_DIR, filePath)}): ${err.message}`);
    return null;
  }
}

/**
 * 答案完整性校验（与判分口径对齐）：
 * - single/multi/judge：选项 ≥2、key 不重复、文案非空；答案 key 必须都在选项内，
 *   single/judge 恰 1 个，multi ≥2 个（连写字符串与数组两种存法都认）。
 * - blank：每空答案归一化（去空白/逗号/下划线，同 normalizeBlankText）后非空，
 *   否则该空永远判错（判分层空输入直接判错、非空与空期望永不相等）。
 * - short/application：correctAnswer 可空，但 answerFormats.brief/detail 至少一处非空，
 *   保证自评时有参考答案可看（计组主观题即此存法）。
 */
function validateQuestionAnswer(q, qid, bankLabel, errors) {
  const label = `${bankLabel}: 题目 ${qid}`;
  const ca = q.correctAnswer;
  if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') {
    const options = Array.isArray(q.options) ? q.options : [];
    if (options.length < 2) {
      errors.push(`${label} (${q.type}) 选项少于 2 个`);
      return;
    }
    const keys = options.map((o) => (isPlainObject(o) && typeof o.key === 'string' ? o.key.trim() : ''));
    if (keys.some((k) => !k) || new Set(keys).size !== keys.length) {
      errors.push(`${label} (${q.type}) 选项 key 为空或重复: ${JSON.stringify(keys)}`);
    }
    if (options.some((o) => !isPlainObject(o) || typeof o.text !== 'string' || !o.text.trim())) {
      errors.push(`${label} (${q.type}) 存在文案为空的选项`);
    }
    const answerKeys = Array.isArray(ca)
      ? ca.flatMap((v) => String(v ?? '').replace(/[^A-Za-z]/g, '').split(''))
      : String(ca ?? '').replace(/[^A-Za-z]/g, '').split('');
    if (answerKeys.length === 0 || answerKeys.some((k) => !keys.includes(k))) {
      errors.push(`${label} (${q.type}) 答案 ${JSON.stringify(ca)} 不在选项 ${JSON.stringify(keys)} 内`);
    } else if ((q.type === 'single' || q.type === 'judge') && answerKeys.length !== 1) {
      errors.push(`${label} (${q.type}) 答案应恰为 1 个选项，实际 ${JSON.stringify(ca)}`);
    } else if (q.type === 'multi' && new Set(answerKeys).size < 2) {
      errors.push(`${label} (multi) 答案应至少 2 个选项，实际 ${JSON.stringify(ca)}`);
    }
    return;
  }
  if (q.type === 'blank') {
    const blanks = Array.isArray(ca) ? ca : [ca];
    if (
      blanks.length === 0 ||
      blanks.some((v) => !String(v ?? '').normalize('NFKC').replace(/[\s,，_]/g, ''))
    ) {
      errors.push(`${label} (blank) 存在空答案空位: ${JSON.stringify(ca)}`);
    }
    return;
  }
  if (q.type === 'short' || q.type === 'application') {
    const af = isPlainObject(q.answerFormats) ? q.answerFormats : {};
    const hasAnswer =
      (typeof ca === 'string' && ca.trim()) ||
      (Array.isArray(ca) && ca.some((v) => String(v ?? '').trim())) ||
      (typeof af.brief === 'string' && af.brief.trim()) ||
      (typeof af.detail === 'string' && af.detail.trim());
    if (!hasAnswer) {
      errors.push(`${label} (${q.type}) correctAnswer 与 answerFormats 均为空，无参考答案`);
    }
  }
}

/**
 * Validates a resolved eh-widget specification object (after optional `use` shallow merge).
 * Supports both `kind: "cfg"` and `kind: "grid-stepper"`.
 */
function validateResolvedWidgetObject(resolved, contextLabel, errors) {
  if (!isPlainObject(resolved)) {
    errors.push(`${contextLabel}: eh-widget 合并结果必须是 JSON 对象`);
    return;
  }

  const kind = typeof resolved.kind === 'string' ? resolved.kind.trim().toLowerCase() : '';
  if (kind === 'cfg') {
    validateCfgWidgetObject(resolved, contextLabel, errors);
    return;
  }
  if (kind === 'grid-stepper') {
    validateGridStepperWidgetObject(resolved, contextLabel, errors);
    return;
  }

  errors.push(
    `${contextLabel}: 暂不支持的 eh-widget kind="${kind || '(空)'}"（支持 cfg / grid-stepper）`
  );
}

function validateCfgWidgetObject(resolved, contextLabel, errors) {
  if (!Array.isArray(resolved.nodes) || resolved.nodes.length === 0) {
    errors.push(`${contextLabel}: cfg 组件缺少非空 nodes 数组`);
    return;
  }

  const nodeIds = new Set();
  for (let i = 0; i < resolved.nodes.length; i++) {
    const n = resolved.nodes[i];
    if (!isPlainObject(n)) {
      errors.push(`${contextLabel}: nodes[${i}] 必须是对象`);
      continue;
    }
    const id = typeof n.id === 'string' || typeof n.id === 'number' ? String(n.id).trim() : '';
    if (!id) {
      errors.push(`${contextLabel}: nodes[${i}] 缺少 id`);
      continue;
    }
    if (nodeIds.has(id)) {
      errors.push(`${contextLabel}: 节点 id "${id}" 重复`);
    }
    nodeIds.add(id);
  }

  if (resolved.edges !== undefined && !Array.isArray(resolved.edges)) {
    errors.push(`${contextLabel}: edges 必须是数组`);
  } else if (Array.isArray(resolved.edges)) {
    for (let i = 0; i < resolved.edges.length; i++) {
      const e = resolved.edges[i];
      if (!isPlainObject(e)) {
        errors.push(`${contextLabel}: edges[${i}] 必须是对象`);
        continue;
      }
      const from = typeof e.from === 'string' || typeof e.from === 'number' ? String(e.from).trim() : '';
      const to = typeof e.to === 'string' || typeof e.to === 'number' ? String(e.to).trim() : '';
      if (!nodeIds.has(from) || !nodeIds.has(to)) {
        errors.push(`${contextLabel}: edges[${i}] (${from} -> ${to}) 引用了不存在的节点 id`);
      }
    }
  }

  const pathIds = new Set();
  if (resolved.paths !== undefined && !Array.isArray(resolved.paths)) {
    errors.push(`${contextLabel}: paths 必须是数组`);
  } else if (Array.isArray(resolved.paths)) {
    for (let i = 0; i < resolved.paths.length; i++) {
      const p = resolved.paths[i];
      if (!isPlainObject(p)) {
        errors.push(`${contextLabel}: paths[${i}] 必须是对象`);
        continue;
      }
      const pid = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `p${i + 1}`;
      pathIds.add(pid);
    }
  }

  if (resolved.activePath !== undefined && resolved.activePath !== null) {
    if (typeof resolved.activePath !== 'string' || !resolved.activePath.trim()) {
      errors.push(`${contextLabel}: activePath 必须是非空字符串`);
    } else {
      const ap = resolved.activePath.trim();
      if (ap !== 'all' && !pathIds.has(ap)) {
        errors.push(
          `${contextLabel}: activePath "${ap}" 在对应 paths 中不存在（可用：${Array.from(pathIds).join(', ') || '无'}）`
        );
      }
    }
  }

  if (resolved.defaultPath !== undefined && resolved.defaultPath !== null) {
    if (typeof resolved.defaultPath !== 'string' || !resolved.defaultPath.trim()) {
      errors.push(`${contextLabel}: defaultPath 必须是非空字符串`);
    } else {
      const dp = resolved.defaultPath.trim();
      if (dp !== 'all' && !pathIds.has(dp)) {
        errors.push(
          `${contextLabel}: defaultPath "${dp}" 在对应 paths 中不存在（可用：${Array.from(pathIds).join(', ') || '无'}）`
        );
      }
    }
  }
}

function validateGridStepperWidgetObject(resolved, contextLabel, errors) {
  if (!Array.isArray(resolved.modes) || resolved.modes.length === 0) {
    errors.push(`${contextLabel}: grid-stepper 缺少非空 modes 数组`);
    return;
  }

  const modeById = new Map();

  for (let mIdx = 0; mIdx < resolved.modes.length; mIdx++) {
    const mode = resolved.modes[mIdx];
    if (!isPlainObject(mode)) {
      errors.push(`${contextLabel}: modes[${mIdx}] 必须是对象`);
      continue;
    }
    const modeId =
      typeof mode.id === 'string' || typeof mode.id === 'number' ? String(mode.id).trim() : '';
    if (!modeId) {
      errors.push(`${contextLabel}: modes[${mIdx}] 缺少 id`);
      continue;
    }
    if (modeById.has(modeId)) {
      errors.push(`${contextLabel}: mode id "${modeId}" 重复`);
      continue;
    }
    if (typeof mode.label !== 'string' || !mode.label.trim()) {
      errors.push(`${contextLabel}: mode "${modeId}" 缺少 label`);
    }

    const colIds = new Set();
    const cellIds = new Set();
    if (!Array.isArray(mode.columns) || mode.columns.length === 0) {
      errors.push(`${contextLabel}: mode "${modeId}" 缺少非空 columns 数组`);
    } else {
      for (let cIdx = 0; cIdx < mode.columns.length; cIdx++) {
        const col = mode.columns[cIdx];
        if (!isPlainObject(col)) {
          errors.push(`${contextLabel}: mode "${modeId}" columns[${cIdx}] 必须是对象`);
          continue;
        }
        const colId =
          typeof col.id === 'string' || typeof col.id === 'number' ? String(col.id).trim() : '';
        if (!colId) {
          errors.push(`${contextLabel}: mode "${modeId}" columns[${cIdx}] 缺少 id`);
          continue;
        }
        if (colIds.has(colId)) {
          errors.push(`${contextLabel}: mode "${modeId}" 列 id "${colId}" 重复`);
        }
        colIds.add(colId);

        if (typeof col.title !== 'string' || !col.title.trim()) {
          errors.push(`${contextLabel}: mode "${modeId}" 列 "${colId}" 缺少 title`);
        }

        if (!Array.isArray(col.cells) || col.cells.length === 0) {
          errors.push(`${contextLabel}: mode "${modeId}" 列 "${colId}" 缺少非空 cells 数组`);
          continue;
        }
        for (let cellIdx = 0; cellIdx < col.cells.length; cellIdx++) {
          const cell = col.cells[cellIdx];
          if (!isPlainObject(cell)) {
            errors.push(`${contextLabel}: mode "${modeId}" 列 "${colId}" cells[${cellIdx}] 必须是对象`);
            continue;
          }
          const cellId =
            typeof cell.id === 'string' || typeof cell.id === 'number'
              ? String(cell.id).trim()
              : '';
          if (!cellId) {
            errors.push(`${contextLabel}: mode "${modeId}" 列 "${colId}" cells[${cellIdx}] 缺少 id`);
            continue;
          }
          if (cellIds.has(cellId)) {
            errors.push(`${contextLabel}: mode "${modeId}" 格子 id "${cellId}" 重复`);
          }
          cellIds.add(cellId);

          if (typeof cell.title !== 'string' || !cell.title.trim()) {
            errors.push(`${contextLabel}: mode "${modeId}" 格子 "${cellId}" 缺少 title`);
          }
        }
      }
    }

    const stepList = [];
    if (!Array.isArray(mode.steps) || mode.steps.length === 0) {
      errors.push(`${contextLabel}: mode "${modeId}" 缺少非空 steps 数组`);
    } else {
      for (let sIdx = 0; sIdx < mode.steps.length; sIdx++) {
        const step = mode.steps[sIdx];
        if (!isPlainObject(step)) {
          errors.push(`${contextLabel}: mode "${modeId}" steps[${sIdx}] 必须是对象`);
          continue;
        }
        const label = typeof step.label === 'string' ? step.label.trim() : '';
        if (!label) {
          errors.push(`${contextLabel}: mode "${modeId}" steps[${sIdx}] 缺少 label`);
        }
        const id = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : undefined;
        stepList.push({ id, label });

        if (step.activeCol !== undefined && step.activeCol !== null && step.activeCol !== '') {
          const colRef =
            typeof step.activeCol === 'string' || typeof step.activeCol === 'number'
              ? String(step.activeCol).trim()
              : '';
          if (!colRef || !colIds.has(colRef)) {
            errors.push(
              `${contextLabel}: mode "${modeId}" steps[${sIdx}] activeCol "${colRef}" 在 columns 中不存在`
            );
          }
        }

        if (step.activeCells !== undefined && step.activeCells !== null) {
          if (!Array.isArray(step.activeCells)) {
            errors.push(`${contextLabel}: mode "${modeId}" steps[${sIdx}] activeCells 必须是数组`);
          } else {
            for (const rawCellRef of step.activeCells) {
              const cellRef =
                typeof rawCellRef === 'string' || typeof rawCellRef === 'number'
                  ? String(rawCellRef).trim()
                  : '';
              if (!cellRef || !cellIds.has(cellRef)) {
                errors.push(
                  `${contextLabel}: mode "${modeId}" steps[${sIdx}] activeCells 引用了不存在的格子 "${cellRef}"`
                );
              }
            }
          }
        }
      }
    }

    modeById.set(modeId, { steps: stepList });
  }

  let targetMode = resolved.modes[0] && modeById.get(String(resolved.modes[0].id ?? '').trim());
  if (resolved.activeMode !== undefined && resolved.activeMode !== null && resolved.activeMode !== '') {
    const am = typeof resolved.activeMode === 'string' ? resolved.activeMode.trim() : '';
    if (!am || !modeById.has(am)) {
      errors.push(
        `${contextLabel}: activeMode "${am}" 在 modes 中不存在（可用：${Array.from(modeById.keys()).join(', ') || '无'}）`
      );
    } else {
      targetMode = modeById.get(am);
    }
  }

  if (
    resolved.activeStep !== undefined &&
    resolved.activeStep !== null &&
    resolved.activeStep !== '' &&
    targetMode
  ) {
    const steps = targetMode.steps;
    if (typeof resolved.activeStep === 'number') {
      if (!Number.isInteger(resolved.activeStep) || resolved.activeStep < 0 || resolved.activeStep >= steps.length) {
        errors.push(
          `${contextLabel}: activeStep (${resolved.activeStep}) 超出范围（应为 0–${Math.max(0, steps.length - 1)}）`
        );
      }
    } else if (typeof resolved.activeStep === 'string') {
      const ref = resolved.activeStep.trim();
      if (!steps.some((s) => s.id === ref || s.label === ref)) {
        errors.push(`${contextLabel}: activeStep "${ref}" 在对应 steps 中不存在`);
      }
    } else {
      errors.push(`${contextLabel}: activeStep 必须是整数索引或步骤 label 字符串`);
    }
  }
}

function scanWidgetsInText(text, rootWidgets, contextLabel, errors) {
  if (typeof text !== 'string' || !text.includes('eh-widget')) return 0;
  WIDGET_FENCE_RE.lastIndex = 0;
  let count = 0;
  let match;
  while ((match = WIDGET_FENCE_RE.exec(text)) !== null) {
    count += 1;
    const blockLabel = `${contextLabel} [eh-widget #${count}]`;
    const rawJson = (match[1] ?? '').trim();
    if (!rawJson) {
      errors.push(`${blockLabel}: 代码块内容为空`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      errors.push(`${blockLabel}: JSON 解析失败 (${err.message})`);
      continue;
    }

    if (!isPlainObject(parsed)) {
      errors.push(`${blockLabel}: 根节点必须是 JSON 对象`);
      continue;
    }

    let resolved = parsed;
    if ('use' in parsed) {
      const useKey = typeof parsed.use === 'string' ? parsed.use.trim() : '';
      if (!useKey) {
        errors.push(`${blockLabel}: "use" 字段必须是非空字符串`);
        continue;
      }
      if (!rootWidgets || !Object.prototype.hasOwnProperty.call(rootWidgets, useKey)) {
        errors.push(`${blockLabel}: 引用的模板 use="${useKey}" 在题库根级 widgets 中不存在`);
        continue;
      }
      const base = rootWidgets[useKey];
      if (!isPlainObject(base)) {
        errors.push(`${blockLabel}: 根级 widgets["${useKey}"] 必须是 JSON 对象`);
        continue;
      }
      const { use: _ignored, ...overrides } = parsed;
      resolved = { ...base, ...overrides };
    }

    validateResolvedWidgetObject(resolved, blockLabel, errors);
  }
  return count;
}

function main() {
  const errors = [];
  const hashes = {};
  const summaries = {};
  const manifestEntries = {};
  let totalQuestions = 0;
  let totalWidgets = 0;

  const catalogRes = readJsonFile(CATALOG_PATH, errors);
  if (!catalogRes) {
    reportAndExit(errors);
  }

  const catalog = catalogRes.data;
  if (!isPlainObject(catalog) || !Array.isArray(catalog.subjects)) {
    errors.push('catalog.json 必须包含 subjects 数组');
    reportAndExit(errors);
  }

  const privateCatalogRes = readJsonFile(PRIVATE_CATALOG_PATH, errors);
  const privateCatalog = privateCatalogRes?.data;
  if (!isPlainObject(privateCatalog) || !Array.isArray(privateCatalog.subjects)) {
    errors.push('src/worker/private-banks/catalog.json 必须包含 subjects 数组');
    reportAndExit(errors);
  }
  const privateSubjectIds = new Set(privateCatalog.subjects.map((s) => s?.id));
  const privateBankIds = new Set(
    privateCatalog.subjects.flatMap((s) => (Array.isArray(s?.banks) ? s.banks.map((b) => b?.id) : []))
  );
  // 防泄漏守卫：私有科目/题库一旦回到公开静态目录，构建直接失败。
  for (const subj of catalog.subjects) {
    if (privateSubjectIds.has(subj?.id)) {
      errors.push(`公开 catalog.json 不得包含密钥隐藏科目 "${subj.id}"（应只登记在 private-banks/catalog.json）`);
    }
    for (const entry of Array.isArray(subj?.banks) ? subj.banks : []) {
      if (privateBankIds.has(entry?.id)) {
        errors.push(`公开 catalog.json 不得包含密钥隐藏题库 "${entry.id}"`);
      }
    }
  }
  for (const bankId of privateBankIds) {
    if (fs.existsSync(path.join(PUBLIC_DIR, 'banks', `${bankId}.json`))) {
      errors.push(`密钥隐藏题库 public/banks/${bankId}.json 不得存在（应位于 src/worker/private-banks/）`);
    }
  }

  const seenCatalogBankIds = new Set();
  const catalogFiles = new Set([CATALOG_PATH, PRIVATE_CATALOG_PATH]);
  const allSubjects = [
    ...catalog.subjects.map((subj) => ({ subj, isPrivate: false })),
    ...privateCatalog.subjects.map((subj) => ({ subj, isPrivate: true })),
  ];

  for (const { subj, isPrivate } of allSubjects) {
    if (!isPlainObject(subj) || typeof subj.id !== 'string' || !Array.isArray(subj.banks)) {
      errors.push('catalog.json 存在格式无效的 subject 项');
      continue;
    }

    for (const entry of subj.banks) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || typeof entry.file !== 'string') {
        errors.push(`catalog.json 科目 "${subj.id}" 存在格式无效的 bank 项`);
        continue;
      }

      const bankId = entry.id.trim();
      if (!bankId) {
        errors.push(`catalog.json 科目 "${subj.id}" 存在空 bank.id`);
        continue;
      }
      if (seenCatalogBankIds.has(bankId)) {
        errors.push(`catalog.json 存在重复的题库 ID: "${bankId}"`);
        continue;
      }
      seenCatalogBankIds.add(bankId);

      // 公开库 `/banks/<file>` 相对 `public/`；私有库 file 恒为 `/api/banks/<id>`，
      // 实体文件在 src/worker/private-banks/<id>.json，绝不解析到 public/。
      if (isPrivate && entry.file !== `/api/banks/${bankId}`) {
        errors.push(`私有题库 "${bankId}" 的 file 必须是 /api/banks/${bankId}，实际为 "${entry.file}"`);
        continue;
      }
      const relFile = isPrivate
        ? path.join('src', 'worker', 'private-banks', `${bankId}.json`)
        : entry.file.replace(/^\/+/, '');
      const bankFilePath = isPrivate ? path.join(PRIVATE_BANKS_DIR, `${bankId}.json`) : path.join(PUBLIC_DIR, relFile);
      catalogFiles.add(bankFilePath);
      const bankRes = readJsonFile(bankFilePath, errors);
      if (!bankRes) continue;

      const { rawBuf, data: bank } = bankRes;
      const bankLabel = `${bankId} (${relFile})`;

      if (!isPlainObject(bank)) {
        errors.push(`${bankLabel}: 根节点必须是 JSON 对象`);
        continue;
      }
      if (bank.id !== bankId) {
        errors.push(`${bankLabel}: 文件内 id="${bank.id}" 与 catalog.json id="${bankId}" 不一致`);
      }
      if (bank.subjectId !== subj.id) {
        errors.push(`${bankLabel}: subjectId="${bank.subjectId}" 与所属科目 "${subj.id}" 不一致`);
      }
      if (!Array.isArray(bank.questions)) {
        errors.push(`${bankLabel}: 缺少 questions 数组`);
        continue;
      }
      if (bank.questions.length !== entry.questionCount) {
        errors.push(
          `${bankLabel}: catalog.json 声明 questionCount=${entry.questionCount}，实际为 ${bank.questions.length}`
        );
      }

      // Validate optional root-level `widgets` dictionary.
      let rootWidgets = null;
      if (bank.widgets !== undefined) {
        if (!isPlainObject(bank.widgets)) {
          errors.push(`${bankLabel}: 根级 widgets 必须是 JSON 对象`);
        } else {
          rootWidgets = bank.widgets;
          for (const [wKey, wVal] of Object.entries(rootWidgets)) {
            validateResolvedWidgetObject(wVal, `${bankLabel} widgets["${wKey}"]`, errors);
          }
        }
      }

      // Check duplicate question IDs, typeCounts consistency, and all embedded eh-widget blocks.
      const seenQids = new Set();
      const dupQids = new Set();
      const actualTypeCounts = {};
      const topicCounts = new Map();

      for (let i = 0; i < bank.questions.length; i++) {
        const q = bank.questions[i];
        if (!isPlainObject(q)) {
          errors.push(`${bankLabel}: 第 ${i + 1} 题不是对象`);
          continue;
        }
        const qid = typeof q.id === 'string' ? q.id.trim() : '';
        if (!qid) {
          errors.push(`${bankLabel}: 第 ${i + 1} 题缺少 id`);
          continue;
        }
        if (seenQids.has(qid)) {
          dupQids.add(qid);
        } else {
          seenQids.add(qid);
        }

        // 题干/题型/答案完整性：空答案填空题在判分层永远判错且锁死下一题
        // （coa-302 三空皆空即此例），构建期必须拦下，不能只靠人工巡检。
        if (typeof q.stem !== 'string' || !q.stem.trim()) {
          errors.push(`${bankLabel}: 题目 ${qid} 缺少题干 stem`);
        }
        // 入库规范化：PDF/zip 文本抽取会把版面换行原样带入题干（行尾空格、
        // "\n \n" 空行拆词、代码逐行空行）。入库前必须接回断行、代码进围栏，
        // 构建期拦下残留，避免拆行距错误再次上线（2026-12-30 JavaWeb 156 题）。
        if (typeof q.stem === 'string' && (/[ \t]\n/.test(q.stem) || /\n[ \t]+\n/.test(q.stem) || /\n{3,}/.test(q.stem))) {
          errors.push(`${bankLabel}: 题目 ${qid} 题干含 PDF 拆行残留（行尾空格/空行拆行），入库前须规范化`);
        }
        if (!VALID_QUESTION_TYPES.has(q.type)) {
          errors.push(`${bankLabel}: 题目 ${qid} 的题型 "${q.type}" 无效`);
        }
        if (q.type === 'fenlu' && !validFenluPayload(bank.subjectId, q)) {
          errors.push(`${bankLabel}: 分录题 ${qid} 须在 JavaWeb 代码块内连续编号，并逐空提供单行答案`);
        }
        validateQuestionAnswer(q, qid, bankLabel, errors);

        // 与 questionFilterType 一致，分录直接复用 shared/fenlu.ts，避免目录与答题时识别不一致。
        const rawType = VALID_QUESTION_TYPES.has(q.type) ? q.type : 'short';
        const qType =
          rawType === 'blank' && typeof q.stem === 'string' && q.stem.includes('【连线匹配】')
            ? 'matching'
            : bank.subjectId==='javaee' && q.tags?.includes('AI补充') ? 'ai-supplement' : isFenluQuestion(bank.subjectId, q) ? 'fenlu' : rawType;
        actualTypeCounts[qType] = (actualTypeCounts[qType] ?? 0) + 1;
        const topic = (q.topic ?? '').trim();
        const pair = JSON.stringify([topic, qType]);
        if (!topicCounts.has(pair)) topicCounts.set(pair, [topic, qType, 0]);
        topicCounts.get(pair)[2]++;

        totalWidgets += scanWidgetsInText(q.stem, rootWidgets, `${bankLabel} 题 ${qid} (stem)`, errors);
        if (isPlainObject(q.answerFormats)) {
          totalWidgets += scanWidgetsInText(
            q.answerFormats.brief,
            rootWidgets,
            `${bankLabel} 题 ${qid} (brief)`,
            errors
          );
          totalWidgets += scanWidgetsInText(
            q.answerFormats.detail,
            rootWidgets,
            `${bankLabel} 题 ${qid} (detail)`,
            errors
          );
          if (Array.isArray(q.answerFormats.points)) {
            q.answerFormats.points.forEach((pt, pIdx) => {
              totalWidgets += scanWidgetsInText(
                pt,
                rootWidgets,
                `${bankLabel} 题 ${qid} (points[${pIdx}])`,
                errors
              );
            });
          }
        }
      }

      if (dupQids.size > 0) {
        errors.push(
          `${bankLabel}: 发现重复题号 (${dupQids.size} 个): ${Array.from(dupQids).slice(0, 10).join(', ')}`
        );
      }

      if (isPlainObject(entry.typeCounts)) {
        for (const [t, declared] of Object.entries(entry.typeCounts)) {
          const actual = actualTypeCounts[t] ?? 0;
          if (actual !== declared) {
            errors.push(
              `${bankLabel}: catalog.json typeCounts.${t}=${declared}，实际为 ${actual}`
            );
          }
        }
        for (const [t, actual] of Object.entries(actualTypeCounts)) {
          const declared = entry.typeCounts[t] ?? 0;
          if (actual > 0 && declared !== actual) {
            errors.push(
              `${bankLabel}: 实际包含 ${actual} 道 ${t} 题，但 catalog.json typeCounts.${t}=${declared}`
            );
          }
        }
      }

      // Validate optional fixed preset papers: referenced questions must exist,
      // appear once per paper, and section scores must sum to the paper total.
      if (bank.presetPapers !== undefined) {
        if (!Array.isArray(bank.presetPapers)) {
          errors.push(`${bankLabel}: presetPapers 必须是数组`);
        } else {
          const seenPaperIds = new Set();
          for (const p of bank.presetPapers) {
            if (!isPlainObject(p)) {
              errors.push(`${bankLabel}: presetPapers 元素必须是对象`);
              continue;
            }
            const pid = typeof p.id === 'string' ? p.id.trim() : '';
            if (!pid || seenPaperIds.has(pid)) {
              errors.push(`${bankLabel}: 预置试卷 ID "${pid}" 为空或重复`);
              continue;
            }
            seenPaperIds.add(pid);
            if (!Array.isArray(p.sections) || p.sections.length === 0) {
              errors.push(`${bankLabel}: 预置试卷 "${pid}" 缺少 sections`);
              continue;
            }
            const seenInPaper = new Set();
            let computedTotal = 0;
            for (const s of p.sections) {
              if (!isPlainObject(s) || !Array.isArray(s.questionIds) || s.questionIds.length === 0) {
                errors.push(`${bankLabel}: 预置试卷 "${pid}" 大题缺少 questionIds`);
                continue;
              }
              const spq = Number(s.scorePerQuestion);
              if (!Number.isFinite(spq) || spq < 0) {
                errors.push(`${bankLabel}: 预置试卷 "${pid}" 大题单题分值无效`);
                continue;
              }
              for (const qid of s.questionIds) {
                if (!seenQids.has(qid)) {
                  errors.push(`${bankLabel}: 预置试卷 "${pid}" 引用了不存在的题目 "${qid}"`);
                } else if (seenInPaper.has(qid)) {
                  errors.push(`${bankLabel}: 预置试卷 "${pid}" 题目 "${qid}" 重复出现`);
                }
                seenInPaper.add(qid);
              }
              computedTotal = Math.round((computedTotal + s.questionIds.length * spq) * 10) / 10;
            }
            if (Math.abs(Number(p.totalScore) - computedTotal) > 0.01) {
              errors.push(
                `${bankLabel}: 预置试卷 "${pid}" totalScore=${p.totalScore} 与大题分值之和 ${computedTotal} 不一致`
              );
            }
          }
        }
      }

      const fullHash = createHash('sha256').update(rawBuf).digest('hex');
      hashes[bankId] = fullHash.slice(0, 8);
      // 清单预计算只收公开静态文件：私有库走 API 序列化，字节口径不同，绝不混用。
      if (!isPrivate) {
        manifestEntries[bankId] = {
          file: entry.file,
          sha256: fullHash,
          bytes: rawBuf.length,
          questionCount: bank.questions.length,
        };
      }
      summaries[bankId] = {
        title: bank.title ?? entry.title,
        questionCount: bank.questions.length,
        hasExamBlueprint: Boolean(bank.examBlueprint?.sections?.length),
        widgetKeys: Object.keys(rootWidgets ?? {}),
        topicCounts: [...topicCounts.values()],
      };
      totalQuestions += bank.questions.length;
    }
  }

  if (errors.length > 0) {
    reportAndExit(errors);
  }

  // Vite 还会发布未注册的 JSON。只列出文件，不擅自纳入书架、题数或版本表。
  const banksDir = path.dirname(CATALOG_PATH);
  for (const name of fs.readdirSync(banksDir).sort()) {
    if (!name.endsWith('.json') || catalogFiles.has(path.join(banksDir, name))) continue;
    const reason = name === 'coa-matching.json' ? '保留旧链接兼容，见 HANDOVER.md' : '请核对用途并更新 HANDOVER.md';
    console.warn('[verify:banks] 目录外静态文件 /banks/' + name + '（' + reason + '）');
  }

  // Emit deterministic TypeScript hash map for direct Worker import.
  const sortedIds = Object.keys(hashes).sort();
  const lines = [
    '// Auto-generated by scripts/verify-and-hash-banks.mjs. Do not edit manually.',
    "import type { BankCatalogSummary } from './types';",
    '',
    'export const STATIC_BANK_HASHES: Readonly<Record<string, string>> = {',
    ...sortedIds.map((id) => `  ${JSON.stringify(id)}: ${JSON.stringify(hashes[id])},`),
    '};',
    '',
    'export const STATIC_BANK_SUMMARIES: Readonly<Record<string, BankCatalogSummary>> = {',
    ...sortedIds.map((id) => `  ${JSON.stringify(id)}: ${JSON.stringify(summaries[id])},`),
    '};',
    '',
    'export interface StaticBankManifestEntry { file: string; sha256: string; bytes: number; questionCount: number }',
    '',
    'export const STATIC_BANK_MANIFEST: Readonly<Record<string, StaticBankManifestEntry>> = {',
    ...Object.keys(manifestEntries).sort().map(
      (id) => `  ${JSON.stringify(id)}: ${JSON.stringify(manifestEntries[id])},`
    ),
    '};',
    '',
  ];
  const nextContent = lines.join('\n');

  fs.mkdirSync(path.dirname(OUTPUT_HASHES_PATH), { recursive: true });
  const prevContent = fs.existsSync(OUTPUT_HASHES_PATH)
    ? fs.readFileSync(OUTPUT_HASHES_PATH, 'utf8')
    : null;
  if (prevContent !== nextContent) {
    if (process.env.EXAM_HUB_CHECK_HASHES === '1') {
      reportAndExit(['题库哈希表与静态内容不一致。请运行 npm run verify:banks 并核对 src/shared/bank-hashes.generated.ts']);
    }
    fs.writeFileSync(OUTPUT_HASHES_PATH, nextContent, 'utf8');
  }

  const hashSummary = sortedIds.map((id) => `${id}=${hashes[id]}`).join(', ');
  console.log(
    `[verify:banks] OK · ${sortedIds.length} banks, ${totalQuestions} questions, ${totalWidgets} eh-widget blocks · hashes: ${hashSummary}`
  );
}

function reportAndExit(errors) {
  console.error(`[verify:banks] FAILED with ${errors.length} error(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

main();
