/**
 * Exam Hub · 现代 Web 平台能力协调层（零外部 CDN，纯本地自托管）
 *
 * 统一封装以下原生能力与严格遵循规范的降级策略：
 * 1. 原生 `<dialog>` 顶层弹窗：
 *    - `closedby="any"` 轻触外部关闭（Safari 等缺失环境用 pointerdown+pointerup 边界框检测兜底，防止拖选文本误关）
 *    - 顶层退场动效：针对 Firefox 129+ 能解析 `transition-behavior: allow-discrete` 却不真正过渡 `display` 的缺陷，
 *      使用运行时实时探针 `canTransitionDisplay()` 与 `CSS.supports('overlay', 'auto')` 双重检测，缺失时走 `data-closing` + `getAnimations()` 退场。
 *    - 每次关闭后重置 `dialog.returnValue = ""`，防止旧值泄漏。
 * 2. 原生 Invoker Commands (`command` / `commandfor`) 的本地零依赖事件委托兜底。
 * 3. 原生顶层 `[popover="manual"]` Toast + `document.ariaNotify()` / `aria-live="polite"` 双通道播报，
 *    并在存在打开的模态 `<dialog>` 时延后显示，避免被 inert 遮蔽。
 * 4. 跨文档视图过渡 (`@view-transition`) 方向标记与墨水屏/降动效 `skipTransition()` 守卫。
 * 5. 多层级折叠 `.eh-fold` 无障碍状态同步（`aria-expanded`、`inert` 与 `hidden="until-found"` + `beforematch` 站内搜索自动展开）。
 * 6. 横向滚动渐隐提示 `.eh-scroll-x` 的 `IntersectionObserver` 降级。
 * 7. 老旧 WebView（如部分墨水屏浏览器）的 `Object.groupBy` 轻量规范兜底。
 */
(function () {
  "use strict";

  /* 1. 兼容极老 WebView 的 Object.groupBy 轻量兜底（现代浏览器原生执行，零开销） */
  if (typeof Object.groupBy !== "function") {
    Object.groupBy = function (items, callbackFn) {
      const out = Object.create(null);
      let idx = 0;
      for (const item of items) {
        const key = String(callbackFn(item, idx++));
        if (!out[key]) out[key] = [];
        out[key].push(item);
      }
      return out;
    };
  }

  /* 2. 跨文档 View Transitions 方向标记与墨水屏/降动效防闪烁守卫 */
  function pageDepth(urlStr) {
    try {
      const p = new URL(urlStr, location.href).pathname;
      const name = p.split("/").pop() || "index.html";
      if (name === "" || name === "index.html") return 0;
      if (name === "course.html") return 1;
      if (name === "exam.html") return 3;
      return 2;
    } catch (e) {
      return 1;
    }
  }

  function shouldSkipViewTransition() {
    const root = document.documentElement;
    if (root.getAttribute("data-eink") === "on") return true;
    if (root.getAttribute("data-motion") === "reduce") return true;
    try {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
    } catch (e) {}
    return false;
  }

  if ("onpageswap" in window) {
    window.addEventListener("pageswap", (e) => {
      if (!e.viewTransition) return;
      if (shouldSkipViewTransition()) {
        try { e.viewTransition.skipTransition(); } catch (err) {}
        return;
      }
      if (e.activation && e.activation.from && e.activation.entry) {
        const fromD = pageDepth(e.activation.from.url);
        const toD = pageDepth(e.activation.entry.url);
        if (toD > fromD) e.viewTransition.types.add("forward");
        else if (toD < fromD) e.viewTransition.types.add("back");
      }
    });
  }

  if ("onpagereveal" in window) {
    window.addEventListener("pagereveal", (e) => {
      if (!e.viewTransition) return;
      if (shouldSkipViewTransition()) {
        try { e.viewTransition.skipTransition(); } catch (err) {}
        return;
      }
      if (window.navigation && window.navigation.activation && window.navigation.activation.from && window.navigation.activation.entry) {
        const fromD = pageDepth(window.navigation.activation.from.url);
        const toD = pageDepth(window.navigation.activation.entry.url);
        if (toD > fromD) e.viewTransition.types.add("forward");
        else if (toD < fromD) e.viewTransition.types.add("back");
      }
    });
  }

  /* 3. 顶层离散退场动效探针（规避 Firefox 129+ 声明支持但不实际过渡 display 的问题） */
  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS || typeof CSS.supports !== "function" || !CSS.supports("transition-behavior", "allow-discrete") || !document.body) {
      return false;
    }
    const probe = document.createElement("div");
    probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = "none";
    supportsDisplayTransition = getComputedStyle(probe).display === "block";
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return !!(window.CSS && typeof CSS.supports === "function" && CSS.supports("overlay", "auto") && canTransitionDisplay());
  }

  function motionSuppressed() {
    const root = document.documentElement;
    if (root.getAttribute("data-eink") === "on" || root.getAttribute("data-motion") === "reduce") return true;
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (e) {
      return false;
    }
  }

  const wiredDialogs = new WeakSet();
  const hasNativeClosedBy = typeof HTMLDialogElement !== "undefined" && ("closedBy" in HTMLDialogElement.prototype);
  const hasNativePopover = typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");
  const hasNativeCommand = typeof HTMLButtonElement !== "undefined" && ("commandForElement" in HTMLButtonElement.prototype);
  const hasNativeSwitch = typeof HTMLInputElement !== "undefined" && ("switch" in HTMLInputElement.prototype);
  const hasBeforeMatch = typeof HTMLElement !== "undefined" && ("onbeforematch" in HTMLElement.prototype);

  function pointerOutsideRect(e, dialog) {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  }

  function wireDialog(dialog) {
    if (!dialog || wiredDialogs.has(dialog)) return dialog;
    wiredDialogs.add(dialog);

    // 每次关闭后清零 returnValue，避免 Esc / 轻触关闭读取到上一次残留值
    dialog.addEventListener("close", () => {
      dialog.removeAttribute("data-closing");
      queueMicrotask(() => {
        if (!dialog.open) dialog.returnValue = "";
      });
      flushDeferredToast();
    });

    // 非原生支持 overlay + discrete display 退场时，拦截 cancel（Esc / closedby）走统一退场动效
    dialog.addEventListener("cancel", (event) => {
      if (dialog.getAttribute("closedby") === "none") return;
      if (!supportsTopLayerExit() && !motionSuppressed() && event.cancelable) {
        event.preventDefault();
        closeDialog(dialog);
      }
    });

    // 规范强制兜底：Safari 等无 closedby 支持时，用 pointerdown + pointerup 均在框外判断轻触关闭
    if (!hasNativeClosedBy && dialog.getAttribute("closedby") === "any") {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = e.target === dialog && pointerOutsideRect(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && e.target === dialog && pointerOutsideRect(e, dialog)) {
          pressedOutside = false;
          closeDialog(dialog);
        } else {
          pressedOutside = false;
        }
      });
    }

    return dialog;
  }

  function openDialog(dialog) {
    if (!dialog) return;
    wireDialog(dialog);
    dialog.removeAttribute("data-closing");
    if (dialog.open) return;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  }

  async function closeDialog(dialog, returnValue) {
    if (!dialog || !dialog.open) return;
    if (!supportsTopLayerExit() && !motionSuppressed()) {
      dialog.setAttribute("data-closing", "");
      const anims = typeof dialog.getAnimations === "function" ? dialog.getAnimations({ subtree: true }) : [];
      if (anims.length > 0) {
        await Promise.race([
          Promise.allSettled(anims.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 320)),
        ]);
      }
      if (!dialog.hasAttribute("data-closing")) return;
      dialog.removeAttribute("data-closing");
    }
    if (typeof dialog.close === "function") {
      if (returnValue !== undefined) dialog.close(returnValue);
      else dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
  }

  function wireAllDialogs(root) {
    (root || document).querySelectorAll("dialog.eh-dialog").forEach(wireDialog);
  }

  /* 4. Invoker Commands (`command` / `commandfor`) 零外部依赖本地兜底 */
  if (!hasNativeCommand) {
    document.addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button[commandfor][command]") : null;
      if (!btn || btn.disabled) return;
      const targetId = btn.getAttribute("commandfor");
      const cmd = btn.getAttribute("command");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      if (cmd === "show-modal" && target.tagName === "DIALOG") {
        openDialog(target);
      } else if ((cmd === "close" || cmd === "request-close") && target.tagName === "DIALOG") {
        closeDialog(target);
      } else if (cmd === "toggle-popover" && target.hasAttribute("popover")) {
        if (hasNativePopover) target.togglePopover();
        else target.classList.toggle(":popover-open");
      } else if (cmd === "show-popover" && target.hasAttribute("popover")) {
        if (hasNativePopover) target.showPopover();
        else target.classList.add(":popover-open");
      } else if (cmd === "hide-popover" && target.hasAttribute("popover")) {
        if (hasNativePopover) target.hidePopover();
        else target.classList.remove(":popover-open");
      }
    });
  } else {
    // 原生支持 Invoker Commands 时，仍需确保目标 <dialog> 挂载了 light-dismiss/退场兜底
    document.addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button[commandfor]") : null;
      if (!btn) return;
      const target = document.getElementById(btn.getAttribute("commandfor"));
      if (target && target.tagName === "DIALOG") wireDialog(target);
    }, true);
  }

  /* 5. 原生 Top-Layer Toast（popover="manual"）+ ariaNotify / polite live region */
  let toastRegion = null;
  let toastEl = null;
  let liveAnnouncer = null;
  let toastTimer = null;
  let deferredToastMsg = "";

  function ensureToastInfra() {
    if (!toastEl) {
      toastEl = document.getElementById("ehToast") || document.getElementById("toast");
    }
    if (!toastRegion) {
      toastRegion = document.querySelector(".eh-toast-region");
      if (!toastRegion) {
        toastRegion = document.createElement("div");
        toastRegion.className = "eh-toast-region";
        toastRegion.setAttribute("role", "region");
        toastRegion.setAttribute("aria-label", "状态提示");
        document.body.appendChild(toastRegion);
      }
    }
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "ehToast";
      toastRegion.appendChild(toastEl);
    } else if (toastEl.parentElement !== toastRegion) {
      toastRegion.appendChild(toastEl);
    }
    toastEl.className = "eh-toast";
    if (!toastEl.hasAttribute("popover")) {
      toastEl.setAttribute("popover", "manual");
    }
    if (!liveAnnouncer) {
      liveAnnouncer = document.createElement("div");
      liveAnnouncer.className = "visually-hidden";
      liveAnnouncer.setAttribute("aria-live", "polite");
      liveAnnouncer.setAttribute("aria-atomic", "true");
      document.body.appendChild(liveAnnouncer);
    }
    return toastEl;
  }

  function announcePolite(msg) {
    if (typeof document.ariaNotify === "function") {
      try {
        document.ariaNotify(msg, { priority: "normal" });
        return;
      } catch (e) {}
    }
    if (liveAnnouncer) {
      liveAnnouncer.textContent = "";
      requestAnimationFrame(() => {
        if (liveAnnouncer) liveAnnouncer.textContent = msg;
      });
    }
  }

  async function hideToastNow() {
    if (!toastEl) return;
    if (hasNativePopover) {
      if (!toastEl.matches(":popover-open")) return;
      if (!supportsTopLayerExit() && !motionSuppressed()) {
        toastEl.setAttribute("data-closing", "");
        const anims = typeof toastEl.getAnimations === "function" ? toastEl.getAnimations() : [];
        if (anims.length > 0) {
          await Promise.race([
            Promise.allSettled(anims.map((a) => a.finished)),
            new Promise((r) => setTimeout(r, 260)),
          ]);
        }
        if (!toastEl.hasAttribute("data-closing")) return;
        toastEl.removeAttribute("data-closing");
      }
      try { toastEl.hidePopover(); } catch (e) {}
    } else {
      toastEl.classList.remove(":popover-open", "show");
    }
  }

  function showToast(msg, durationMs) {
    if (!msg) return;
    // 遵循 persistent-toast-notifications：存在打开的模态框时不在后台弹 Toast，延后至关闭后展示
    if (document.querySelector("dialog[open]")) {
      deferredToastMsg = String(msg);
      announcePolite(String(msg));
      return;
    }
    const el = ensureToastInfra();
    el.removeAttribute("data-closing");
    el.textContent = String(msg);
    if (hasNativePopover) {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch (e) {
        el.classList.add(":popover-open");
      }
    } else {
      el.classList.add(":popover-open", "show");
    }
    announcePolite(String(msg));
    clearTimeout(toastTimer);
    const delay = typeof durationMs === "number" ? durationMs : 1800;
    toastTimer = setTimeout(() => {
      if (el.matches(":focus-within") || el.matches(":hover")) {
        toastTimer = setTimeout(hideToastNow, 1200);
      } else {
        hideToastNow();
      }
    }, delay);
  }

  function flushDeferredToast() {
    if (!deferredToastMsg || document.querySelector("dialog[open]")) return;
    const msg = deferredToastMsg;
    deferredToastMsg = "";
    setTimeout(() => showToast(msg), 60);
  }

  /* 6. 多层级折叠 `.eh-fold` 无障碍与 `hidden="until-found"` 站内搜索自动展开 */
  function syncFoldElement(foldEl, animateCollapse) {
    if (!foldEl || !foldEl.classList || !foldEl.classList.contains("eh-fold")) return;
    const collapsed = foldEl.classList.contains("is-collapsed");
    const head = foldEl.querySelector(":scope > .eh-fold-head");
    const body = foldEl.querySelector(":scope > .eh-fold-body");
    if (head) {
      head.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }
    if (body) {
      body.inert = collapsed;
      if (hasBeforeMatch) {
        if (!collapsed) {
          body.removeAttribute("hidden");
        } else if (!animateCollapse || motionSuppressed()) {
          body.setAttribute("hidden", "until-found");
        } else {
          const anims = typeof body.getAnimations === "function" ? body.getAnimations() : [];
          if (!anims.length) {
            body.setAttribute("hidden", "until-found");
          } else {
            Promise.allSettled(anims.map((a) => a.finished)).then(() => {
              if (foldEl.classList.contains("is-collapsed")) {
                body.setAttribute("hidden", "until-found");
              }
            });
          }
        }
      }
    }
  }

  function syncFolds(root) {
    (root || document).querySelectorAll(".eh-fold").forEach((el) => syncFoldElement(el, false));
  }

  if (hasBeforeMatch) {
    document.addEventListener("beforematch", (e) => {
      let cur = e.target;
      while (cur && cur !== document.body) {
        if (cur.classList && cur.classList.contains("eh-fold") && cur.classList.contains("is-collapsed")) {
          cur.classList.remove("is-collapsed");
          syncFoldElement(cur);
          const key = cur.dataset && cur.dataset.foldKey;
          if (key && window.StudyCore && StudyCore.Collapse && typeof StudyCore.Collapse.setCollapsed === "function") {
            StudyCore.Collapse.setCollapsed(key, false);
          }
        }
        cur = cur.parentElement;
      }
    });
  }

  /* 7. 横向滚动渐隐提示（不支持 scroll-driven animation 时用 IntersectionObserver 降级） */
  const observedScrollers = new WeakSet();
  function initScrollFades(root) {
    if (window.CSS && typeof CSS.supports === "function" && CSS.supports("animation-timeline", "scroll(self inline)")) {
      return;
    }
    if (typeof IntersectionObserver !== "function") return;
    (root || document).querySelectorAll(".eh-scroll-x").forEach((scroller) => {
      if (observedScrollers.has(scroller)) return;
      const first = scroller.firstElementChild;
      const last = scroller.lastElementChild;
      if (!first || !last || first === last) return;
      observedScrollers.add(scroller);
      const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          scroller.classList.toggle(entry.target === first ? "more-start" : "more-end", entry.intersectionRatio < 1);
        }
      }, { root: scroller, threshold: 1, rootMargin: "1px" });
      observer.observe(first);
      observer.observe(last);
    });
  }

  /* 8. 标记原生 switch 支持状态，配合 CSS 无障碍开关样式 */
  function markNativeSwitches(root) {
    if (!hasNativeSwitch) return;
    (root || document).querySelectorAll('input.eh-native-switch[type="checkbox"][switch]').forEach((el) => {
      el.classList.add("eh-has-native-switch");
    });
  }

  function boot() {
    wireAllDialogs(document);
    syncFolds(document);
    initScrollFades(document);
    markNativeSwitches(document);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.ExamUI = {
    openDialog,
    closeDialog,
    wireDialog,
    wireAllDialogs,
    showToast,
    syncFold: syncFoldElement,
    syncFolds,
    initScrollFades,
    markNativeSwitches,
    hasNativeSwitch,
    hasNativePopover,
    hasNativeClosedBy,
  };
})();
