// 首屏绘制前定好配色，避免先闪一下另一种颜色。内容安全策略不允许内联脚本，所以单独成文件。键名与 src/styles/theme.ts 一致。
(function () {
  try {
    var saved = localStorage.getItem('llm-monitor.theme');
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  } catch (e) {}
})();
