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
  'Vol.',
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
  'LaunchArt',
];

function makeSubject(id, name, shortName = name, questionCount = 100) {
  return {
    id,
    name,
    shortName,
    description: '',
    banks: [
      {
        id: `${id}-main`,
        title: name,
        file: `/banks/${id}-main.json`,
        questionCount,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: Math.max(1, questionCount - 20), short: 20 },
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

function baseShelfProps(subjects, overrides = {}) {
  return {
    viewMode: 'carousel',
    subjects,
    getStats: (subject) => makeStats(subject.banks[0]?.questionCount ?? 100, 25),
    getResumeAnchor: () => null,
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
    onStartPractice: () => {},
    onStartTypePractice: () => {},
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

function extractBookIds(html) {
  return [...html.matchAll(/data-book-id="([^"]+)"/g)].map((m) => m[1]);
}

function assertSvelte5RunesOnly(source, relPath) {
  assert.match(source, /\$props\s*\(/, `${relPath} must use $props()`);
  assert.doesNotMatch(source, /\bexport\s+let\b/, `${relPath} must not use Svelte 4 export let`);
  assert.doesNotMatch(source, /\$:/, `${relPath} must not use Svelte 4 $:`);
  assert.doesNotMatch(
    source,
    /createEventDispatcher/,
    `${relPath} must not use createEventDispatcher`
  );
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
    plugins: [
      svelte(),
      {
        name: 'test-durable-object',
        resolveId(id) {
          if (id === 'cloudflare:workers') return 'virtual:durable-object';
        },
        load(id) {
          if (id === 'virtual:durable-object') {
            return 'export class DurableObject { constructor(ctx) { this.ctx = ctx; } }';
          }
        },
      },
    ],
    assetsInclude: ['**/*.sql'],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['node', 'module', 'import', 'default'] } },
  });
  renderSvelte = (await server.ssrLoadModule('svelte/server')).render;
});

after(async () => {
  if (server) await server.close();
});

describe('Home 3-layout codex bookshelf static & architecture contracts', () => {
  test('no MPA gallery/index.html and obsolete stage components are removed', () => {
    assert.equal(
      existsSync(resolve(ROOT, 'gallery/index.html')),
      false,
      'gallery/index.html must not exist (no MPA split)'
    );
    assert.equal(
      existsSync(resolve(ROOT, 'src/client/components/HomeBookStage.svelte')),
      false,
      'obsolete HomeBookStage.svelte must be deleted'
    );
    assert.equal(
      existsSync(resolve(ROOT, 'src/client/components/SubjectBookArt.svelte')),
      false,
      'obsolete SubjectBookArt.svelte must be deleted'
    );
  });

  test('HomeBookshelf, BookSpread, BookCover, BookPlate, Home, and SettingsModal use Svelte 5 Runes only', () => {
    const targets = [
      'src/client/components/HomeBookshelf.svelte',
      'src/client/components/BookSpread.svelte',
      'src/client/components/BookCover.svelte',
      'src/client/components/BookPlate.svelte',
      'src/client/pages/Home.svelte',
      'src/client/components/SettingsModal.svelte',
    ];
    for (const relPath of targets) {
      const absPath = resolve(ROOT, relPath);
      assert.equal(existsSync(absPath), true, `${relPath} must exist`);
      assertSvelte5RunesOnly(readFileSync(absPath, 'utf8'), relPath);
    }
  });

  test('zero forbidden filler strings in bookshelf components and Home.svelte', () => {
    const targets = [
      'src/client/components/HomeBookshelf.svelte',
      'src/client/components/BookSpread.svelte',
      'src/client/components/BookCover.svelte',
      'src/client/components/BookPlate.svelte',
      'src/client/pages/Home.svelte',
    ];
    for (const relPath of targets) {
      const source = readFileSync(resolve(ROOT, relPath), 'utf8');
      for (const word of FORBIDDEN_STRINGS) {
        assert.equal(
          source.includes(word),
          false,
          `forbidden string "${word}" found in ${relPath}`
        );
      }
    }
  });

  test('HomeBookshelf avoids window onclickcapture and guards drag against rename inputs', () => {
    const source = readFileSync(
      resolve(ROOT, 'src/client/components/HomeBookshelf.svelte'),
      'utf8'
    );
    assert.doesNotMatch(source, /onclickcapture/i);
    assert.doesNotMatch(
      source,
      /window\.addEventListener\s*\(\s*['"]click['"][^)]*true/
    );
    assert.match(source, /editingSubjectId\s*!==\s*null/);
    assert.match(source, /closest\s*\(\s*['"][^'"]*input[^'"]*textarea[^'"]*['"]\s*\)/i);
  });

  test('app.css removes obsolete .book-stage* rules while preserving shared shelf/option rules', () => {
    const css = readFileSync(resolve(ROOT, 'src/client/app.css'), 'utf8');

    assert.equal(css.includes('book-stage'), false, 'app.css must not retain obsolete .book-stage* rules');
    assert.ok(css.includes('.home-shelf-head'), 'app.css must keep .home-shelf-head');
    assert.ok(css.includes('.home-view-switch'), 'app.css must keep .home-view-switch');
    assert.ok(css.includes('.bookshelf-grid'), 'app.css must keep .bookshelf-grid for SubjectSpace/LocalShelf');
    assert.ok(css.includes('.opt-item.opt-correct'), 'app.css must keep .opt-item option styles intact');
    assert.ok(css.includes('.opt-item.opt-wrong'), 'app.css must keep .opt-item.opt-wrong intact');
    assert.ok(css.includes('.opt-item.opt-missed'), 'app.css must keep .opt-item.opt-missed intact');

    const squircleIdx = css.indexOf('@supports (corner-shape: squircle)');
    assert.notEqual(squircleIdx, -1, 'app.css must contain @supports (corner-shape: squircle)');
    const squircleEnd = css.indexOf('html[data-eink="on"] :where(*)', squircleIdx);
    const squircleBlock = css.slice(
      squircleIdx,
      squircleEnd > squircleIdx ? squircleEnd + 100 : squircleIdx + 1600
    );
    assert.equal(
      squircleBlock.includes('.book-stage-nav-btn'),
      false,
      '.book-stage-nav-btn must be removed from app.css squircle exemption list'
    );
  });

  test('DESIGN.md documents 3-layout codex bookshelf, stats spread, and bookshelf.css', () => {
    const design = readFileSync(resolve(ROOT, 'DESIGN.md'), 'utf8');
    assert.ok(design.includes('3D 展台'));
    assert.ok(design.includes('书脊书架'));
    assert.ok(design.includes('桌案叠放'));
    assert.ok(design.includes('BookSpread.svelte'));
    assert.ok(design.includes('bookshelf.css'));
    assert.equal(design.includes('HomeBookStage.svelte'), false);
    assert.equal(design.includes('SubjectBookArt.svelte'), false);
    assert.equal(design.includes('.book-stage-nav-btn'), false);
  });

  test('Home.svelte wires HomeBookshelf, 3-way view switch, dual-weight visits, and resume anchor', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/pages/Home.svelte'), 'utf8');

    assert.match(source, /import\s+HomeBookshelf\s+from\s+['"]\.\.\/components\/HomeBookshelf\.svelte['"]/);
    assert.ok(source.includes('<HomeBookshelf'), 'Home.svelte must render <HomeBookshelf');
    assert.equal(source.includes('HomeBookStage'), false, 'Home.svelte must not reference HomeBookStage');
    assert.equal(source.includes('/gallery/'), false, 'Home.svelte must not link to /gallery/');

    // 3-way segmented view switcher labels & modes
    assert.ok(source.includes('3D 展台'), 'Home.svelte must include 3D 展台');
    assert.ok(source.includes('书脊书架'), 'Home.svelte must include 书脊书架');
    assert.ok(source.includes('桌案叠放'), 'Home.svelte must include 桌案叠放');
    assert.ok(source.includes("'carousel'"));
    assert.ok(source.includes("'spines'"));
    assert.ok(source.includes("'stack'"));
    assert.ok(source.includes('eh-seg-pill'));
    assert.ok(source.includes('refreshSegmentedControls'));
    assert.ok(source.includes('resolveShelfViewMode'));

    // Dual-weight dynamic sorting wiring
    assert.ok(source.includes('readSubjectVisits'));
    assert.ok(source.includes('recordSubjectVisit'));
    assert.match(source, /visitMap\s*=\s*\$state\s*\(/);
    assert.match(source, /lastVisitedAt\s*:\s*visitMap/);

    // Resume anchor, direct practice callbacks, LocalShelf, footer, and focus restoration
    assert.ok(source.includes('getResumeAnchor'));
    assert.ok(source.includes('lastExamId'));
    assert.ok(source.includes('onStartPractice'));
    assert.ok(source.includes('onStartTypePractice'));
    assert.ok(source.includes('<LocalShelf'));
    assert.ok(source.includes('eh-subtle-footer'));
    assert.ok(source.includes('lastFocusedSubjectId'));
  });

  test('App.svelte wires Home practice callbacks, catalog subjectId fallback, and openSubject visit tracking', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/App.svelte'), 'utf8');

    assert.match(source, /import\s+\{[^}]*recordSubjectVisit[^}]*\}\s+from\s+['"]\.\/lib\/shelf-order['"]/);
    assert.match(
      source,
      /async\s+function\s+openSubject\s*\([\s\S]*?recordSubjectVisit\s*\(\s*subjectId\s*\)/
    );
    assert.match(
      source,
      /function\s+handleOpenTypeBook\s*\([\s\S]*?activeSubjectId\s*\?\?\s*findSubjectForBank\s*\(\s*bankId\s*,\s*catalog\s*\)\?\.id\s*\?\?\s*null/
    );

    const homeMountIdx = source.indexOf('<Home');
    assert.notEqual(homeMountIdx, -1, 'App.svelte must mount <Home');
    const homeMountEnd = source.indexOf('/>', homeMountIdx);
    const homeMount = source.slice(homeMountIdx, homeMountEnd + 2);
    assert.ok(homeMount.includes('onStartPractice='), '<Home> must receive onStartPractice');
    assert.ok(homeMount.includes('onStartTypePractice='), '<Home> must receive onStartTypePractice');
    assert.ok(homeMount.includes('findSubjectForBank(bankId, catalog)'), '<Home> onStartPractice must resolve subjectId');
  });

  test('SettingsModal.svelte exposes 3-way 书架视图, 动态权重 label, and shelfViewMode reset', () => {
    const source = readFileSync(
      resolve(ROOT, 'src/client/components/SettingsModal.svelte'),
      'utf8'
    );

    const shelfIdx = source.indexOf("activeSection === 'shelf'");
    assert.notEqual(shelfIdx, -1, 'SettingsModal.svelte must have shelf section');
    const nextSectionIdx = source.indexOf("activeSection === 'practice'", shelfIdx);
    const shelfSlice = source.slice(
      shelfIdx,
      nextSectionIdx > shelfIdx ? nextSectionIdx : shelfIdx + 2800
    );

    assert.ok(shelfSlice.includes('书架视图'), 'shelf settings must include 书架视图 label');
    assert.ok(shelfSlice.includes('3D 展台'), 'shelf settings must include 3D 展台 option');
    assert.ok(shelfSlice.includes('书脊书架'), 'shelf settings must include 书脊书架 option');
    assert.ok(shelfSlice.includes('桌案叠放'), 'shelf settings must include 桌案叠放 option');
    assert.ok(shelfSlice.includes("'carousel'"));
    assert.ok(shelfSlice.includes("'spines'"));
    assert.ok(shelfSlice.includes("'stack'"));
    assert.ok(shelfSlice.includes('动态权重'), 'shelf sort first option must be 动态权重');
    assert.ok(
      shelfSlice.includes('title="按科目加入时间与最近访问双权重动态排序"'),
      '动态权重 button must have concise explanatory title'
    );
    assert.equal(shelfSlice.includes('最近刷题'), false, 'old 最近刷题 label must be replaced');
    assert.match(shelfSlice, /shelfViewMode\s*:\s*undefined/);
  });

  test('preserves CRLF line endings (bareLF=0) across all Wave 2 owned files', () => {
    const files = [
      'src/client/pages/Home.svelte',
      'src/client/App.svelte',
      'src/client/components/SettingsModal.svelte',
      'src/client/app.css',
      'DESIGN.md',
      'scripts/test-home-shelf-stage.mjs',
      'scripts/test-book-stage.mjs',
    ];
    for (const rel of files) {
      const raw = readFileSync(resolve(ROOT, rel), 'utf8');
      const bareLf = raw.replace(/\r\n/g, '').includes('\n');
      assert.equal(bareLf, false, `${rel} must use CRLF line endings (bareLF=0)`);
    }
  });
});

describe('HomeBookshelf.svelte & Home.svelte live Svelte 5 SSR rendering', () => {
  const MAOGAI_TITLE = '毛泽东思想和中国特色社会主义理论体系概论';

  async function loadHomeBookshelf() {
    const mod = await server.ssrLoadModule('/src/client/components/HomeBookshelf.svelte');
    return mod.default;
  }

  async function loadHomePage() {
    const mod = await server.ssrLoadModule('/src/client/pages/Home.svelte');
    return mod.default;
  }

  test('HomeBookshelf renders 1 subject in carousel without nav arrows or index pills', async () => {
    const HomeBookshelf = await loadHomeBookshelf();
    const subjects = [makeSubject('sqt', '软件测试', '软件测试')];
    const { body } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, { pinnedIds: ['sqt'] }),
    });

    assert.deepEqual(extractBookIds(body), ['sqt']);
    assert.equal(body.includes('bk-nav-btn'), false, 'nav arrows hidden for 1 subject');
    assert.equal(body.includes('bk-index-nav'), false, 'index pills hidden for 1 subject');
    assert.ok(body.includes('软件测试'));
    assert.ok(body.includes('100 题'));
    assert.ok(body.includes('置顶'));
    assert.ok(body.includes('开始刷题'));
    assert.ok(body.includes('data-plate="sqt"'));
    assert.ok(body.includes('class="eh-progress"'));

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `SSR output must not contain "${word}"`);
    }
  });

  test('HomeBookshelf renders 3 subjects in bounded carousel with MaoGai long title and resume CTA', async () => {
    const HomeBookshelf = await loadHomeBookshelf();
    const subjects = [
      makeSubject('maogai', MAOGAI_TITLE, '毛概', 486),
      makeSubject('sqt', '软件测试', '软件测试', 489),
      makeSubject('coa', '计算机组成原理', '计组', 656),
    ];
    const { body } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, {
        getResumeAnchor: (s) =>
          s.id === 'maogai' ? { examId: 'maogai-main', mode: 'practice', qid: 'q1' } : null,
      }),
    });

    const ids = extractBookIds(body);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3, 'bounded carousel must never duplicate subjects');
    assert.deepEqual(ids, ['maogai', 'sqt', 'coa']);

    assert.ok(body.includes(MAOGAI_TITLE));
    assert.ok(body.includes('is-long'), '20-char title should receive adaptive long-title class');
    assert.ok(body.includes('data-plate="maogai"'));
    assert.ok(body.includes('继续刷题'));

    const navBtns = body.match(/class="bk-nav-btn"/g) ?? [];
    assert.equal(navBtns.length, 2);
    assert.match(body, /aria-label="上一本"[^>]*disabled/);

    assert.ok(body.includes('bk-index-nav'));
    assert.ok(body.includes('毛概'));
    assert.ok(body.includes('计组'));

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `SSR output must not contain "${word}"`);
    }
  });

  test('HomeBookshelf renders 5 subjects in looping carousel, spines, and stack modes', async () => {
    const HomeBookshelf = await loadHomeBookshelf();
    const subjects = [
      makeSubject('sqt', '软件测试', '软件测试', 489),
      makeSubject('coa', '计算机组成原理', '计组', 656),
      makeSubject('javaee', 'JavaEE 应用开发', 'JavaEE', 482),
      makeSubject('maogai', MAOGAI_TITLE, '毛概', 486),
      makeSubject('dip', '数字图像处理', '数图', 180),
    ];

    const { body: carouselBody } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, {
        viewMode: 'carousel',
        initialFocusedId: 'maogai',
        editingOrder: true,
        pinnedIds: ['maogai'],
      }),
    });

    const slotIds = extractBookIds(carouselBody);
    assert.equal(slotIds.length, 5);
    assert.equal(new Set(slotIds).size, 5, '5-subject looping stage must render 5 unique slots');
    assert.match(
      carouselBody,
      /data-slot="0"[^>]*data-book-id="maogai"|data-book-id="maogai"[^>]*data-slot="0"/
    );
    assert.doesNotMatch(carouselBody, /aria-label="上一本"[^>]*disabled/);
    assert.doesNotMatch(carouselBody, /aria-label="下一本"[^>]*disabled/);
    assert.ok(carouselBody.includes('shelf-edit-row'));
    assert.ok(carouselBody.includes('已置顶'));
    assert.match(carouselBody, /data-plate="(?:arch|prism|fan)"/);

    // Inline rename in carousel
    const { body: renameBody } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, {
        viewMode: 'carousel',
        initialFocusedId: 'sqt',
        isAdmin: true,
        editingSubjectId: 'sqt',
        editingName: '软件测试（新版）',
      }),
    });
    assert.ok(renameBody.includes('bk-cover-rename'));
    assert.ok(renameBody.includes('软件测试（新版）'));

    // Spines view
    const { body: spinesBody } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, {
        viewMode: 'spines',
        pinnedIds: ['sqt'],
        editingOrder: true,
      }),
    });
    assert.ok(spinesBody.includes('bk-spines-view'));
    assert.ok(spinesBody.includes('bk-spine-book'));
    assert.ok(spinesBody.includes('bk-spine-readout'));
    assert.ok(spinesBody.includes('bk-spine-pin-dot'));
    assert.ok(spinesBody.includes('shelf-edit-row'));
    assert.deepEqual(extractBookIds(spinesBody), ['sqt', 'coa', 'javaee', 'maogai', 'dip']);

    // Stack view
    const { body: stackBody } = renderSvelte(HomeBookshelf, {
      props: baseShelfProps(subjects, {
        viewMode: 'stack',
        pinnedIds: ['coa'],
        editingOrder: true,
      }),
    });
    assert.ok(stackBody.includes('bk-stack-view'));
    assert.ok(stackBody.includes('bk-stack-deck'));
    assert.ok(stackBody.includes('bk-stack-card'));
    assert.ok(stackBody.includes('bk-stack-plate'));
    assert.ok(stackBody.includes('bk-stack-pin'));
    assert.ok(stackBody.includes('bk-stack-edit-row'));
    assert.deepEqual(extractBookIds(stackBody), ['sqt', 'coa', 'javaee', 'maogai', 'dip']);

    for (const rendered of [carouselBody, spinesBody, stackBody]) {
      for (const word of FORBIDDEN_STRINGS) {
        assert.equal(rendered.includes(word), false, `SSR output must not contain "${word}"`);
      }
    }
  });

  test('Home.svelte live SSR renders 3-way view switch, HomeBookshelf, LocalShelf, and footer', async () => {
    const Home = await loadHomePage();
    const catalog = {
      version: 1,
      subjects: [
        makeSubject('sqt', '软件测试', '软件测试', 489),
        makeSubject('coa', '计算机组成原理', '计组', 656),
        makeSubject('maogai', MAOGAI_TITLE, '毛概', 486),
      ],
    };

    const { body } = renderSvelte(Home, {
      props: {
        catalog,
        catalogLoading: false,
        catalogError: null,
        onRetryCatalog: () => {},
        onOpenSubject: () => {},
        onStartPractice: () => {},
        onStartTypePractice: () => {},
      },
    });

    assert.ok(body.includes('home-shelf-head'));
    assert.ok(body.includes('home-view-switch'));
    assert.ok(body.includes('3D 展台'));
    assert.ok(body.includes('书脊书架'));
    assert.ok(body.includes('桌案叠放'));
    assert.ok(body.includes('bk-shelf'));
    assert.ok(body.includes('bk-rail'));
    assert.ok(body.includes('eh-subtle-footer'));
    assert.equal(body.includes('book-stage'), false);

    for (const word of FORBIDDEN_STRINGS) {
      assert.equal(body.includes(word), false, `Home SSR output must not contain "${word}"`);
    }

    // Loading skeleton & error states render cleanly
    const { body: loadingBody } = renderSvelte(Home, {
      props: {
        catalog: null,
        catalogLoading: true,
        catalogError: null,
        onRetryCatalog: () => {},
        onOpenSubject: () => {},
        onStartPractice: () => {},
        onStartTypePractice: () => {},
      },
    });
    assert.ok(loadingBody.includes('bookshelf-grid'));
    assert.ok(loadingBody.includes('正在加载书架'));

    const { body: errorBody } = renderSvelte(Home, {
      props: {
        catalog: null,
        catalogLoading: false,
        catalogError: '目录暂时不可用',
        onRetryCatalog: () => {},
        onOpenSubject: () => {},
        onStartPractice: () => {},
        onStartTypePractice: () => {},
      },
    });
    assert.ok(errorBody.includes('书架加载失败'));
    assert.ok(errorBody.includes('目录暂时不可用'));
  });
});
