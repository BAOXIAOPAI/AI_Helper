// 前端两个零依赖模块的单元测试：纯前端脱敏（redact.js）与安全 Markdown 渲染（markdown.js）。
// 两个模块都只用纯函数与 DOM 创建 API，Node 里直接 import 即可，不需要浏览器。
// 测试数据全部是虚构凭据与脱敏样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactUserInput, hasSuspectedSecret, REDACTED } from '../src/web/redact.js';
import {
  parseMarkdownBlocks,
  parseInlineTokens,
  isSafeLinkUrl,
  renderMarkdown,
  ALLOWED_LINK_PROTOCOLS,
} from '../src/web/markdown.js';

// ---------- redact.js：各类密钥都要遮掉 ----------

test('redactUserInput 遮掉 sk- 开头的密钥', () => {
  const result = redactUserInput('我的 key 是 sk-abcdefgh12345678，帮我看看');
  assert.equal(result.count, 1);
  assert.deepEqual(result.types, ['openai']);
  assert.equal(result.text, `我的 key 是 ${REDACTED}，帮我看看`);
  assert.ok(!result.text.includes('sk-abcdefgh12345678'));

  // sk-proj- 这类带段的形式同样命中。
  const proj = redactUserInput('sk-proj-ABCdef123456789xyzABCdef123456789');
  assert.equal(proj.count, 1);
  assert.equal(proj.text, REDACTED);
});

test('redactUserInput 遮掉 GitHub 各类令牌', () => {
  const tokens = [
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'gho_abcdefghijklmnopqrstuvwxyz0123456789',
    'ghu_abcdefghijklmnopqrstuvwxyz0123456789',
    'ghs_abcdefghijklmnopqrstuvwxyz0123456789',
    'ghr_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefghijklmnop_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghij',
  ];
  for (const token of tokens) {
    const result = redactUserInput(`token: ${token}`);
    assert.ok(result.count >= 1, `应遮掉：${token}`);
    assert.ok(!result.text.includes(token), `原文不应残留：${token}`);
    assert.ok(result.types.includes('github'));
  }
});

test('redactUserInput 遮掉 Bearer 与 Authorization 头', () => {
  const bearer = redactUserInput('curl -H "Bearer abcdefghijklmnop"');
  assert.equal(bearer.count, 1);
  assert.equal(bearer.text, `curl -H "Bearer ${REDACTED}"`);

  const header = redactUserInput('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop');
  assert.equal(header.count, 1);
  assert.deepEqual(header.types, ['authorization']);
  assert.equal(header.text, `Authorization: ${REDACTED}`);

  const basic = redactUserInput('authorization: Basic dXNlcjpwYXNzd29yZA==');
  assert.equal(basic.count, 1);
  assert.ok(!basic.text.includes('dXNlcjpwYXNzd29yZA=='));
});

test('redactUserInput 遮掉 key=value 形式的凭据并保留字段名', () => {
  const cases = [
    ['api_key=abcdef1234567890', 'api_key'],
    ['apikey: "abcdef1234567890"', 'apikey'],
    ['token=abcdef1234567890', 'token'],
    ['"access_token": "abcdef1234567890"', 'access_token'],
    ['client_secret = abcdef1234567890', 'client_secret'],
    ['password=hunter2hunter2', 'password'],
  ];
  for (const [input, field] of cases) {
    const result = redactUserInput(input);
    assert.ok(result.count >= 1, `应遮掉：${input}`);
    assert.ok(result.text.includes(field), `应保留字段名：${field}`);
    assert.ok(result.text.includes(REDACTED));
    assert.ok(!result.text.includes('abcdef1234567890'));
    assert.ok(!result.text.includes('hunter2hunter2'));
  }
});

test('redactUserInput 遮掉 AWS / Google / JWT / 常见服务令牌 / 长随机串', () => {
  const cases = [
    [['AKIA', 'IOSFODNN7EXAMPLE'].join(''), 'aws'],
    [['AIza', 'SyA1234567890abcdefghijklmnopqrstuvw'].join(''), 'google'],
    ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'jwt'],
    [['xoxb', '123456789012', 'abcdefghijklmnop'].join('-'), 'service-token'],
    [['npm', 'abcdefghijklmnopqrstuvwxyz012345'].join('_'), 'service-token'],
    [['sk', 'live', 'abcdefghij1234567890'].join('_'), 'service-token'],
    // 没有固定前缀的小写+数字长串（Anthropic 风格、base32 令牌）由兜底规则盖到。
    ['a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6', 'long-key'],
    ['xY9aB3cD4eF5gH6iJ7kL8mN9oP0qR1sT2uV3wX4yZ5', 'long-key'],
  ];
  for (const [secret, type] of cases) {
    const result = redactUserInput(`日志里出现了 ${secret} 请帮我看`);
    assert.ok(result.count >= 1, `应遮掉：${secret}`);
    assert.ok(result.types.includes(type), `应归类为 ${type}：${secret}`);
    assert.ok(!result.text.includes(secret), `原文不应残留：${secret}`);
  }
});

test('redactUserInput 一次输入里的多处密钥全部计数并归类', () => {
  const result = redactUserInput(
    'sk-abcdefgh12345678 和 ghp_abcdefghijklmnopqrstuvwxyz0123456789 还有 Bearer abcdefghijklmnop',
  );
  assert.equal(result.count, 3);
  assert.equal(result.text, `${REDACTED} 和 ${REDACTED} 还有 Bearer ${REDACTED}`);
  assert.deepEqual([...result.types].sort(), ['bearer', 'github', 'openai']);
});

test('redactUserInput 对已脱敏文本幂等，不会重复计数', () => {
  const once = redactUserInput('key sk-abcdefgh12345678');
  const twice = redactUserInput(once.text);
  assert.equal(twice.count, 0);
  assert.equal(twice.text, once.text);
});

// ---------- redact.js：正常报错文本不误伤 ----------

test('redactUserInput 不误伤普通报错、路径、版本号与界面文案', () => {
  const safe = [
    '打开设置 → 连接，填入接口地址，然后点测试消息。',
    'TypeError: Cannot read properties of undefined (reading "chat")\n    at Object.generate (openai.js:6172:15)',
    'src/endpoints/backends/chat-completions.js:2072',
    'SillyTavern 1.19.0 版本，npm 10.8.2',
    'Error: connect ECONNREFUSED 127.0.0.1:4610',
    '完成度 75%，耗时 1234567890 毫秒',
    'max_tokens: 4096',
    // 文档与示例里常见的占位值不是密钥：遮掉只会让用户困惑。
    'api_key=your-api-key-here',
    'api_key=YOUR_API_KEY',
    'apikey=your_key',
    'token={{TOKEN}}',
    'password: null',
    'token: undefined',
    'secret=changeme',
  ];
  for (const text of safe) {
    const result = redactUserInput(text);
    assert.equal(result.count, 0, `不应误伤：${text}`);
    assert.deepEqual(result.types, []);
    assert.equal(result.text, text);
    assert.equal(hasSuspectedSecret(text), false);
  }
});

test('redactUserInput 不遮 git 提交哈希、UUID 与 URL 里的哈希', () => {
  // 40 位十六进制是 git 提交哈希：本产品回答里的固定提交链接正依赖它，遮掉会毁掉引用。
  const commit = '7e8663cd9c184a550b37238218bdd32c6efc68e9';
  assert.equal(redactUserInput(`commit ${commit} fixed`).count, 0);
  assert.equal(redactUserInput(`id 550e8400-e29b-41d4-a716-446655440000 not found`).count, 0);
  assert.equal(
    redactUserInput(`https://github.com/SillyTavern/SillyTavern/blob/${commit}/src/x.js`).count,
    0,
  );
});

test('redactUserInput 对空值与非字符串安全返回', () => {
  for (const value of ['', null, undefined, 42, {}]) {
    const result = redactUserInput(value);
    assert.equal(result.count, 0);
    assert.deepEqual(result.types, []);
    assert.equal(typeof result.text, 'string');
  }
});

test('redactUserInput 每次调用互不干扰（/g 正则的 lastIndex 不串）', () => {
  const text = 'sk-abcdefgh12345678 与 sk-zyxwvuts12345678';
  const first = redactUserInput(text);
  const second = redactUserInput(text);
  assert.deepEqual(first, second);
  assert.equal(first.count, 2);
});

// ---------- markdown.js：块级解析 ----------

test('parseMarkdownBlocks 解析 # / ## / ### 标题与段落', () => {
  const blocks = parseMarkdownBlocks(['# 一级', '## 二级', '### 三级', '', '正文第一行', '正文第二行'].join('\n'));
  assert.deepEqual(blocks, [
    { type: 'heading', level: 1, text: '一级' },
    { type: 'heading', level: 2, text: '二级' },
    { type: 'heading', level: 3, text: '三级' },
    { type: 'paragraph', lines: ['正文第一行', '正文第二行'] },
  ]);
});

test('parseMarkdownBlocks 解析无序与有序列表，续行并入上一项', () => {
  const unordered = parseMarkdownBlocks(['- 第一项', '* 第二项', '  续行', '', '1. 有序一', '2. 有序二'].join('\n'));
  assert.deepEqual(unordered, [
    {
      type: 'list',
      ordered: false,
      items: [
        { text: '第一项', lines: [] },
        { text: '第二项', lines: ['续行'] },
      ],
    },
    {
      type: 'list',
      ordered: true,
      items: [
        { text: '有序一', lines: [] },
        { text: '有序二', lines: [] },
      ],
    },
  ]);
});

test('parseMarkdownBlocks 解析围栏代码块，内部 # 与 - 不当标题或列表', () => {
  const blocks = parseMarkdownBlocks(
    ['正文', '```js', 'const a = 1;', '# 这不是标题', '- 这不是列表', '```', '之后'].join('\n'),
  );
  assert.deepEqual(blocks, [
    { type: 'paragraph', lines: ['正文'] },
    { type: 'code', lang: 'js', code: 'const a = 1;\n# 这不是标题\n- 这不是列表' },
    { type: 'paragraph', lines: ['之后'] },
  ]);

  // ~~~ 围栏与未闭合围栏都照实输出正文。
  assert.deepEqual(parseMarkdownBlocks('~~~\nplain\n~~~'), [{ type: 'code', lang: null, code: 'plain' }]);
  assert.deepEqual(parseMarkdownBlocks('```\nnot closed'), [{ type: 'code', lang: null, code: 'not closed' }]);
});

test('parseMarkdownBlocks 对空输入与非字符串返回空数组', () => {
  assert.deepEqual(parseMarkdownBlocks(''), []);
  assert.deepEqual(parseMarkdownBlocks(null), []);
  assert.deepEqual(parseMarkdownBlocks(undefined), []);
  assert.deepEqual(parseMarkdownBlocks(42), []);
  // CRLF 归一化。
  assert.deepEqual(parseMarkdownBlocks('a\r\nb'), [{ type: 'paragraph', lines: ['a', 'b'] }]);
});

// ---------- markdown.js：行内解析与注入拒绝 ----------

test('parseInlineTokens 解析行内代码、加粗与安全链接', () => {
  assert.deepEqual(parseInlineTokens('看 `src/a.js:12` 与 **重点**，链接 [文档](https://example.com/a?b=1)'), [
    { type: 'text', text: '看 ' },
    { type: 'code', text: 'src/a.js:12' },
    { type: 'text', text: ' 与 ' },
    { type: 'strong', text: '重点' },
    { type: 'text', text: '，链接 ' },
    { type: 'link', text: '文档', url: 'https://example.com/a?b=1' },
  ]);
  // http 也放行。
  assert.deepEqual(parseInlineTokens('[a](http://example.com)'), [
    { type: 'link', text: 'a', url: 'http://example.com' },
  ]);
  // 反引号里的内容不解析加粗与链接。
  assert.deepEqual(parseInlineTokens('`**not bold** [x](https://a.com)`'), [
    { type: 'code', text: '**not bold** [x](https://a.com)' },
  ]);
});

test('parseInlineTokens 把 javascript: / data: 链接降级为纯文本', () => {
  const tokens = parseInlineTokens('[点我](javascript:alert(1))');
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].type, 'text');
  assert.equal(tokens[0].text, '[点我](javascript:alert(1))');

  const data = parseInlineTokens('[x](data:text/html,<script>alert(1)</script>)');
  assert.ok(data.every((token) => token.type === 'text'), 'data: 链接不应生成 link token');

  // 混合输入里只有安全链接成 token，其余原样保留。
  const mixed = parseInlineTokens('[好](https://ok.example) 与 [坏](javascript:alert(1))');
  assert.deepEqual(mixed, [
    { type: 'link', text: '好', url: 'https://ok.example' },
    { type: 'text', text: ' 与 [坏](javascript:alert(1))' },
  ]);
});

test('parseInlineTokens 把 <script> 与事件属性原样当作文本', () => {
  const tokens = parseInlineTokens('<script>alert(1)</script><img src=x onerror=alert(1)>');
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].type, 'text');
  assert.equal(tokens[0].text, '<script>alert(1)</script><img src=x onerror=alert(1)>');
});

test('isSafeLinkUrl 只放行 http 与 https，其余协议一律拒绝', () => {
  assert.deepEqual(ALLOWED_LINK_PROTOCOLS, ['http:', 'https:']);
  for (const url of ['https://a.com/x?y=1#z', 'http://a.com']) {
    assert.equal(isSafeLinkUrl(url), true, url);
  }
  for (const url of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://a.com',
    '//evil.com',
    '/relative/path',
    'relative/path',
    '',
    '   ',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isSafeLinkUrl(url), false, String(url));
  }
});

// ---------- markdown.js：DOM 渲染（注入一个最小的 document 替身） ----------

/** 够 renderMarkdown 用的最小 document 替身：只有 createElement / createTextNode。 */
function fakeDocument() {
  const make = (tagName) => {
    const node = {
      nodeType: 1,
      tagName,
      className: '',
      style: {},
      children: [],
      attributes: {},
      listeners: {},
      /** 与真实 DOM 一致：textContent 递归拼接所有后代文字。 */
      get textContent() {
        return node.children.map((child) => child.textContent).join('');
      },
      set textContent(value) {
        // 真实 DOM 里赋值会清空子节点；渲染模块只在空节点上这样用。
        node.children = [{ nodeType: 'text', textContent: String(value) }];
      },
    };
    for (const name of ['href', 'target', 'rel']) {
      Object.defineProperty(node, name, {
        get: () => node.attributes[name],
        set: (value) => {
          node.attributes[name] = value;
        },
      });
    }
    node.setAttribute = (name, value) => {
      node.attributes[name] = value;
    };
    node.getAttribute = (name) => node.attributes[name];
    node.appendChild = (child) => {
      node.children.push(child);
      return child;
    };
    node.addEventListener = (type, handler) => {
      node.listeners[type] = handler;
    };
    return node;
  };
  return {
    createElement: (tagName) => make(tagName),
    createTextNode: (text) => ({ nodeType: 'text', textContent: String(text) }),
  };
}

/** 递归收集 container 下所有后代元素的标签名（不含 container 自己）。 */
function tagsOf(node, out = []) {
  for (const child of node.children ?? []) {
    if (child.nodeType === 'text') continue;
    out.push(child.tagName);
    tagsOf(child, out);
  }
  return out;
}

/** 递归收集所有 a 元素的 href。 */
function hrefsOf(node, out = []) {
  if (node.nodeType === 'text') return out;
  if (node.tagName === 'a') out.push(node.attributes.href);
  for (const child of node.children ?? []) hrefsOf(child, out);
  return out;
}

test('renderMarkdown 用 DOM 创建节点渲染标题、列表、代码块与链接', () => {
  const doc = fakeDocument();
  const container = doc.createElement('div');
  renderMarkdown(
    ['## 标题', '', '- 列表项 `code`', '', '段落 **加粗** [链接](https://ok.example)', '', '```js', 'const a = 1;', '```'].join('\n'),
    doc,
    { container },
  );
  assert.deepEqual(tagsOf(container), [
    'h2',
    'ul',
    'li',
    'code',
    'p',
    'strong',
    'a',
    'div',
    'div',
    'span',
    'button',
    'pre',
    'code',
  ]);
  assert.deepEqual(hrefsOf(container), ['https://ok.example']);

  // 代码块带复制按钮；按钮文案来自 options。
  const codeBlock = container.children[3];
  assert.equal(codeBlock.tagName, 'div');
  const button = codeBlock.children[0].children[1];
  assert.equal(button.tagName, 'button');
  assert.equal(button.textContent, '复制');
  const pre = codeBlock.children[1];
  assert.equal(pre.children[0].textContent, 'const a = 1;');
});

test('renderMarkdown 不为 <script> / <img onerror> / javascript: 创建任何元素', () => {
  const doc = fakeDocument();
  const container = doc.createElement('div');
  const payload = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[点我](javascript:alert(1))',
    '<a href="javascript:alert(1)">裸链接</a>',
    '<iframe src="https://evil.example"></iframe>',
  ].join('\n');
  renderMarkdown(payload, doc, { container });

  const tags = tagsOf(container);
  for (const forbidden of ['script', 'img', 'iframe']) {
    assert.equal(tags.includes(forbidden), false, `不应创建 ${forbidden} 元素`);
  }
  // 只生成了段落及其换行，注入内容作为文字节点存在（换行是 br，textContent 里不出现 \n）。
  assert.ok(tags.every((tag) => tag === 'p' || tag === 'br'), `只应有 p / br：${tags.join(',')}`);
  assert.equal(container.textContent, payload.split('\n').join(''));
  // 没有任何可点击的危险链接。
  assert.deepEqual(hrefsOf(container), []);
});

test('renderMarkdown 源码里不含 innerHTML 等 HTML 注入写法', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/web/markdown.js', import.meta.url), 'utf8');
  // 注释里会提到这些名字，剥掉注释后再检查。
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const api of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.equal(code.includes(api), false, `渲染模块不应使用 ${api}`);
  }
});

test('renderMarkdown 缺少 document 时抛错而不是静默返回空节点', () => {
  assert.throws(() => renderMarkdown('# x', null), TypeError);
  assert.throws(() => renderMarkdown('# x', {}), TypeError);
});
