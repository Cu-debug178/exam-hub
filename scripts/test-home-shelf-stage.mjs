import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

const ROOT = process.cwd();

const FORBIDDEN_STRINGS = [
  'EXAM HUB',
  'VOL.',
  '纸上万象',
  'THE COLLECTION',
  '互动展厅',
  '滚轮 / ← →',
  '左右滑动',
  '试读一题',
  '不计入学习进度',
  'Cloud Computing',
  'Computer Architecture',
  'Enterprise Java',
  'Theory & Practice',
  'Software Testing',
];

function makeSubject(id, name, shortName = name) {
  return {
    id,
    name,
    shortName,
    description: '',
    banks: [
      {
        id: `${id}-main`,
        title: name,
        shortTitle: shortName,
        description: '',
        subjectId: id,
        subjectName: name,
        file: `/banks/${id}-main.json`,
        questionCount: 100,
        order: 1,
      },
    ],
  };
}

function makeStats(total = 120, answered = 36) {
  return {
    total,
    answered,
    correct: Math.min(answered, 30),
    mistakes: Math.max(0, answered - 30),
    mastered: 12,
    pct: total > 0 ? Math.round((answered / total) * 100) : 0,
  };
}

function baseStageProps(subjects, overrides = {}) {
  return {
    subjects,
    getStats: (subject) => makeStats(subject.banks[0]?.questionCount ?? 100, 25),
    pinnedIds: [],
    editingOrder: false,
    isAdmin: false,
    editingSubjectId: null,
    editingName: '',
    renameSaving: false,
    renameError: '',
    initialFocusedId: null,
    onFocusedIdChange: () => {},
    onOpenSubject: () => {},
    onStartRename: () => {},
    onEditingNameChange: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    onContextMenu: () => {},
    onMoveSubject: () => {},
    onTogglePin: () => {},
    ...overrides,
  };
}

function extractSlotSubjectIds(html) {
  return [...html.matchAll(/data-subject-id="([^"]+)"/g)].map((m) => m[1]);
}

let server;
let renderSvelte;

before(async () => {
  server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-home-shelf-stage',
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    plugins: [svelte()],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['node', 'module', 'import', 'default'] } },
  });
  renderSvelte = (await server.ssrLoadModule('svelte/server')).render;
});

after(async () => {
  if (server) await server.close();
});

describe('Home 3D bookshelf static & architecture contracts', () => {
  test('no MPA gallery/index.html exists in repository', () => {
    assert.equal(
      existsSync(resolve(ROOT, 'gallery/index.html')),
      false,
      'gallery/index.html must not exist (no MPA split)'
    );
  });

  test('HomeBookStage.svelte exists and uses Svelte 5 Runes only', () => {
    const stagePath = resolve(ROOT, 'src/client/components/HomeBookStage.svelte');
    assert.equal(existsSync(stagePath), true, 'HomeBookStage.svelte must exist');
    const source = readFileSync(stagePath, 'utf8');

    assert.match(source, /\$props\s*\(/);
    assert.match(source, /\$state(?:\s*<[^>]+>)?\s*\(/);
    assert.match(source, /\$derived(?:\.by)?\s*\(/);
    assert.match(source, /\$effect\s*\(/);

    assert.doesNotMatch(source, /\bexport\s+let\b/);
    assert.doesNotMatch(source, /\$:/);
    assert.doesNotMatch(source, /createEventDispatcher/);
  });

  test('zero forbidden filler strings in HomeBookStage, SubjectBookArt, and Home', () => {
    const targets = [
      'src/client/components/HomeBookStage.svelte',
      'src/client/components/SubjectBookArt.svelte',
      'src/client/pages/Home.svelte',
    ];
    for (const relPath of targets) {
      const absPath = resolve(ROOT, relPath);
      assert.equal(existsSync(absPath), true, `${relPath} must exist`);
      const source = readFileSync(absPath, 'utf8');
      for (const word of FORBIDDEN_STRINGS) {
        assert.equal(
          source.includes(word),
          false,
          `forbidden string "${word}" found in ${relPath}`
        );
      }
    }
  });

  test('HomeBookStage avoids window onclickcapture and guards pointer drag against rename inputs', () => {
    const stagePath = resolve(ROOT, 'src/client/components/HomeBookStage.svelte');
    assert.equal(existsSync(stagePath), true, 'HomeBookStage.svelte must exist');
    const source = readFileSync(stagePath, 'utf8');

    // No global window onclickcapture listener
    assert.doesNotMatch(source, /onclickcapture/i);
    assert.doesNotMatch(
      source,
      /window\.addEventListener\s*\(\s*['"]click['"][^)]*true/
    );

    // Guards drag when inline rename is active or target is inside input/textarea
    assert.match(source, /editingSubjectId\s*!==\s*null/);
    assert.match(source, /closest\s*\(\s*['"][^'"]*input[^'"]*textarea[^'"]*['"]\s*\)/i);
  });

  test('app.css exempts .book-stage-nav-btn in squircle round block and defines e-ink/a11y parity', () => {
    const cssPath = resolve(ROOT, 'src/client/app.css');
    const css = readFileSync(cssPath, 'utf8');

    const squircleIdx = css.indexOf('@supports (corner-shape: squircle)');
    assert.notEqual(squircleIdx, -1, 'app.css must contain @supports (corner-shape: squircle)');
    const squircleEnd = css.indexOf('html[data-eink="on"] :where(*)', squircleIdx);
    const squircleBlock = css.slice(squircleIdx, squircleEnd > squircleIdx ? squircleEnd + 100 : squircleIdx + 1600);
    assert.ok(
      squircleBlock.includes('.book-stage-nav-btn'),
      '.book-stage-nav-btn must be in the @supports (corner-shape: squircle) round exemption list'
    );

    // Do not scatter per-component corner-shape declarations for book-stage outside the single @supports block
    const cssWithoutSquircle = css.slice(0, squircleIdx) + css.slice(squircleIdx + squircleBlock.length);
    assert.doesNotMatch(cssWithoutSquircle, /\.book-stage[^{]*\{[^}]*corner-shape\s*:/);

    // Perspective must live directly on .book-stage-slot (parent of .book-stage-hardback)
    // so opacity / will-change on .book-stage-slot never flatten ancestor perspective.
    assert.match(css, /\.book-stage-slot\s*\{[^}]*perspective:\s*\d+px/);

    // E-ink parity for .book-stage (including flattening perspective on .book-stage-slot)
    assert.match(css, /html\[data-eink="on"\][^\n{]*\.book-stage/);
    assert.match(css, /html\[data-eink="on"\]\s*\.book-stage-slot\s*\{[^}]*perspective:\s*none/);

    // Reduced-motion and forced-colors parity
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.book-stage/);
    assert.match(css, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.book-stage/);
  });

  test('Home.svelte integrates HomeBookStage and 3D 书架 / 网格 segmented toggle', () => {
    const homePath = resolve(ROOT, 'src/client/pages/Home.svelte');
    const source = readFileSync(homePath, 'utf8');

    assert.match(source, /import\s+HomeBookStage\s+from\s+['"]\.\.\/components\/HomeBookStage\.svelte['"]/);
    assert.ok(source.includes('<HomeBookStage'), 'Home.svelte must render <HomeBookStage');
    assert.ok(source.includes('3D 书架'), 'Home.svelte must include "3D 书架" toggle label');
    assert.ok(source.includes('网格'), 'Home.svelte must include "网格" toggle label');
    assert.ok(source.includes('eh-seg-pill'), 'Home.svelte must use .eh-seg-pill segmented toggle');
    assert.ok(source.includes('resolveShelfViewMode'), 'Home.svelte must resolve shelfViewMode via resolveShelfViewMode');
    assert.ok(source.includes('lastFocusedSubjectId'), 'Home.svelte must preserve lastFocusedSubjectId in module scope');
    assert.equal(source.includes('/gallery/'), false, 'Home.svelte must not link to /gallery/');
  });

  test('SettingsModal.svelte exposes 书架视图 toggle and resets shelfViewMode to undefined', () => {
    const modalPath = resolve(ROOT, 'src/client/components/SettingsModal.svelte');
    const source = readFileSync(modalPath, 'utf8');

    const shelfIdx = source.indexOf("activeSection === 'shelf'");
    assert.notEqual(shelfIdx, -1, 'SettingsModal.svelte must have shelf section');
    const nextSectionIdx = source.indexOf("activeSection === 'practice'", shelfIdx);
    const shelfSlice = source.slice(shelfIdx, nextSectionIdx > shelfIdx ? nextSectionIdx : shelfIdx + 2500);

    assert.ok(shelfSlice.includes('书架视图'), 'shelf settings must include 书架视图 label');
    assert.ok(shelfSlice.includes('3D 书架'), 'shelf settings must include 3D 书架 option');
    assert.ok(shelfSlice.includes('网格'), 'shelf settings must include 网格 option');
    assert.match(shelfSlice, /shelfViewMode\s*:\s*undefined/);
  });
});

describe('HomeBookStage.svelte live Svelte 5 SSR rendering', () => {
  const MAOGAI_TITLE = '毛泽东思想和中国特色社会主义理论体系概论';

  async function loadHomeBookStage() {
    const mod = await server.ssrLoadModule('/src/client/components/HomeBookStage.svelte');
    return mod.default;
  }

  test('renders 1 subject centered without nav arrows or index pills', async () => {
    const HomeBookStage = await loadHomeBookStage();
    const subjects = [makeSubject('sqt', '软件测试', '软件测试')];
    const { body } = renderSvelte(HomeBookStage, {
      props: baseStageProps(subjects, { pinnedIds: ['sqt'] }),
    });

    const slotIds = extractSlotSubjectIds(body);
    assert.deepEqual(slotIds, ['sqt']);
    assert.equal(body.includes('book-stage-nav-btn'), false, 'nav arrows hidden for 1 subject');
    assert.equal(body.includes('book-stage-index'), false, 'index pills hidden for 1 subject');
    assert.ok(body.includes('软件测试'));
    assert.ok(body.includes('100 题'));
    assert.ok(body.includes('置顶'));
    assert.ok(body.includes('data-emblem="sqt"'));
    assert.ok(body.includes('class="eh-progress"'));

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `SSR output must not contain "${word}"`);
    }
  });

  test('renders 3 subjects in bounded non-duplicating mode including 20-char MaoGai title', async () => {
    const HomeBookStage = await loadHomeBookStage();
    const subjects = [
      makeSubject('maogai', MAOGAI_TITLE, '毛概'),
      makeSubject('sqt', '软件测试', '软件测试'),
      makeSubject('coa', '计算机组成原理', '计组'),
    ];
    const { body } = renderSvelte(HomeBookStage, {
      props: baseStageProps(subjects),
    });

    const slotIds = extractSlotSubjectIds(body);
    assert.equal(slotIds.length, 3);
    assert.equal(new Set(slotIds).size, 3, 'bounded stage must never duplicate subjects');
    assert.deepEqual(slotIds, ['maogai', 'sqt', 'coa']);

    // Long 20-char CJK title rendered verbatim with long-title adaptive class
    assert.ok(body.includes(MAOGAI_TITLE));
    assert.ok(body.includes('is-long'), '20-char title should receive adaptive long-title class');
    assert.ok(body.includes('data-emblem="maogai"'));

    // Bounded nav buttons present and prev button disabled at start index 0
    const navBtns = body.match(/class="book-stage-nav-btn"/g) ?? [];
    assert.equal(navBtns.length, 2);
    assert.match(body, /aria-label="上一本"[^>]*disabled/);

    // Compact index pills use shortName
    assert.ok(body.includes('book-stage-index'));
    assert.ok(body.includes('>毛概<') || body.includes('毛概'));
    assert.ok(body.includes('计组'));

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `SSR output must not contain "${word}"`);
    }
  });

  test('renders 5 subjects in looping circular mode with 5 unique slots, edit row, and inline rename', async () => {
    const HomeBookStage = await loadHomeBookStage();
    const subjects = [
      makeSubject('sqt', '软件测试', '软件测试'),
      makeSubject('coa', '计算机组成原理', '计组'),
      makeSubject('javaee', 'JavaEE 应用开发', 'JavaEE'),
      makeSubject('maogai', MAOGAI_TITLE, '毛概'),
      makeSubject('dip', '数字图像处理', '数图'),
    ];

    const { body } = renderSvelte(HomeBookStage, {
      props: baseStageProps(subjects, {
        initialFocusedId: 'maogai',
        editingOrder: true,
        pinnedIds: ['maogai'],
      }),
    });

    const slotIds = extractSlotSubjectIds(body);
    assert.equal(slotIds.length, 5);
    assert.equal(new Set(slotIds).size, 5, '5-subject looping stage must render 5 unique slots');
    // Center offset 0 should be maogai because initialFocusedId='maogai'
    assert.match(body, /data-subject-id="maogai"[^>]*data-offset="0"|data-offset="0"[^>]*data-subject-id="maogai"/);

    // Looping mode: neither prev nor next arrow is disabled
    assert.doesNotMatch(body, /aria-label="上一本"[^>]*disabled/);
    assert.doesNotMatch(body, /aria-label="下一本"[^>]*disabled/);

    // Edit order row rendered for active subject
    assert.ok(body.includes('shelf-edit-row'));
    assert.ok(body.includes('已置顶'));

    // Deterministic fallback emblem for unknown subject id 'dip'
    assert.match(body, /data-emblem="geo-(?:rings|lattice|prism)"/);

    // Inline rename input renders when editingSubjectId matches active subject
    const { body: renameBody } = renderSvelte(HomeBookStage, {
      props: baseStageProps(subjects, {
        initialFocusedId: 'sqt',
        isAdmin: true,
        editingSubjectId: 'sqt',
        editingName: '软件测试（新版）',
      }),
    });
    assert.ok(renameBody.includes('class="book-cover-rename"'));
    assert.ok(renameBody.includes('软件测试（新版）'));

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `SSR output must not contain "${word}"`);
    }
  });
});
