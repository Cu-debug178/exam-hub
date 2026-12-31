<script lang="ts">
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let closeBtnEl = $state<HTMLButtonElement | null>(null);
  // Defer image loading until first open, then keep it mounted so the exit fade never flashes empty.
  let hasOpened = $state(false);

  $effect(() => {
    if (open) {
      hasOpened = true;
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => closeBtnEl?.focus());
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-sponsor-dialog"
  closedby="any"
  aria-labelledby="sponsorModalHeading"
  aria-describedby="sponsorModalDesc"
  onclose={() => open && onClose()}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="sponsorModalHeading" class="eh-modal-title">赞赏支持</h2>
      <button
        bind:this={closeBtnEl}
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestClose}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            d="M6 6l12 12M18 6L6 18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </div>

    <div class="sponsor-body">
      <div class="sponsor-qr-frame">
        {#if hasOpened}
          <!-- Plain <img> with no overlay or touch-callout/contextmenu suppression so mobile WeChat long-press recognition works natively. -->
          <img
            src="/sponsor-wechat.jpg"
            alt="微信赞赏码"
            width="1024"
            height="1024"
            decoding="async"
            class="sponsor-qr-img"
          />
        {/if}
      </div>

      <p class="sponsor-scan-hint">微信扫码或长按识别</p>

      <p id="sponsorModalDesc" class="sponsor-note">
        本站免费开放，赞赏完全自愿，仅用于补贴域名与服务器维护开销，不涉及任何功能解锁。
      </p>
    </div>
  </div>
</dialog>

<style>
  @layer components {
    dialog.eh-sponsor-dialog {
      inline-size: min(380px, calc(100dvw - 28px));
    }

    .sponsor-body {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }

    /* Clean media frame (no shadow, not a nested card); locked to pure #ffffff so dark mode never reduces QR contrast. */
    .sponsor-qr-frame {
      inline-size: min(272px, 100%);
      padding: 8px;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 16px;
    }

    :global([data-theme="dark"]) .sponsor-qr-frame {
      background: #ffffff;
      border-color: rgb(255 255 255 / 0.14);
    }

    /* Concentric inner radius (16px frame - 8px padding = 8px); explicitly keep native long-press recognition and zero dark-mode inversion. */
    .sponsor-qr-img {
      display: block;
      inline-size: 100%;
      block-size: auto;
      aspect-ratio: 1 / 1;
      border-radius: 8px;
      filter: none;
      -webkit-touch-callout: default;
      user-select: auto;
      pointer-events: auto;
    }

    .sponsor-scan-hint {
      margin: 0;
      font-size: 0.78125rem;
      font-weight: 600;
      color: var(--text-3);
      text-align: center;
    }

    .sponsor-note {
      margin: 2px 0 0;
      padding-block-start: 12px;
      inline-size: 100%;
      border-block-start: 1px solid var(--border);
      font-size: 0.8125rem;
      line-height: 1.65;
      color: var(--text-2);
      text-align: center;
      text-wrap: pretty;
    }
  }

  @layer overrides {
    :global(html[data-eink="on"]) .sponsor-qr-frame {
      background: #ffffff;
      border: 1.5px solid #000000;
      border-radius: 4px;
    }

    :global(html[data-eink="on"]) .sponsor-qr-img {
      border-radius: 2px;
    }

    :global(html[data-eink="on"]) .sponsor-note {
      border-block-start-color: #000000;
    }

    @media (forced-colors: active) {
      /* Preserve a pure white quiet zone behind the raster QR code even in dark High Contrast themes. */
      .sponsor-qr-frame {
        forced-color-adjust: none;
        background: #ffffff;
        border: 1px solid CanvasText;
      }

      .sponsor-note {
        border-block-start-color: CanvasText;
      }
    }
  }
</style>
