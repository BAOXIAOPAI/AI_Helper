// 零依赖的安全 Markdown 渲染。
//
// 模型回答是「不可信文本」：它可能包含 <script>、javascript: 链接或各种 HTML 片段。
// 因此这里全程只用 createElement / textContent / createTextNode 构造节点，
// 任何情况下都不使用 innerHTML / outerHTML / insertAdjacentHTML / document.write。
// 链接只接受 http: 与 https:，其余（javascript:、data:、vbscript:、file: 等）降级为纯文本。
//
// 分两层：
// 1. parseMarkdownBlocks / parseInlineTokens —— 纯函数，产出与 DOM 无关的 AST，
//    Node 单元测试直接 import 就能测解析与注入拒绝；
// 2. renderMarkdown(text, document) —— 把 AST 变成真实 DOM 节点（只在浏览器里调用）。

export const ALLOWED_LINK_PROTOCOLS = ['http:', 'https:'];

/**
 * 判断一个链接目标是否安全。
 * 只放行显式的 http:// 与 https://（绝对地址）；相对路径、协议相对地址（//host）、
 * javascript:、data:、vbscript:、file: 一律拒绝。控制字符（制表、换行）先剔除，
 * 因为浏览器会忽略它们，`java\tscript:alert(1)` 这类写法必须同样被拒。
 */
export function isSafeLinkUrl(url) {
  if (typeof url !== 'string') return false;
  const cleaned = url.replace(/[\u0000- \u007f]/g, '');
  if (!cleaned) return false;
  // 必须是绝对 URL：没有协议的话 new URL() 会抛错，正好拒绝。
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }
  return ALLOWED_LINK_PROTOCOLS.includes(parsed.protocol);
}

// ---------- 行内解析 ----------

/**
 * 把一行文本解析成行内 token 序列。
 * token 形如：{ type: 'text', text } | { type: 'code', text }
 *             | { type: 'strong', text } | { type: 'link', text, url }
 *
 * 链接写法 [文本](url) 只有在 isSafeLinkUrl(url) 为真时才生成 link token；
 * 否则整段原样保留为 text token —— 降级为纯文本，不产生可点击的 a 元素。
 * 文本里的 `<`、`>`、`&` 在渲染阶段一律走 textContent，不需要在这里转义。
 *
 * @param {string} line
 * @returns {Array<{type: string, text: string, url?: string}>}
 */
export function parseInlineTokens(line) {
  const source = typeof line === 'string' ? line : '';
  const tokens = [];
  let text = '';
  let i = 0;

  const flush = () => {
    if (text) tokens.push({ type: 'text', text });
    text = '';
  };

  while (i < source.length) {
    const char = source[i];

    // 行内代码：整段优先，不解析其中的加粗与链接。
    if (char === '`') {
      const end = source.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        tokens.push({ type: 'code', text: source.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 加粗：**文本**
    if (char === '*' && source[i + 1] === '*') {
      const end = source.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        tokens.push({ type: 'strong', text: source.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }

    // 链接：[文本](url)
    if (char === '[') {
      const closeBracket = source.indexOf(']', i + 1);
      if (closeBracket > i + 1 && source[closeBracket + 1] === '(') {
        const closeParen = source.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = source.slice(i + 1, closeBracket);
          const rawUrl = source.slice(closeBracket + 2, closeParen).trim();
          if (isSafeLinkUrl(rawUrl)) {
            flush();
            tokens.push({ type: 'link', text: label, url: rawUrl });
          } else {
            // 不安全的链接目标：整段按原文保留，渲染出来就是普通文字。
            text += source.slice(i, closeParen + 1);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    text += char;
    i += 1;
  }
  flush();
  return tokens;
}

// ---------- 块级解析 ----------

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)(.*)$/;
const UNORDERED = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const HORIZONTAL = /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/;

/**
 * 把文本解析成块级 AST。
 * block 形如：
 *   { type: 'heading', level: 1|2|3, text }
 *   { type: 'paragraph', lines: string[] }
 *   { type: 'list', ordered: boolean, items: Array<{ text: string, lines: string[] }> }
 *   { type: 'code', lang: string|null, code: string }
 *   { type: 'hr' }
 *
 * 围栏代码块内部按原样保留（其中的 # 与 - 不是标题或列表），
 * 也不能被未闭合的围栏「吞掉」后面的正文：未闭合时到文本结尾为止，并照实渲染。
 *
 * @param {string} text
 * @returns {Array<object>}
 */
export function parseMarkdownBlocks(text) {
  const source = typeof text === 'string' ? text : '';
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块：``` 或 ~~~，直到同一种围栏结束。
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2].trim() || null;
      const body = [];
      i += 1;
      while (i < lines.length) {
        const closing = lines[i].trim();
        if (closing.startsWith(marker[0].repeat(3)) && /^(```+|~~~+)\s*$/.test(closing)) break;
        body.push(lines[i]);
        i += 1;
      }
      // 未闭合的围栏也照实输出正文，不丢弃。
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: body.join('\n') });
      continue;
    }

    // 空行：只是块之间的分隔。
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 标题：# / ## / ###
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }

    // 分隔线
    if (HORIZONTAL.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // 列表：连续的同类型列表项。列表项可以带缩进的续行。
    const firstUnordered = UNORDERED.exec(line);
    const firstOrdered = firstUnordered ? null : ORDERED.exec(line);
    if (firstUnordered || firstOrdered) {
      const ordered = Boolean(firstOrdered);
      const items = [];
      while (i < lines.length) {
        const current = lines[i];
        if (!current.trim()) break;
        const itemMatch = ordered ? ORDERED.exec(current) : UNORDERED.exec(current);
        const otherMatch = ordered ? UNORDERED.exec(current) : ORDERED.exec(current);
        if (otherMatch && !itemMatch) break;
        if (itemMatch) {
          items.push({ text: itemMatch[ordered ? 2 : 1], lines: [] });
          i += 1;
          continue;
        }
        // 缩进续行：并入上一项。
        if (items.length > 0 && /^\s{2,}\S/.test(current)) {
          items[items.length - 1].lines.push(current.trim());
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // 段落：连续的普通行，直到空行、围栏、标题、列表或分隔线。
    const paragraph = [];
    while (i < lines.length) {
      const current = lines[i];
      if (!current.trim()) break;
      if (FENCE.test(current) || HEADING.test(current) || HORIZONTAL.test(current)) break;
      if (UNORDERED.test(current) || ORDERED.test(current)) break;
      paragraph.push(current);
      i += 1;
    }
    if (paragraph.length > 0) blocks.push({ type: 'paragraph', lines: paragraph });
  }
  return blocks;
}

// ---------- DOM 渲染（仅浏览器） ----------

/**
 * 把行内 token 渲染进容器。
 * 全部走 createElement + textContent：模型输出里的 <script>、<img onerror=...>
 * 只会作为文字出现，不会被解析成元素。
 */
function renderInline(doc, container, tokens) {
  for (const token of tokens) {
    switch (token.type) {
      case 'code': {
        const code = doc.createElement('code');
        code.textContent = token.text;
        container.appendChild(code);
        break;
      }
      case 'strong': {
        const strong = doc.createElement('strong');
        strong.textContent = token.text;
        container.appendChild(strong);
        break;
      }
      case 'link': {
        const link = doc.createElement('a');
        link.href = token.url;
        link.textContent = token.text;
        link.target = '_blank';
        // noopener 防止新窗口通过 window.opener 反向操作本页。
        link.rel = 'noopener noreferrer';
        container.appendChild(link);
        break;
      }
      default:
        container.appendChild(doc.createTextNode(token.text));
        break;
    }
  }
}

/** 带「复制」按钮的围栏代码块。 */
function renderCodeBlock(doc, block, { onCopy, copyLabel, copiedLabel }) {
  const wrap = doc.createElement('div');
  wrap.className = 'md-code';

  const head = doc.createElement('div');
  head.className = 'md-code-head';
  const lang = doc.createElement('span');
  lang.className = 'md-code-lang';
  lang.textContent = block.lang ?? '';
  head.appendChild(lang);

  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'secondary md-copy';
  button.textContent = copyLabel;
  button.addEventListener('click', () => {
    const done = (label) => {
      button.textContent = label;
      doc.defaultView?.setTimeout?.(() => {
        button.textContent = copyLabel;
      }, 1500);
    };
    const afterCopy = () => {
      done(copiedLabel);
      if (typeof onCopy === 'function') onCopy(block.code);
    };
    // Clipboard API 不可用（http 非本机、权限被拒）时退回到选中 + execCommand。
    const clipboard = doc.defaultView?.navigator?.clipboard;
    if (clipboard?.writeText) {
      clipboard.writeText(block.code).then(afterCopy, () => fallbackCopy(doc, block.code, afterCopy));
      return;
    }
    fallbackCopy(doc, block.code, afterCopy);
  });
  head.appendChild(button);
  wrap.appendChild(head);

  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.textContent = block.code;
  pre.appendChild(code);
  wrap.appendChild(pre);
  return wrap;
}

/** 老式复制：临时 textarea + execCommand('copy')。 */
function fallbackCopy(doc, text, onDone) {
  const view = doc.defaultView;
  if (!view?.document?.body) return;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  view.document.body.appendChild(area);
  area.select();
  try {
    view.document.execCommand?.('copy');
  } catch {
    // 复制失败就不改按钮文案：用户会看到仍然是「复制」，如实反映没成功。
    view.document.body.removeChild(area);
    return;
  }
  view.document.body.removeChild(area);
  onDone();
}

/**
 * 把 Markdown 文本渲染成 DOM 节点并追加到 container。
 * @param {string} text 模型回答或其中的一个片段
 * @param {Document} document 浏览器 document（测试里可注入）
 * @param {object} [options]
 * @param {string} [options.copyLabel] 复制按钮文案
 * @param {string} [options.copiedLabel] 复制成功后的按钮文案
 * @param {(code: string) => void} [options.onCopy] 复制成功后的回调
 * @param {string} [options.className] 追加到每个顶层块上的类名
 * @returns {HTMLElement} container 本身
 */
export function renderMarkdown(text, document, options = {}) {
  const doc = document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('renderMarkdown 需要浏览器 document');
  }
  const container = options.container ?? doc.createElement('div');
  const {
    copyLabel = '复制',
    copiedLabel = '已复制',
    onCopy = null,
    className = null,
  } = options;

  for (const block of parseMarkdownBlocks(text)) {
    let node;
    switch (block.type) {
      case 'heading': {
        node = doc.createElement(`h${block.level}`);
        renderInline(doc, node, parseInlineTokens(block.text));
        break;
      }
      case 'list': {
        node = doc.createElement(block.ordered ? 'ol' : 'ul');
        for (const item of block.items) {
          const li = doc.createElement('li');
          const lines = [item.text, ...item.lines];
          lines.forEach((line, index) => {
            if (index > 0) li.appendChild(doc.createElement('br'));
            renderInline(doc, li, parseInlineTokens(line));
          });
          node.appendChild(li);
        }
        break;
      }
      case 'code': {
        node = renderCodeBlock(doc, block, { onCopy, copyLabel, copiedLabel });
        break;
      }
      case 'hr': {
        node = doc.createElement('hr');
        break;
      }
      default: {
        node = doc.createElement('p');
        block.lines.forEach((line, index) => {
          if (index > 0) node.appendChild(doc.createElement('br'));
          renderInline(doc, node, parseInlineTokens(line));
        });
        break;
      }
    }
    if (className) node.className = `${node.className} ${className}`.trim();
    container.appendChild(node);
  }
  return container;
}
