/**
 * theme-boot.js — 首屏主题引导（必须同步加载，放在 <head> 里、样式表之前）
 *
 * 为什么单独一个文件：服务端下发的 CSP 是
 *   default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'
 * 没有 script-src 'unsafe-inline'，所以 HTML 里不能写内联 <script>。
 * 这里只做最小工作：把 data-theme 在首次绘制前定下来，避免深色模式闪白。
 * 完整的主题逻辑（切换按钮、跟随系统变化）在 /js/theme.js。
 */
(function () {
  try {
    var saved = localStorage.getItem('bm-theme');
    var theme =
      saved === 'light' || saved === 'dark'
        ? saved
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    document.documentElement.setAttribute('data-theme', theme);
  } catch (err) {
    /* 隐私模式 / localStorage 被禁用：明确落到浅色，行为可预期 */
    try {
      document.documentElement.setAttribute('data-theme', 'light');
    } catch (err2) {
      /* 忽略 */
    }
  }
})();
