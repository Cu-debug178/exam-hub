<script lang="ts" module>
  import type { Question } from '../../../shared/types';
  import type { AdminQuickEditTarget } from '../../lib/admin-quick-edit';

  export interface AdminQuickEditDialogProps {
    target: AdminQuickEditTarget | null;
    onClose: () => void;
    onSubjectUpdated?: (subjectId: string, name: string) => void;
    onBankUpdated?: (bankId: string) => void;
    onQuestionUpdated?: (bankId: string, updated: Question) => void;
    onAnnouncementUpdated?: () => void;
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import { fenluBlankNumbers, validFenluPayload } from '../../../shared/fenlu';
  import { correctOptionKeys, normalizeJudgeQuestion } from '../../../shared/judge';
  import { normalizeOptionKey } from '../../../shared/option-mapping';
  import type {
    AdminBankBaseVersion,
    AdminGlobalConfig,
    AnnouncementKind,
    AnnouncementLevel,
    AnnouncementRecord,
    ExamBank,
    QuestionType,
  } from '../../../shared/types';
  import {
    fetchAdminAnnouncements,
    fetchAdminBankDetail,
    fetchAdminCatalog,
    saveAdminConfig,
    updateAdminAnnouncement,
    updateAdminQuestion,
    uploadAdminBank,
    type AdminAnnouncementPayload,
    type AdminCatalogSubjectItem,
  } from '../../lib/admin-api';
  import {
    invalidateBankCache,
    QUESTION_TYPE_FULL_LABELS,
    QUESTION_TYPE_RAW_ORDER,
  } from '../../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import VersionConflictDialog from './VersionConflictDialog.svelte';

  interface Props {
    target: AdminQuickEditTarget | null;
    onClose: () => void;
    onSubjectUpdated?: (subjectId: string, name: string) => void;
    onBankUpdated?: (bankId: string) => void;
    onQuestionUpdated?: (bankId: string, updated: Question) => void;
    onAnnouncementUpdated?: () => void;
  }

  let {
    target,
    onClose,
    onSubjectUpdated,
    onBankUpdated,
    onQuestionUpdated,
    onAnnouncementUpdated,
  }: Props = $props();

  const LEVEL_OPTIONS: Array<{ value: AnnouncementLevel; label: string }> = [
    { value: 'info', label: '常规通知' },
    { value: 'success', label: '更新上新' },
    { value: 'warning', label: '考前提醒' },
    { value: 'urgent', label: '紧急更正' },
  ];

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let conflictDialog: VersionConflictDialog;

  // Keep a closing snapshot so dialog body does not vanish during exit animation.
  let displayedTarget = $state<AdminQuickEditTarget | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let saving = $state(false);
  let formErrors = $state<Record<string, string>>({});
  let loadSeq = 0;

  // --- Subject state ---
  let subjectConfigVersion = 0;
  let subjectBaseConfig = $state<AdminGlobalConfig | null>(null);
  let subjectOriginalName = $state('');
  let subjectNameDraft = $state('');
  let subjectInputEl = $state<HTMLInputElement | null>(null);

  // --- Bank state ---
  let bankBaseVersion: AdminBankBaseVersion = 0;
  let loadedBank = $state<ExamBank | null>(null);
  let bankTitleDraft = $state('');
  let bankDescriptionDraft = $state('');
  let bankTitleInputEl = $state<HTMLInputElement | null>(null);

  // --- Question state ---
  let qOriginal = $state<Question | null>(null);
  let qType = $state<QuestionType>('single');
  let qTopic = $state('');
  let qExamTag = $state('');
  let qSource = $state('');
  let qTagsText = $state('');
  let qStem = $state('');
  let qOptions = $state<Array<{ key: string; text: string }>>([]);
  let qCorrectAnswer = $state('');
  let qPointsText = $state('');
  let qBrief = $state('');
  let qDetail = $state('');
  let bankTopics = $state<string[]>([]);
  let bankExamTags = $state<string[]>([]);

  let qTopicInputEl = $state<HTMLInputElement | null>(null);
  let qStemInputEl = $state<HTMLTextAreaElement | null>(null);
  let qAnswerInputEl = $state<HTMLTextAreaElement | HTMLInputElement | null>(null);
  let qDetailInputEl = $state<HTMLTextAreaElement | null>(null);

  // --- Announcement state ---
  let annOriginal = $state<AnnouncementRecord | null>(null);
  let annSubjects = $state<AdminCatalogSubjectItem[]>([]);
  let annTitle = $state('');
  let annContent = $state('');
  let annLevel = $state<AnnouncementLevel>('info');
  let annKind = $state<AnnouncementKind>('banner');
  let annScope = $state('all');
  let annActionLabel = $state('');
  let annActionUrl = $state('');
  let annDismissible = $state(true);
  let annEnabled = $state(true);
  let annPinned = $state(false);
  let annRepush = $state(false);
  let annTitleInputEl = $state<HTMLInputElement | null>(null);

  let allowedQuestionTypes = $derived.by<QuestionType[]>(() => {
    const isJavaee = loadedBank?.subjectId === 'javaee';
    // 严格保留 fenlu：JavaWeb 科目或原题本身为 fenlu 时始终允许选择，永不降级简答。
    return QUESTION_TYPE_RAW_ORDER.filter(
      (t) => t !== 'fenlu' || isJavaee || qOriginal?.type === 'fenlu' || qType === 'fenlu'
    );
  });

  let fenluLiveStats = $derived.by(() => {
    if (qType !== 'fenlu') return null;
    const blanks = fenluBlankNumbers(qStem);
    const lines = qCorrectAnswer.trim()
      ? qCorrectAnswer.trimEnd().split(/\r?\n/).map((s) => s.trim())
      : [];
    return { blankCount: blanks.length, answerCount: lines.length };
  });

  let dialogHeading = $derived.by(() => {
    const t = displayedTarget;
    if (!t) return '快捷编辑';
    if (t.kind === 'subject') return '快捷编辑科目名称';
    if (t.kind === 'bank') return '快捷编辑题库信息';
    if (t.kind === 'question') return `快捷纠错 · ${t.qid}`;
    return `快捷编辑公告 #${t.announcementId}`;
  });

  let dialogSubline = $derived.by(() => {
    const t = displayedTarget;
    if (!t) return '';
    if (t.kind === 'subject') return `科目 ID：${t.subjectId}`;
    if (t.kind === 'bank') return `题库 ID：${t.bankId}`;
    if (t.kind === 'question') return `题库：${loadedBank?.title || t.bankId}`;
    return `公告 ID：#${t.announcementId}`;
  });

  // Sync native <dialog> visibility with `target` prop.
  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (target) {
      displayedTarget = target;
      if (!dlg.open) openDialog(dlg);
    } else if (dlg.open) {
      void closeDialog(dlg);
    }
  });

  // Fetch authoritative fresh data whenever `target` opens or switches.
  $effect(() => {
    const active = target;
    if (!active) return;
    void loadTargetData(active);
  });

  function clearFieldError(key: string) {
    if (formErrors[key]) {
      const { [key]: _removed, ...rest } = formErrors;
      formErrors = rest;
    }
  }

  async function focusAfterRender(active: AdminQuickEditTarget) {
    await tick();
    if (!dialogEl?.open) return;

    if (active.kind === 'subject') {
      subjectInputEl?.focus();
      subjectInputEl?.select();
      return;
    }
    if (active.kind === 'bank') {
      bankTitleInputEl?.focus();
      bankTitleInputEl?.select();
      return;
    }
    if (active.kind === 'announcement') {
      annTitleInputEl?.focus();
      return;
    }

    // Question focus routing based on which part was Shift+Clicked
    const field = active.focusField ?? 'stem';
    if (field === 'meta') {
      qTopicInputEl?.focus();
      qTopicInputEl?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (field === 'analysis') {
      qDetailInputEl?.focus();
      qDetailInputEl?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (field === 'option') {
      const wanted = active.optionKey ? normalizeOptionKey(active.optionKey) : '';
      const optInputs = dialogEl.querySelectorAll<HTMLInputElement>('input[data-aqe-opt-key]');
      let matched: HTMLInputElement | null = null;
      for (const inp of optInputs) {
        if (wanted && normalizeOptionKey(inp.dataset.aqeOptKey ?? '') === wanted) {
          matched = inp;
          break;
        }
      }
      const targetInput = matched ?? optInputs[0] ?? qStemInputEl;
      targetInput?.focus();
      targetInput?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (field === 'answer') {
      if (qAnswerInputEl) {
        qAnswerInputEl.focus();
        qAnswerInputEl.scrollIntoView({ block: 'nearest' });
        return;
      }
      const firstOptMark = dialogEl.querySelector<HTMLButtonElement>('button[data-aqe-opt-mark]');
      firstOptMark?.focus();
      firstOptMark?.scrollIntoView({ block: 'nearest' });
      return;
    }

    qStemInputEl?.focus();
    qStemInputEl?.scrollIntoView({ block: 'nearest' });
  }

  async function loadTargetData(active: AdminQuickEditTarget) {
    const seq = ++loadSeq;
    loading = true;
    loadError = null;
    formErrors = {};

    try {
      if (active.kind === 'subject') {
        const res = await fetchAdminCatalog();
        if (seq !== loadSeq) return;
        const found = res.subjects.find((s) => s.id === active.subjectId);
        if (!found) {
          throw new Error(`未在目录中找到科目「${active.subjectId}」`);
        }
        subjectConfigVersion = res.configVersion;
        subjectBaseConfig = structuredClone(res.config);
        subjectOriginalName = found.name;
        subjectNameDraft =
          res.config.subjectNames?.[active.subjectId] ||
          found.name ||
          active.currentName ||
          '';
      } else if (active.kind === 'bank') {
        const detail = await fetchAdminBankDetail(active.bankId);
        if (seq !== loadSeq) return;
        bankBaseVersion = detail.baseVersion;
        loadedBank = detail.bank;
        bankTitleDraft = detail.bank.title || active.currentTitle || '';
        bankDescriptionDraft = detail.bank.examBlueprint?.description ?? '';
      } else if (active.kind === 'question') {
        const detail = await fetchAdminBankDetail(active.bankId);
        if (seq !== loadSeq) return;
        bankBaseVersion = detail.baseVersion;
        loadedBank = detail.bank;

        const q = detail.bank.questions.find((item) => item.id === active.qid);
        if (!q) {
          throw new Error(`未在题库 ${active.bankId} 中找到题目 ${active.qid}`);
        }
        qOriginal = q;
        // 严格保留原始题型（含 fenlu），绝不降级成 short。
        qType = q.type;
        qTopic = q.topic ?? '';
        qExamTag = q.examTag ?? '';
        qSource = q.source ?? '';
        qTagsText = (q.tags ?? []).join(', ');
        qStem = q.stem ?? '';
        qOptions =
          q.options && q.options.length > 0
            ? q.options.map((o) => ({ key: o.key, text: o.text }))
            : q.type === 'judge'
              ? [
                  { key: 'T', text: '正确' },
                  { key: 'F', text: '错误' },
                ]
              : [];
        qCorrectAnswer =
          q.type === 'multi'
            ? correctOptionKeys(q).join(',')
            : q.type === 'judge'
              ? String(normalizeJudgeQuestion(q).correctAnswer ?? 'T')
              : Array.isArray(q.correctAnswer)
                ? q.correctAnswer.join('\n')
                : String(q.correctAnswer ?? '');
        qPointsText = (q.answerFormats?.points ?? []).join('\n');
        qBrief = q.answerFormats?.brief ?? '';
        qDetail = q.answerFormats?.detail ?? '';

        const topicSet = new Set<string>();
        const tagSet = new Set<string>();
        for (const item of detail.bank.questions) {
          if (item.topic?.trim()) topicSet.add(item.topic.trim());
          if (item.examTag?.trim()) tagSet.add(item.examTag.trim());
        }
        bankTopics = Array.from(topicSet);
        bankExamTags = Array.from(tagSet);
      } else if (active.kind === 'announcement') {
        const [annRes, catRes] = await Promise.all([
          fetchAdminAnnouncements(),
          fetchAdminCatalog().catch(() => null),
        ]);
        if (seq !== loadSeq) return;
        const found = annRes.announcements.find((a) => a.id === active.announcementId);
        if (!found) {
          throw new Error(`未找到公告 #${active.announcementId}`);
        }
        annOriginal = found;
        annSubjects = catRes?.subjects ?? [];
        annTitle = found.title;
        annContent = found.content;
        annLevel = found.level;
        annKind = found.kind;
        annScope = found.targetScope || 'all';
        annActionLabel = found.actionLabel ?? '';
        annActionUrl = found.actionUrl ?? '';
        annDismissible = found.dismissible;
        annEnabled = found.status === 'published';
        annPinned = found.pinned;
        annRepush = false;
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      loadError = err instanceof Error ? err.message : '加载编辑数据失败';
    } finally {
      if (seq === loadSeq) {
        loading = false;
        if (!loadError) {
          void focusAfterRender(active);
        }
      }
    }
  }

  function requestClose() {
    if (saving) return;
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    }
    onClose();
  }

  function handleNativeClose() {
    if (target) {
      onClose();
    }
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.key.toLowerCase() === 's')) {
      e.preventDefault();
      void handleSave();
    }
  }

  // --- Question option helpers ---
  function handleQuestionTypeChange(nextType: QuestionType) {
    qType = nextType;
    clearFieldError('options');
    clearFieldError('answer');
    if (nextType === 'judge') {
      qOptions = [
        { key: 'T', text: '正确' },
        { key: 'F', text: '错误' },
      ];
      const upper = qCorrectAnswer.trim().toUpperCase();
      qCorrectAnswer = upper === 'F' ? 'F' : 'T';
    } else if ((nextType === 'single' || nextType === 'multi') && qOptions.length === 0) {
      qOptions = [
        { key: 'A', text: '' },
        { key: 'B', text: '' },
        { key: 'C', text: '' },
        { key: 'D', text: '' },
      ];
      if (!qCorrectAnswer.trim()) qCorrectAnswer = nextType === 'multi' ? 'A,B' : 'A';
    }
  }

  function addOptionRow() {
    const used = new Set(qOptions.map((o) => normalizeOptionKey(o.key)));
    let nextLetter = String.fromCharCode(65 + qOptions.length);
    for (let code = 65; code <= 90; code++) {
      const ch = String.fromCharCode(code);
      if (!used.has(ch)) {
        nextLetter = ch;
        break;
      }
    }
    qOptions = [...qOptions, { key: nextLetter, text: '' }];
  }

  function removeOptionRow(idx: number) {
    const removed = qOptions[idx];
    qOptions = qOptions.filter((_, i) => i !== idx);
    if (!removed) return;
    const removedKey = normalizeOptionKey(removed.key);
    if (qType === 'multi') {
      const kept = qCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => normalizeOptionKey(s))
        .filter((k) => k && k !== removedKey);
      qCorrectAnswer = kept.join(',');
    } else if (normalizeOptionKey(qCorrectAnswer) === removedKey) {
      qCorrectAnswer = qOptions[0]?.key ?? '';
    }
  }

  function isOptionCorrect(optKey: string): boolean {
    const k = normalizeOptionKey(optKey);
    if (!k) return false;
    if (qType === 'multi') {
      return qCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => normalizeOptionKey(s))
        .includes(k);
    }
    return normalizeOptionKey(qCorrectAnswer) === k;
  }

  function toggleOptionCorrect(optKey: string) {
    const k = normalizeOptionKey(optKey);
    if (!k) return;
    clearFieldError('answer');
    if (qType === 'multi') {
      const list = qCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => normalizeOptionKey(s))
        .filter(Boolean);
      const next = list.includes(k) ? list.filter((x) => x !== k) : [...list, k];
      const order = new Map(qOptions.map((o, i) => [normalizeOptionKey(o.key), i]));
      next.sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
      qCorrectAnswer = next.join(',');
    } else {
      qCorrectAnswer = k;
    }
  }

  function buildQuestionPayload(): Question {
    const tags = qTagsText
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const points = qPointsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    let correctAnswer: string | string[];
    if (qType === 'multi') {
      correctAnswer = qCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => normalizeOptionKey(s))
        .filter(Boolean);
    } else if (qType === 'fenlu') {
      // 保留中途空行，避免漏空时后续空位全部错位（与 AdminQuestionsTab 保持一致）。
      correctAnswer = qCorrectAnswer.trimEnd().split(/\r?\n/).map((s) => s.trim());
    } else if (qType === 'blank') {
      correctAnswer = qCorrectAnswer
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      correctAnswer = qCorrectAnswer.trim();
    }

    const usesOptions = qType === 'single' || qType === 'multi' || qType === 'judge';
    const cleanOptions = usesOptions
      ? qOptions
          .map((o) => ({ key: o.key.trim(), text: o.text.trim() }))
          .filter((o) => o.key.length > 0)
      : [];

    const draft: Question = {
      id: qOriginal?.id ?? '',
      type: qType,
      topic: qTopic.trim(),
      ...(qExamTag.trim() ? { examTag: qExamTag.trim() } : {}),
      ...(qSource.trim() ? { source: qSource.trim() } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      stem: qStem.trim(),
      options: cleanOptions,
      correctAnswer,
      answerFormats: {
        points,
        brief: qBrief.trim(),
        detail: qDetail.trim(),
      },
    };

    // 仅对判断题归一化（T/F），绝不碰 fenlu。
    return qType === 'judge' ? normalizeJudgeQuestion(draft) : draft;
  }

  function validateQuestionPayload(payload: Question): Record<string, string> {
    const errs: Record<string, string> = {};
    if (!payload.topic) errs.topic = '请填写章节 / 专题';
    if (!payload.stem) errs.stem = '请填写题干内容';

    if (payload.type === 'single' || payload.type === 'multi' || payload.type === 'judge') {
      const opts = payload.options ?? [];
      const keys = opts.map((o) => normalizeOptionKey(o.key));
      if (opts.length < 2 || keys.some((k) => !k) || new Set(keys).size !== keys.length) {
        errs.options = '至少保留 2 个选项，且选项键不可为空或重复';
      } else if (opts.some((o) => !o.text.trim())) {
        errs.options = '选项内容不能为空';
      } else if (payload.type === 'judge') {
        if (payload.correctAnswer !== 'T' && payload.correctAnswer !== 'F') {
          errs.answer = '请选择正确 (T) 或错误 (F)';
        }
      } else {
        const ans = correctOptionKeys(payload);
        if (payload.type === 'single' && (ans.length !== 1 || !keys.includes(ans[0]))) {
          errs.answer = '单选题需指定恰好 1 个有效选项作为标准答案';
        } else if (payload.type === 'multi' && (ans.length < 2 || ans.some((k) => !keys.includes(k)))) {
          errs.answer = '多选题需至少选择 2 个有效选项作为标准答案';
        }
      }
    } else if (payload.type === 'blank') {
      const blanks = Array.isArray(payload.correctAnswer)
        ? payload.correctAnswer
        : [payload.correctAnswer];
      const gradable = (v: string) => v.normalize('NFKC').replace(/[\s,，_]/g, '').length > 0;
      if (blanks.length === 0 || blanks.some((v) => !gradable(v))) {
        errs.answer = '请填写至少一个可判分的填空答案（每空一行）';
      }
    } else if (payload.type === 'fenlu') {
      if (!validFenluPayload(loadedBank?.subjectId, payload)) {
        errs.answer = '分录题仅限 JavaWeb，题干代码块内须连续编号 ______1______…，且逐空一行答案数量一致';
      }
    } else if (payload.type === 'short' || payload.type === 'application') {
      const hasAnswer =
        (typeof payload.correctAnswer === 'string' && payload.correctAnswer.trim()) ||
        payload.answerFormats.brief.trim() ||
        payload.answerFormats.detail.trim();
      if (!hasAnswer) {
        errs.answer = '请至少填写参考答案、核心速记或解析中的一项';
      }
    }

    return errs;
  }

  async function handleSave() {
    const active = target;
    if (!active || loading || loadError || saving) return;
    formErrors = {};

    if (active.kind === 'subject') {
      const cleanName = subjectNameDraft.trim().slice(0, 60);
      if (!cleanName) {
        formErrors = { subjectName: '请输入科目显示名称' };
        return;
      }
      if (!subjectBaseConfig) return;
      const nextConfig: AdminGlobalConfig = {
        ...subjectBaseConfig,
        subjectNames: {
          ...(subjectBaseConfig.subjectNames ?? {}),
          [active.subjectId]: cleanName,
        },
      };
      saving = true;
      try {
        await saveAdminConfig(nextConfig, subjectConfigVersion);
        saving = false;
        requestClose();
        onSubjectUpdated?.(active.subjectId, cleanName);
        showToast(`已更新科目名称为「${cleanName}」`);
      } catch (err) {
        if (conflictDialog?.show(err)) return;
        showToast(err instanceof Error ? err.message : '保存科目名称失败', 3400);
      } finally {
        saving = false;
      }
      return;
    }

    if (active.kind === 'bank') {
      const cleanTitle = bankTitleDraft.trim();
      if (!cleanTitle) {
        formErrors = { bankTitle: '请填写题库标题' };
        return;
      }
      if (!loadedBank) return;

      // 完整保留原库所有题目（含 fenlu）、蓝图、预置卷、图解模板与版本号。
      let nextBlueprint = loadedBank.examBlueprint;
      if (nextBlueprint) {
        const { description: _oldDesc, ...restBp } = nextBlueprint;
        const cleanDesc = bankDescriptionDraft.trim();
        nextBlueprint = cleanDesc ? { ...restBp, description: cleanDesc } : { ...restBp };
      }
      const nextBank: ExamBank = {
        ...loadedBank,
        title: cleanTitle,
        ...(nextBlueprint ? { examBlueprint: nextBlueprint } : {}),
      };

      saving = true;
      try {
        await uploadAdminBank(loadedBank.id, bankBaseVersion, nextBank, 'Shift+Click 快捷编辑题库信息');
        invalidateBankCache(loadedBank.id);
        saving = false;
        requestClose();
        onBankUpdated?.(loadedBank.id);
        showToast(`已更新题库「${cleanTitle}」`);
      } catch (err) {
        if (conflictDialog?.show(err)) return;
        showToast(err instanceof Error ? err.message : '保存题库信息失败', 3400);
      } finally {
        saving = false;
      }
      return;
    }

    if (active.kind === 'question') {
      if (!loadedBank || !qOriginal) return;
      const payload = buildQuestionPayload();
      const errs = validateQuestionPayload(payload);
      if (Object.keys(errs).length > 0) {
        formErrors = errs;
        return;
      }

      saving = true;
      try {
        const res = await updateAdminQuestion(loadedBank.id, bankBaseVersion, qOriginal.id, payload);
        invalidateBankCache(loadedBank.id);
        saving = false;
        requestClose();
        onQuestionUpdated?.(loadedBank.id, res.question);
        showToast(`已保存题目 ${res.question.id}，已即时生效`);
      } catch (err) {
        if (conflictDialog?.show(err)) return;
        showToast(err instanceof Error ? err.message : '保存题目失败', 3400);
      } finally {
        saving = false;
      }
      return;
    }

    if (active.kind === 'announcement') {
      if (!annOriginal) return;
      const errs: Record<string, string> = {};
      if (!annTitle.trim()) errs.annTitle = '请填写公告标题';
      if (!annContent.trim()) errs.annContent = '请填写公告正文';
      const hasLabel = Boolean(annActionLabel.trim());
      const hasUrl = Boolean(annActionUrl.trim());
      if (hasLabel !== hasUrl) {
        errs.annAction = '行动按钮文案与链接请成对填写，或同时留空';
      }
      if (Object.keys(errs).length > 0) {
        formErrors = errs;
        return;
      }

      const payload: AdminAnnouncementPayload = {
        title: annTitle.trim(),
        content: annContent.trim(),
        kind: annKind,
        level: annLevel,
        targetScope: annScope.trim() || 'all',
        status: annEnabled ? 'published' : 'archived',
        pinned: annPinned,
        dismissible: annKind === 'modal' ? true : annDismissible,
        actionLabel: annActionLabel.trim() || null,
        actionUrl: annActionUrl.trim() || null,
        startsAt: annOriginal.startsAt,
        expiresAt: annOriginal.expiresAt,
        ...(annRepush ? { repush: true } : {}),
      };

      saving = true;
      try {
        await updateAdminAnnouncement(annOriginal.id, payload);
        saving = false;
        requestClose();
        onAnnouncementUpdated?.();
        showToast(annRepush ? '已更新公告并重新推送' : '已保存公告修改');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存公告失败', 3400);
      } finally {
        saving = false;
      }
    }
  }
</script>

<VersionConflictDialog bind:this={conflictDialog} />

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-dialog-wide aqe-dialog"
  closedby="any"
  aria-labelledby="aqeHeading"
  onclose={handleNativeClose}
  onkeydown={handleDialogKeydown}
>
  {#if displayedTarget}
    <div class="eh-dialog-inner">
      <div class="eh-modal-head">
        <div class="aqe-head-text">
          <h2 id="aqeHeading" class="eh-modal-title">{dialogHeading}</h2>
          <span class="aqe-subline">{dialogSubline} · Ctrl / ⌘ + Enter 快捷保存</span>
        </div>
        <button
          type="button"
          class="eh-icon-close"
          aria-label="关闭"
          disabled={saving}
          onclick={requestClose}
        >
          ×
        </button>
      </div>

      {#if loading}
        <div class="aqe-state" role="status" aria-busy="true">正在拉取最新数据…</div>
      {:else if loadError}
        <div class="aqe-state aqe-state-error" role="alert">
          <p>{loadError}</p>
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => target && void loadTargetData(target)}
          >
            重试加载
          </button>
        </div>
      {:else}
        <form
          class="aqe-form"
          onsubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
          novalidate
        >
          {#if displayedTarget.kind === 'subject'}
            <label class="aqe-field">
              <span class="aqe-label">科目显示名称</span>
              <input
                bind:this={subjectInputEl}
                type="text"
                class="aqe-input"
                class:is-invalid={Boolean(formErrors.subjectName)}
                maxlength="60"
                required
                placeholder="输入新的科目显示名称"
                bind:value={subjectNameDraft}
                oninput={() => clearFieldError('subjectName')}
              />
              {#if formErrors.subjectName}
                <span class="aqe-err">{formErrors.subjectName}</span>
              {:else if subjectOriginalName}
                <span class="aqe-hint">当前目录名：{subjectOriginalName}</span>
              {/if}
            </label>
          {:else if displayedTarget.kind === 'bank'}
            <label class="aqe-field">
              <span class="aqe-label">题库标题</span>
              <input
                bind:this={bankTitleInputEl}
                type="text"
                class="aqe-input"
                class:is-invalid={Boolean(formErrors.bankTitle)}
                maxlength="120"
                required
                placeholder="输入题库标题"
                bind:value={bankTitleDraft}
                oninput={() => clearFieldError('bankTitle')}
              />
              {#if formErrors.bankTitle}
                <span class="aqe-err">{formErrors.bankTitle}</span>
              {/if}
            </label>

            {#if loadedBank?.examBlueprint}
              <label class="aqe-field">
                <span class="aqe-label">期末模拟卷说明（examBlueprint.description）</span>
                <textarea
                  class="aqe-textarea"
                  rows="3"
                  placeholder="可选：补充蓝图说明"
                  bind:value={bankDescriptionDraft}
                ></textarea>
              </label>
            {/if}

            {#if loadedBank}
              <p class="aqe-hint">
                共 {loadedBank.questions.length} 题；保存将完整保留全部题目、蓝图、预置卷与图解模板。
              </p>
            {/if}
          {:else if displayedTarget.kind === 'question'}
            <datalist id="aqe-topics-list">
              {#each bankTopics as t (t)}
                <option value={t}></option>
              {/each}
            </datalist>
            <datalist id="aqe-examtags-list">
              {#each bankExamTags as et (et)}
                <option value={et}></option>
              {/each}
            </datalist>

            <div class="aqe-grid-3">
              <label class="aqe-field">
                <span class="aqe-label">题型</span>
                <select
                  class="aqe-select"
                  value={qType}
                  onchange={(e) => handleQuestionTypeChange(e.currentTarget.value as QuestionType)}
                >
                  {#each allowedQuestionTypes as t (t)}
                    <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
                  {/each}
                </select>
              </label>

              <label class="aqe-field">
                <span class="aqe-label">章节 / 专题 (topic)</span>
                <input
                  bind:this={qTopicInputEl}
                  type="text"
                  class="aqe-input"
                  class:is-invalid={Boolean(formErrors.topic)}
                  list="aqe-topics-list"
                  required
                  bind:value={qTopic}
                  oninput={() => clearFieldError('topic')}
                />
                {#if formErrors.topic}
                  <span class="aqe-err">{formErrors.topic}</span>
                {/if}
              </label>

              <label class="aqe-field">
                <span class="aqe-label">期末考点 (examTag)</span>
                <input
                  type="text"
                  class="aqe-input"
                  list="aqe-examtags-list"
                  placeholder="可选"
                  bind:value={qExamTag}
                />
              </label>
            </div>

            <div class="aqe-grid-2">
              <label class="aqe-field">
                <span class="aqe-label">知识点标签（逗号分隔）</span>
                <input type="text" class="aqe-input" placeholder="可选" bind:value={qTagsText} />
              </label>
              <label class="aqe-field">
                <span class="aqe-label">来源 (source)</span>
                <input type="text" class="aqe-input" placeholder="可选" bind:value={qSource} />
              </label>
            </div>

            <label class="aqe-field">
              <div class="aqe-label-row">
                <span class="aqe-label">
                  题干{#if qType === 'fenlu'}（代码块内空位用 ______1______ 连续编号）{/if}
                </span>
                {#if fenluLiveStats}
                  <span
                    class="aqe-pill"
                    class:is-warn={fenluLiveStats.blankCount !== fenluLiveStats.answerCount || fenluLiveStats.blankCount < 2}
                  >
                    空位 {fenluLiveStats.blankCount} · 答案 {fenluLiveStats.answerCount} 行
                  </span>
                {/if}
              </div>
              <textarea
                bind:this={qStemInputEl}
                class="aqe-textarea"
                class:aqe-mono={qType === 'fenlu' || qStem.includes('```')}
                class:is-invalid={Boolean(formErrors.stem)}
                rows={qType === 'fenlu' ? 7 : 4}
                required
                bind:value={qStem}
                oninput={() => clearFieldError('stem')}
              ></textarea>
              {#if formErrors.stem}
                <span class="aqe-err">{formErrors.stem}</span>
              {/if}
            </label>

            {#if qType === 'single' || qType === 'multi' || qType === 'judge'}
              <div class="aqe-field">
                <div class="aqe-label-row">
                  <span class="aqe-label">
                    选项与标准答案（点击左侧 ✓ 切换{qType === 'multi' ? '多个正确项' : '正确项'}）
                  </span>
                  {#if qType !== 'judge'}
                    <button type="button" class="aqe-link-btn" onclick={addOptionRow}>
                      + 添加选项
                    </button>
                  {/if}
                </div>

                <div class="aqe-opt-list">
                  {#each qOptions as opt, idx (idx)}
                    {@const marked = isOptionCorrect(opt.key)}
                    <div class="aqe-opt-row">
                      <button
                        type="button"
                        class="aqe-opt-mark"
                        class:is-correct={marked}
                        data-aqe-opt-mark={opt.key}
                        aria-label={`将选项 ${opt.key} 设为正确答案`}
                        aria-pressed={marked}
                        onclick={() => toggleOptionCorrect(opt.key)}
                      >
                        ✓
                      </button>
                      <input
                        type="text"
                        class="aqe-input aqe-opt-key"
                        aria-label={`选项 ${idx + 1} 键`}
                        readonly={qType === 'judge'}
                        value={opt.key}
                        oninput={(e) => {
                          const next = [...qOptions];
                          next[idx] = { ...next[idx], key: e.currentTarget.value };
                          qOptions = next;
                          clearFieldError('options');
                        }}
                      />
                      <input
                        type="text"
                        class="aqe-input aqe-opt-text"
                        data-aqe-opt-key={opt.key}
                        aria-label={`选项 ${opt.key} 内容`}
                        placeholder="选项文案"
                        value={opt.text}
                        oninput={(e) => {
                          const next = [...qOptions];
                          next[idx] = { ...next[idx], text: e.currentTarget.value };
                          qOptions = next;
                          clearFieldError('options');
                        }}
                      />
                      {#if qType !== 'judge'}
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm aqe-opt-del"
                          aria-label={`删除选项 ${opt.key}`}
                          disabled={qOptions.length <= 2}
                          onclick={() => removeOptionRow(idx)}
                        >
                          删
                        </button>
                      {/if}
                    </div>
                  {/each}
                </div>

                {#if formErrors.options}
                  <span class="aqe-err">{formErrors.options}</span>
                {/if}
                {#if formErrors.answer}
                  <span class="aqe-err">{formErrors.answer}</span>
                {/if}
              </div>
            {:else}
              <label class="aqe-field">
                <span class="aqe-label">
                  标准答案{#if qType === 'blank' || qType === 'fenlu'}（每空一行，顺序对应各空）{/if}
                </span>
                <textarea
                  bind:this={qAnswerInputEl}
                  class="aqe-textarea"
                  class:aqe-mono={qType === 'fenlu' || qType === 'blank'}
                  class:is-invalid={Boolean(formErrors.answer)}
                  rows={qType === 'fenlu' ? 6 : 3}
                  bind:value={qCorrectAnswer}
                  oninput={() => clearFieldError('answer')}
                ></textarea>
                {#if formErrors.answer}
                  <span class="aqe-err">{formErrors.answer}</span>
                {/if}
              </label>
            {/if}

            <hr class="aqe-divider" />

            <label class="aqe-field">
              <span class="aqe-label">分点要点 (points，每行一条)</span>
              <textarea
                class="aqe-textarea"
                rows="3"
                placeholder="可选：每行一条得分点"
                bind:value={qPointsText}
              ></textarea>
            </label>

            <label class="aqe-field">
              <span class="aqe-label">核心速记 (brief)</span>
              <input
                type="text"
                class="aqe-input"
                placeholder="可选：一句话核心速记"
                bind:value={qBrief}
              />
            </label>

            <label class="aqe-field">
              <span class="aqe-label">解析 / 完整详析 (detail，支持 Markdown 与 eh-widget)</span>
              <textarea
                bind:this={qDetailInputEl}
                class="aqe-textarea aqe-mono"
                rows="5"
                placeholder="输入解析正文…"
                bind:value={qDetail}
              ></textarea>
            </label>
          {:else if displayedTarget.kind === 'announcement'}
            <label class="aqe-field">
              <span class="aqe-label">公告标题</span>
              <input
                bind:this={annTitleInputEl}
                type="text"
                class="aqe-input"
                class:is-invalid={Boolean(formErrors.annTitle)}
                maxlength="120"
                required
                bind:value={annTitle}
                oninput={() => clearFieldError('annTitle')}
              />
              {#if formErrors.annTitle}
                <span class="aqe-err">{formErrors.annTitle}</span>
              {/if}
            </label>

            <div class="aqe-grid-3">
              <label class="aqe-field">
                <span class="aqe-label">级别</span>
                <select class="aqe-select" bind:value={annLevel}>
                  {#each LEVEL_OPTIONS as opt (opt.value)}
                    <option value={opt.value}>{opt.label}</option>
                  {/each}
                </select>
              </label>

              <label class="aqe-field">
                <span class="aqe-label">形式</span>
                <select class="aqe-select" bind:value={annKind}>
                  <option value="banner">顶部横幅</option>
                  <option value="modal">重要弹窗</option>
                </select>
              </label>

              <label class="aqe-field">
                <span class="aqe-label">投放范围</span>
                <select class="aqe-select" bind:value={annScope}>
                  <option value="all">全站</option>
                  <option value="home">仅首页</option>
                  {#each annSubjects as subj (subj.id)}
                    <option value={`subject:${subj.id}`}>科目 · {subj.name}</option>
                  {/each}
                  {#if annScope !== 'all' && annScope !== 'home' && !annSubjects.some((s) => `subject:${s.id}` === annScope)}
                    <option value={annScope}>{annScope}</option>
                  {/if}
                </select>
              </label>
            </div>

            <label class="aqe-field">
              <span class="aqe-label">公告正文（支持 **加粗**、`行内代码` 与换行）</span>
              <textarea
                class="aqe-textarea"
                class:is-invalid={Boolean(formErrors.annContent)}
                rows="5"
                required
                bind:value={annContent}
                oninput={() => clearFieldError('annContent')}
              ></textarea>
              {#if formErrors.annContent}
                <span class="aqe-err">{formErrors.annContent}</span>
              {/if}
            </label>

            <div class="aqe-grid-2">
              <label class="aqe-field">
                <span class="aqe-label">行动按钮文案（可选）</span>
                <input
                  type="text"
                  class="aqe-input"
                  maxlength="32"
                  placeholder="如：前往题库"
                  bind:value={annActionLabel}
                  oninput={() => clearFieldError('annAction')}
                />
              </label>

              <label class="aqe-field">
                <span class="aqe-label">跳转链接（可选）</span>
                <input
                  type="text"
                  class="aqe-input aqe-mono"
                  maxlength="256"
                  placeholder="/?subject=sqt 或 https://..."
                  bind:value={annActionUrl}
                  oninput={() => clearFieldError('annAction')}
                />
              </label>
            </div>
            {#if formErrors.annAction}
              <span class="aqe-err">{formErrors.annAction}</span>
            {/if}

            <div class="aqe-checks">
              <label class="aqe-check-row">
                <input type="checkbox" bind:checked={annEnabled} />
                <span>启用发布</span>
              </label>
              <label class="aqe-check-row">
                <input type="checkbox" bind:checked={annPinned} />
                <span>置顶展示</span>
              </label>
              {#if annKind === 'banner'}
                <label class="aqe-check-row">
                  <input type="checkbox" bind:checked={annDismissible} />
                  <span>允许关闭</span>
                </label>
              {/if}
              <label class="aqe-check-row">
                <input type="checkbox" bind:checked={annRepush} />
                <span>保存并重推（版本号 +1）</span>
              </label>
            </div>
          {/if}

          <div class="eh-modal-foot">
            <button type="button" class="btn btn-ghost" disabled={saving} onclick={requestClose}>
              取消
            </button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存并立即生效'}
            </button>
          </div>
        </form>
      {/if}
    </div>
  {/if}
</dialog>

<style>
  @layer components {
    .aqe-head-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-inline-size: 0;
    }

    .aqe-subline {
      font-size: 0.75rem;
      color: var(--text-3);
      overflow-wrap: anywhere;
    }

    .aqe-state {
      padding: 28px 8px;
      text-align: center;
      color: var(--text-2);
      font-size: 0.875rem;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }

    .aqe-state-error {
      color: var(--red);
    }

    .aqe-form {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .aqe-grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }

    .aqe-grid-3 {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
    }

    @media (max-width: 600px) {
      .aqe-grid-2,
      .aqe-grid-3 {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    .aqe-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-inline-size: 0;
    }

    .aqe-label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .aqe-label {
      font-size: 0.8125rem;
      font-weight: 600;
      color: var(--text-2);
    }

    .aqe-input,
    .aqe-textarea,
    .aqe-select {
      inline-size: 100%;
      padding: 9px 12px;
      border: 1px solid var(--border-strong);
      border-radius: 13px;
      background: var(--surface);
      color: var(--text);
      font-size: 0.875rem;
      line-height: 1.5;
      transition:
        border-color 140ms var(--ease-out),
        box-shadow 140ms var(--ease-out);
    }

    .aqe-textarea {
      resize: vertical;
      min-block-size: 72px;
    }

    .aqe-mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.8125rem;
    }

    .aqe-input:focus-visible,
    .aqe-textarea:focus-visible,
    .aqe-select:focus-visible {
      outline: none;
      border-color: var(--primary);
      box-shadow: 0 0 0 3px var(--focus-ring);
    }

    .aqe-input.is-invalid,
    .aqe-textarea.is-invalid {
      border-color: var(--red);
    }

    .aqe-err {
      font-size: 0.78rem;
      color: var(--red);
      line-height: 1.4;
    }

    .aqe-hint {
      margin: 0;
      font-size: 0.78rem;
      color: var(--text-3);
      line-height: 1.45;
    }

    .aqe-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: var(--radius-pill);
      font-size: 0.75rem;
      font-weight: 600;
      background: var(--primary-soft);
      color: var(--primary);
    }

    .aqe-pill.is-warn {
      background: var(--red-soft);
      color: var(--red);
    }

    .aqe-link-btn {
      padding: 2px 6px;
      border: 0;
      background: transparent;
      color: var(--primary);
      font-size: 0.8125rem;
      font-weight: 600;
      border-radius: 8px;
    }

    @media (hover: hover) and (pointer: fine) {
      .aqe-link-btn:hover {
        background: var(--primary-soft);
      }
    }

    .aqe-opt-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .aqe-opt-row {
      display: grid;
      grid-template-columns: 34px 56px minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
    }

    .aqe-opt-mark {
      inline-size: 34px;
      block-size: 34px;
      display: inline-grid;
      place-items: center;
      border-radius: 10px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text-3);
      font-weight: 700;
      transition:
        background-color 140ms var(--ease-out),
        border-color 140ms var(--ease-out),
        color 140ms var(--ease-out),
        transform var(--dur-tap) var(--ease-out);
    }

    .aqe-opt-mark:active {
      transform: scale(0.95);
    }

    .aqe-opt-mark.is-correct {
      background: var(--green);
      border-color: var(--green);
      color: var(--on-primary);
    }

    .aqe-opt-key {
      text-align: center;
      padding-inline: 6px;
      font-weight: 700;
    }

    .aqe-opt-del {
      padding-inline: 10px;
    }

    .aqe-divider {
      margin: 2px 0;
      border: 0;
      border-block-start: 1px solid var(--border);
    }

    .aqe-checks {
      display: flex;
      flex-wrap: wrap;
      gap: 12px 18px;
      padding-block: 4px;
    }

    .aqe-check-row {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 0.85rem;
      color: var(--text-2);
      cursor: pointer;
    }

    .aqe-check-row input[type='checkbox'] {
      inline-size: 16px;
      block-size: 16px;
      accent-color: var(--primary);
    }

    @media (pointer: coarse) {
      .aqe-input,
      .aqe-select,
      .aqe-opt-mark {
        min-block-size: 44px;
      }
      .aqe-opt-mark {
        inline-size: 44px;
      }
      .aqe-opt-row {
        grid-template-columns: 44px 58px minmax(0, 1fr) auto;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .aqe-input,
      .aqe-textarea,
      .aqe-select,
      .aqe-opt-mark {
        transition: none;
      }
    }
  }

  @layer overrides {
    /* Admin Shift-held visual affordance: visible ONLY while admin holds Shift */
    :global(html[data-admin-shift="on"] [data-admin-edit]) {
      outline: 1.5px dashed var(--primary);
      outline-offset: 2px;
      cursor: alias;
    }

    @media (hover: hover) and (pointer: fine) {
      :global(html[data-admin-shift="on"] [data-admin-edit]:hover) {
        outline-color: var(--primary-hover);
        background-color: color-mix(in srgb, var(--primary) 8%, transparent);
      }
    }

    /* Never highlight inside dialogs that do not explicitly allow Shift+Click editing */
    :global(html[data-admin-shift="on"] dialog[open]:not([data-admin-allow-shift-edit="true"]) [data-admin-edit]) {
      outline: none;
      background-color: transparent;
      cursor: auto;
    }

    /* E-ink parity: crisp #fff/#000, 4px corners, zero shadows/transitions */
    :global(html[data-eink="on"]) .aqe-input,
    :global(html[data-eink="on"]) .aqe-textarea,
    :global(html[data-eink="on"]) .aqe-select,
    :global(html[data-eink="on"]) .aqe-opt-mark {
      border-color: #000;
      border-radius: 4px;
      background: #fff;
      color: #000;
      box-shadow: none;
      transition: none;
    }

    :global(html[data-eink="on"]) .aqe-opt-mark.is-correct {
      background: #000;
      color: #fff;
      border-color: #000;
    }

    :global(html[data-eink="on"]) .aqe-pill {
      background: #fff;
      color: #000;
      border: 1px solid #000;
    }

    :global(html[data-eink="on"][data-admin-shift="on"] [data-admin-edit]) {
      outline: 2px dashed #000;
      outline-offset: 2px;
      background-color: transparent;
    }

    @media (forced-colors: active) {
      :global(html[data-admin-shift="on"] [data-admin-edit]) {
        outline: 2px dashed Highlight;
      }
      .aqe-opt-mark.is-correct {
        outline: 2px solid Highlight;
      }
    }
  }
</style>
