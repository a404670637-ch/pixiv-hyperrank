// OAuth 兜底 content script（只在 app-api.pixiv.net/web/v1/* 注入）。
// 正常链路是 302 → pixiv://account/login?code=...，此时页面根本不会渲染，本脚本不会执行；
// 但如果 Pixiv 某天把 /start 或 /callback 改成 200 HTML + JS 跳转，这里就把 HTML 里内嵌的
// pixiv:// 回调 URL 扫出来交给 background 换票。

(() => {
  const CODE_RE = /pixiv:\/\/account\/login\?[^"'<>\s]*?code=([^&"'<>\s]+)/;
  let sent = false;

  const send = (code: string) => {
    if (sent) return;
    sent = true;
    try {
      void chrome.runtime.sendMessage({ type: 'OAUTH_CODE_FROM_CONTENT', code }).catch(() => undefined);
    } catch {
      // 扩展刚被重新加载时旧 content script 的上下文会失效，忽略
    }
  };

  const scan = () => {
    if (sent) return;
    const html = document.documentElement?.innerHTML ?? '';
    const m = CODE_RE.exec(html);
    if (!m?.[1]) return;
    try {
      send(decodeURIComponent(m[1]));
    } catch {
      send(m[1]);
    }
  };

  scan();
  if (document.documentElement) {
    const observer = new MutationObserver(scan);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  }
  window.addEventListener('DOMContentLoaded', scan, { once: true });
  // 某些实现是延迟写入 meta refresh / script 的，再兜两次
  window.setTimeout(scan, 800);
  window.setTimeout(scan, 2500);
})();
