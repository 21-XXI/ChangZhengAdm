/**
 * 渲染器插件（最小协议）。
 *
 * 灵感来自 DSH 的客户端插件：**渲染是可替换的**，而不是把 HTML 写死在页面里。
 * 协议只有三条：
 *   1. 每个渲染器是 (text) => html 的纯函数
 *   2. 用 window.MHRenderers.register(name, fn) 注册
 *   3. 页面读 localStorage 的 renderMode 决定用哪个；未知模式回落到 default
 *
 * 默认实现是 Markdown。安全前提：**先整体转义，再做标记替换**，
 * 所以任何一段模型输出都不可能注入 HTML。
 */
(function () {
  const registry = new Map();

  function escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** 行内标记：先把 `code` 换成占位符，避免里面的 * 被当成加粗 */
  function inline(text) {
    const codes = [];
    let out = text.replace(/`([^`]+)`/g, (_m, code) => {
      codes.push(`<code>${code}</code>`);
      return `\u0000${codes.length - 1}\u0000`;
    });

    out = out
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');

    return out.replace(/\u0000(\d+)\u0000/g, (_m, index) => codes[Number(index)]);
  }

  function markdown(source) {
    const text = escapeHtml(source.replace(/\r\n/g, '\n'));
    const lines = text.split('\n');
    const html = [];
    let paragraph = [];
    let list = null; // 'ul' | 'ol'
    let inFence = false;
    let fenceLang = '';
    let fenceBody = [];

    const flushParagraph = () => {
      if (paragraph.length === 0) return;
      html.push(`<p>${inline(paragraph.join(' '))}</p>`);
      paragraph = [];
    };
    const flushList = () => {
      if (!list) return;
      html.push(`</${list}>`);
      list = null;
    };
    const openList = (kind) => {
      flushParagraph();
      if (list === kind) return;
      flushList();
      html.push(`<${kind}>`);
      list = kind;
    };

    for (const rawLine of lines) {
      const line = rawLine;

      // 代码块
      const fence = /^```(.*)$/.exec(line);
      if (inFence) {
        if (fence) {
          const lang = fenceLang ? `<span class="lang">${fenceLang}</span>` : '';
          html.push(`<div class="codeblock">${lang}<pre><code>${fenceBody.join('\n')}</code></pre></div>`);
          inFence = false;
          fenceBody = [];
          fenceLang = '';
        } else {
          fenceBody.push(line);
        }
        continue;
      }
      if (fence) {
        flushParagraph();
        flushList();
        inFence = true;
        fenceLang = escapeHtml(fence[1].trim().split(/\s+/)[0] || '');
        continue;
      }

      if (!line.trim()) {
        flushParagraph();
        flushList();
        continue;
      }

      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph();
        flushList();
        const level = heading[1].length;
        html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }

      if (/^(---|\*\*\*|___)\s*$/.test(line)) {
        flushParagraph();
        flushList();
        html.push('<hr />');
        continue;
      }

      const quote = /^&gt;\s?(.*)$/.exec(line);
      if (quote) {
        flushParagraph();
        flushList();
        html.push(`<blockquote>${inline(quote[1])}</blockquote>`);
        continue;
      }

      const bullet = /^[-*+]\s+(.*)$/.exec(line);
      if (bullet) {
        openList('ul');
        html.push(`<li>${inline(bullet[1])}</li>`);
        continue;
      }

      const ordered = /^\d+[.)]\s+(.*)$/.exec(line);
      if (ordered) {
        openList('ol');
        html.push(`<li>${inline(ordered[1])}</li>`);
        continue;
      }

      paragraph.push(line);
    }

    if (inFence) {
      html.push(`<div class="codeblock"><pre><code>${fenceBody.join('\n')}</code></pre></div>`);
    }
    flushParagraph();
    flushList();
    return html.join('\n');
  }

  function plain(text) {
    return `<p>${escapeHtml(text).replace(/\n/g, '<br />')}</p>`;
  }

  window.MHRenderers = {
    register(name, fn) {
      registry.set(name, fn);
    },
    get(name) {
      return registry.get(name) || registry.get('markdown');
    },
    names() {
      return [...registry.keys()];
    },
    escapeHtml,
  };

  window.MHRenderers.register('markdown', markdown);
  window.MHRenderers.register('text', plain);
})();
