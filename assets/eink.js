/**
 * 墨水屏显示开关。
 * 必须放在 <head> 里同步执行，好在首屏绘制前写上 data-eink，避免 Carta 屏先闪一帧浅色再整屏刷新。
 *
 * 偏好只存在本机 localStorage，不进云端：同一账号的电脑不该被平板上的「墨水开」带过去。
 *   auto（默认）按设备判断；on / off 为用户固定选择。
 */
(function () {
  var KEY = "exam_hub_eink_v1";
  var listeners = [];

  function getMode() {
    try {
      var v = localStorage.getItem(KEY);
      if (v === "on" || v === "off" || v === "auto") return v;
    } catch (e) {}
    return "auto";
  }

  function detect() {
    var ua = navigator.userAgent || "";
    if (/eink|e-ink|e_ink|hanvon|boox|onyx|hisense|bigme|dasung|remarkable|supernote|kobo|pocketbook/i.test(ua)) {
      return true;
    }
    try {
      if (window.matchMedia("(monochrome)").matches) return true;
      if (window.matchMedia("(update: slow)").matches || window.matchMedia("(update: none)").matches) return true;
    } catch (e) {}
    // Via 在普通手机上也很常见，不能单凭 UA 打开。
    // 用布局视口而不是 window.innerWidth：部分 WebView 里 innerWidth 不跟页面宽度走。
    // 手机横屏高度通常到不了 600px；10.3 寸屏在 1–2 倍缩放下短边仍超过这条线。
    var viaOnAndroid = /android/i.test(ua) && /via\//i.test(ua);
    if (!viaOnAndroid) return false;
    try {
      return window.matchMedia("(min-width: 600px) and (min-height: 600px)").matches;
    } catch (e) {
      return false;
    }
  }

  function isOn(mode) {
    var m = mode || getMode();
    if (m === "on") return true;
    if (m === "off") return false;
    return detect();
  }

  function apply() {
    var mode = getMode();
    var on = isOn(mode);
    var root = document.documentElement;
    root.setAttribute("data-eink-mode", mode);
    if (on) root.setAttribute("data-eink", "on");
    else root.removeAttribute("data-eink");
    listeners.forEach(function (fn) {
      try { fn({ mode: mode, on: on }); } catch (e) {}
    });
    return on;
  }

  function setMode(mode) {
    var next = mode === "on" || mode === "off" ? mode : "auto";
    try { localStorage.setItem(KEY, next); } catch (e) {}
    return apply();
  }

  function toggle() {
    var mode = getMode();
    setMode(mode === "auto" ? "on" : mode === "on" ? "off" : "auto");
  }

  function describe() {
    var mode = getMode();
    var on = isOn(mode);
    var text = on ? "墨水开" : (mode === "off" ? "墨水关" : "墨水");
    var next = mode === "auto" ? "强制打开" : mode === "on" ? "强制关闭" : "恢复自动";
    var title = "墨水屏：" + (mode === "auto" ? "自动" : mode === "on" ? "强制开" : "强制关")
      + (on ? "，当前已启用。" : "，当前未启用。") + "点按" + next + "。只影响这台设备。";
    return { mode: mode, on: on, text: text, title: title };
  }

  function settle() {
    if (getMode() === "auto") apply();
  }

  apply();
  window.addEventListener("resize", settle);
  window.addEventListener("orientationchange", settle);
  window.addEventListener("load", settle);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", settle);
  try {
    var tabletQuery = window.matchMedia("(min-width: 600px) and (min-height: 600px)");
    if (tabletQuery.addEventListener) tabletQuery.addEventListener("change", settle);
    else if (tabletQuery.addListener) tabletQuery.addListener(settle);
  } catch (e) {}
  if (window.requestAnimationFrame) requestAnimationFrame(settle);
  // 个别 WebView 会在首屏之后才把布局宽度改成真实设备，再判一次避免手机被误开、平板被漏开。
  setTimeout(settle, 80);
  setTimeout(settle, 320);

  window.ExamEink = {
    getMode: getMode,
    detect: detect,
    isOn: isOn,
    apply: apply,
    setMode: setMode,
    toggle: toggle,
    describe: describe,
    onChange: function (fn) { listeners.push(fn); },
  };
})();
