"use strict";
(() => {
  // src/content/oauth-fallback.ts
  (() => {
    const CODE_RE = /pixiv:\/\/account\/login\?[^"'<>\s]*?code=([^&"'<>\s]+)/;
    let sent = false;
    const send = (code) => {
      if (sent) return;
      sent = true;
      try {
        void chrome.runtime.sendMessage({ type: "OAUTH_CODE_FROM_CONTENT", code }).catch(() => void 0);
      } catch {
      }
    };
    const scan = () => {
      if (sent) return;
      const html = document.documentElement?.innerHTML ?? "";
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
    window.addEventListener("DOMContentLoaded", scan, { once: true });
    window.setTimeout(scan, 800);
    window.setTimeout(scan, 2500);
  })();
})();
