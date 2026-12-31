<script lang="ts">
  import type { RegistrationMode } from '../../shared/types';
  import { syncStore } from '../stores/sync.svelte';
  import { showToast } from '../lib/modern-ui';

  interface Props {
    registrationMode: RegistrationMode;
    accessNotice: string;
    onAuthenticated: () => void;
    onOpenAdmin: () => void;
  }

  let { registrationMode, accessNotice, onAuthenticated, onOpenAdmin }: Props = $props();

  let mode = $state<'login' | 'reset'>('login');
  let username = $state('');
  let password = $state('');
  let resetCode = $state('');
  let resetConfirm = $state('');
  let showPassword = $state(false);
  let submitting = $state(false);
  let error = $state('');

  const noticeText = $derived(
    accessNotice.trim() ||
      '服务器资源有限，本站已暂停新增用户注册并仅限已注册用户登录访问，十分抱歉。如您有免费或闲置的云服务器资源愿意提供支持，欢迎联系管理员；扩容后若能接纳更多人，将第一时间恢复开放注册。'
  );

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (submitting) return;
    error = '';
    const u = username.trim();
    if (!u) {
      error = '请输入用户名';
      return;
    }
    if (mode === 'login') {
      if (!password) {
        error = '请输入密码';
        return;
      }
      submitting = true;
      try {
        const res = await syncStore.login(u, password);
        if (!res.ok) {
          error = res.error;
          return;
        }
        showToast(`欢迎回来，${res.user.displayName || res.user.username}`);
        onAuthenticated();
      } finally {
        submitting = false;
      }
      return;
    }

    if (!resetCode.trim()) {
      error = '请输入重置码';
      return;
    }
    if (password.length < 4) {
      error = '新密码至少 4 位';
      return;
    }
    if (password !== resetConfirm) {
      error = '两次输入的密码不一致';
      return;
    }
    submitting = true;
    try {
      const res = await syncStore.resetPassword(u, resetCode.trim(), password);
      if (!res.ok) {
        error = res.error;
        return;
      }
      showToast('密码已重置并自动登录');
      onAuthenticated();
    } finally {
      submitting = false;
    }
  }
</script>

<main class="login-gate" id="main-content" data-eh-edit="locked">
  <div class="login-gate-card eh-glow-surface">
    <div class="login-gate-brand">
      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
      </svg>
      <h1>Exam Hub</h1>
    </div>

    <div class="login-gate-notice" role="status">
      <strong>
        {registrationMode === 'closed' ? '暂停新用户注册 · 闲置云资源征集' : '请先登录访问'}
      </strong>
      <p>{noticeText}</p>
    </div>

    <div class="login-gate-tabs" role="tablist" aria-label="登录方式">
      <button
        type="button"
        role="tab"
        class="login-gate-tab"
        class:is-active={mode === 'login'}
        aria-selected={mode === 'login'}
        onclick={() => { mode = 'login'; error = ''; }}
      >
        账号登录
      </button>
      <button
        type="button"
        role="tab"
        class="login-gate-tab"
        class:is-active={mode === 'reset'}
        aria-selected={mode === 'reset'}
        onclick={() => { mode = 'reset'; error = ''; }}
      >
        重置码改密
      </button>
    </div>

    <form class="login-gate-form" onsubmit={(e) => void handleSubmit(e)}>
      <label class="login-gate-field">
        <span>用户名</span>
        <input
          type="text"
          name="username"
          autocomplete="username"
          placeholder="请输入已注册用户名"
          bind:value={username}
          disabled={submitting}
          required
        />
      </label>

      {#if mode === 'reset'}
        <label class="login-gate-field">
          <span>一次性重置码</span>
          <input
            type="text"
            autocomplete="one-time-code"
            placeholder="联系管理员获取"
            bind:value={resetCode}
            disabled={submitting}
            required
          />
        </label>
      {/if}

      <label class="login-gate-field">
        <span>{mode === 'reset' ? '新密码' : '密码'}</span>
        <div class="login-gate-pwd-wrap">
          <input
            type={showPassword ? 'text' : 'password'}
            name="password"
            autocomplete={mode === 'reset' ? 'new-password' : 'current-password'}
            placeholder={mode === 'reset' ? '至少 4 位' : '请输入密码'}
            bind:value={password}
            disabled={submitting}
            required
          />
          <button
            type="button"
            class="login-gate-eye"
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            onclick={() => (showPassword = !showPassword)}
          >
            {showPassword ? '隐藏' : '显示'}
          </button>
        </div>
      </label>

      {#if mode === 'reset'}
        <label class="login-gate-field">
          <span>确认新密码</span>
          <input
            type={showPassword ? 'text' : 'password'}
            autocomplete="new-password"
            placeholder="再次输入新密码"
            bind:value={resetConfirm}
            disabled={submitting}
            required
          />
        </label>
      {/if}

      {#if error}
        <p class="login-gate-error" role="alert">{error}</p>
      {/if}

      <button type="submit" class="btn btn-primary login-gate-submit" disabled={submitting}>
        {submitting ? '正在验证…' : mode === 'reset' ? '重置并登录' : '登录进入'}
      </button>
    </form>

    <div class="login-gate-foot">
      <span>已有账号可正常使用全部题库与云端同步</span>
      <button type="button" class="login-gate-link" onclick={onOpenAdmin}>管理员后台</button>
    </div>
  </div>
</main>

<style>
  @layer pages {
    .login-gate {
      min-block-size: 100svh;
      display: grid;
      place-items: center;
      padding: 24px var(--gutter-inline);
      background: var(--bg);
    }
    .login-gate-card {
      inline-size: min(440px, 100%);
      padding: 28px 26px 22px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 22px;
      box-shadow: var(--shadow-md);
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .login-gate-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      color: var(--text);
    }
    .login-gate-brand h1 {
      font-size: 1.35rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 0;
    }
    .login-gate-notice {
      padding: 12px 14px;
      border-radius: 14px;
      background: var(--amber-soft);
      border: 1px solid var(--amber-border);
      color: var(--text);
      font-size: 0.86rem;
      line-height: 1.55;
    }
    .login-gate-notice strong {
      display: block;
      font-size: 0.88rem;
      margin-block-end: 4px;
      color: var(--amber);
    }
    .login-gate-notice p {
      margin: 0;
      color: var(--text);
    }
    .login-gate-tabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      padding: 4px;
      gap: 4px;
      background: var(--surface-2);
      border-radius: 14px;
    }
    .login-gate-tab {
      border: 0;
      background: transparent;
      color: var(--text-2);
      font: inherit;
      font-size: 0.86rem;
      font-weight: 600;
      min-block-size: 36px;
      border-radius: 10px;
      cursor: pointer;
    }
    .login-gate-tab.is-active {
      background: var(--surface);
      color: var(--text);
      box-shadow: var(--shadow-sm);
    }
    .login-gate-form {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .login-gate-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 0.84rem;
      color: var(--text-2);
    }
    .login-gate-field input {
      inline-size: 100%;
      min-block-size: 40px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 13px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 0.94rem;
    }
    .login-gate-pwd-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .login-gate-pwd-wrap input {
      padding-inline-end: 58px;
    }
    .login-gate-eye {
      position: absolute;
      inset-inline-end: 8px;
      border: 0;
      background: transparent;
      color: var(--text-2);
      font: inherit;
      font-size: 0.78rem;
      padding: 4px 8px;
      cursor: pointer;
    }
    .login-gate-error {
      margin: 0;
      color: var(--red);
      font-size: 0.84rem;
    }
    .login-gate-submit {
      min-block-size: 42px;
      margin-block-start: 4px;
      justify-content: center;
    }
    .login-gate-foot {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 0.78rem;
      color: var(--text-3);
      border-block-start: 1px solid var(--border);
      padding-block-start: 12px;
    }
    .login-gate-link {
      border: 0;
      background: transparent;
      color: var(--primary);
      font: inherit;
      font-size: 0.78rem;
      cursor: pointer;
      white-space: nowrap;
    }
    :global(html[data-eink="on"]) .login-gate-card {
      box-shadow: none;
      border-radius: 4px;
    }
    :global(html[data-eink="on"]) .login-gate-notice {
      background: #fff;
      border-color: #000;
      border-radius: 4px;
    }
    :global(html[data-eink="on"]) .login-gate-notice strong {
      color: #000;
    }
  }
</style>
