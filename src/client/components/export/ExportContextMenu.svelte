<script lang="ts">
  import { tick } from 'svelte';
  import {
    getModKeyLabel,
    type ExportContextMenuRequest,
    type ExportOpenOverrides,
  } from '../../lib/export/discoverability';

  interface Props {
    request: ExportContextMenuRequest | null;
    onClose: () => void;
    onSelect: (overrides: ExportOpenOverrides) => void;
  }

  let { request, onClose, onSelect }: Props = $props();

  let menuEl = $state<HTMLDivElement | null>(null);
  let posX = $state(0);
  let posY = $state(0);
  const modKey = getModKeyLabel();

  interface CtxItem {
    id: string;
    label: string;
    kbd?: string;
    dividerBefore?: boolean;
    overrides: ExportOpenOverrides;
  }

  let items = $derived.by<CtxItem[]>(() => {
    if (!request) return [];
    const base = request.overrides;
    const list: CtxItem[] = [
      {
        id: 'modal',
        label: '导出设置与预览…',
        kbd: 'Shift+E',
        overrides: { ...base },
      },
      {
        id: 'pdf',
        label: '导出 PDF / 打印',
        kbd: `${modKey}+P`,
        overrides: { ...base, initialFormat: 'print-pdf' },
      },
      {
        id: 'docx',
        label: '导出 Word (.docx)',
        overrides: { ...base, initialFormat: 'docx' },
      },
      {
        id: 'markdown',
        label: '导出 Markdown (.md)',
        overrides: { ...base, initialFormat: 'markdown' },
      },
      {
        id: 'anki',
        label: '导出 Anki 牌组 (.apkg)',
        overrides: { ...base, initialFormat: 'anki-apkg' },
      },
    ];

    if (
      request.mistakeCount &&
      request.mistakeCount > 0 &&
      base.initialScope !== 'mistakes' &&
      base.initialScope !== 'mock-paper'
    ) {
      list.push({
        id: 'mistakes',
        label: `仅导出错题本 (${request.mistakeCount} 题)`,
        dividerBefore: true,
        overrides: {
          ...base,
          initialScope: 'mistakes',
          initialTypes: undefined,
        },
      });
    }

    return list;
  });

  // 定位并限位在视口内，同时挂接外部点击 / Esc / 滚动关闭
  $effect(() => {
    if (!request || typeof window === 'undefined') return;
    posX = request.x;
    posY = request.y;

    let cancelled = false;
    void tick().then(() => {
      if (cancelled || !menuEl || !request) return;
      const rect = menuEl.getBoundingClientRect();
      const pad = 10;
      const maxX = Math.max(pad, window.innerWidth - rect.width - pad);
      const maxY = Math.max(pad, window.innerHeight - rect.height - pad);
      posX = Math.max(pad, Math.min(request.x, maxX));
      posY = Math.max(pad, Math.min(request.y, maxY));
      menuEl.querySelector<HTMLButtonElement>('button.eh-ctx-item')?.focus({ preventScroll: true });
    });

    const onPointerDown = (e: PointerEvent) => {
      if (menuEl && e.target instanceof Node && menuEl.contains(e.target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (!menuEl) return;
      const btns = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('button.eh-ctx-item'));
      if (btns.length === 0) return;
      const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        btns[(idx + 1 + btns.length) % btns.length]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        btns[(idx - 1 + btns.length) % btns.length]?.focus();
      }
    };
    const dismiss = () => onClose();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', dismiss, { passive: true, capture: true });
    window.addEventListener('resize', dismiss, { passive: true });
    window.addEventListener('blur', dismiss);

    return () => {
      cancelled = true;
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  });

  function triggerItem(item: CtxItem) {
    onClose();
    onSelect(item.overrides);
  }
</script>

{#if request}
  <div
    bind:this={menuEl}
    class="eh-ctx-menu"
    role="menu"
    aria-label={`导出 ${request.label}`}
    style={`left: ${posX}px; top: ${posY}px;`}
  >
    <div class="eh-ctx-head truncate" title={request.label}>
      导出 · {request.label}
    </div>
    {#each items as item (item.id)}
      {#if item.dividerBefore}
        <div class="eh-ctx-sep" role="separator"></div>
      {/if}
      <button
        type="button"
        role="menuitem"
        class="eh-ctx-item"
        onclick={() => triggerItem(item)}
      >
        <span class="eh-ctx-label">{item.label}</span>
        {#if item.kbd}
          <kbd class="eh-ctx-kbd">{item.kbd}</kbd>
        {/if}
      </button>
    {/each}
  </div>
{/if}
