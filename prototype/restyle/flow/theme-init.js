/* 首屏绘制前同步执行的同源外部主题/皮肤初始化脚本（严格遵守 CSP script-src 'self'，兼容 theme.ts 的 auto 机制） */
(function () {
  'use strict';
  try {
    var root = document.documentElement;
    var q = new URLSearchParams(location.search);
    var skin = q.get('skin') || localStorage.getItem('llm-monitor-skin') || 'flow';
    root.dataset.skin = skin;
    var theme = q.get('theme') || localStorage.getItem('llm-monitor-theme') || 'auto';
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
    } else {
      delete root.dataset.theme;
    }
    var motion = q.get('motion');
    if (motion === 'off') {
      root.dataset.motion = 'off';
      root.style.setProperty('--motion-mul', '0');
      root.style.setProperty('--sample-mul', '0');
    } else if (motion === 'slow') {
      root.dataset.motion = 'slow';
      root.style.setProperty('--motion-mul', '2.857');
      root.style.setProperty('--sample-mul', '1');
    } else {
      root.dataset.motion = 'normal';
      root.style.setProperty('--motion-mul', '1');
      root.style.setProperty('--sample-mul', '1');
    }
  } catch (e) {}
})();
