// H05 隔离/生成/统计工具的单元测试。
// 只用临时目录里虚构的小型「打包源码」，不依赖 .local/h05，不调用任何外部模型，不含任何上游内容。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { H05Error } from '../src/h05/errors.mjs';
import {
  findGuidanceLiterals,
  findGuidanceText,
  findSection,
  isolateHtml,
  isolateText,
  normalizeConfig,
  normalizeHtmlConfig,
  parseLineRef,
  parseSections,
  readIsolated,
  renderLine,
  sectionExcerpt,
  sliceByTerms,
  verifyEvidence,
  writeIsolated,
} from '../src/h05/isolate.mjs';
import {
  DEFAULT_RUN_OPTIONS,
  SAMPLE_KINDS,
  SYSTEM_PROMPTS,
  buildConfigIoMessages,
  buildFieldMessages,
  buildMessages,
  buildTroubleshootingMessages,
  buildUiActionMessages,
  collectExcerpts,
  generate,
  parseEvidenceRef,
  parseModelJson,
  renderHtmlBlocks,
  runSamples,
  verifyEvidenceRefs,
} from '../src/h05/run.mjs';
import { normalizeSamples } from '../src/h05/config.mjs';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  KIND_GROUPS,
  KIND_GROUP_LABELS,
  normalizeAudit,
  normalizeAuditEntry,
  renderSummaryMarkdown,
  summarize,
} from '../src/h05/stats.mjs';
import { parseArgs } from '../src/h05/cli.mjs';

// 逐行编号的固定输入：行号从 1 起，断言里直接引用这些常量，避免手数行号。
const FIXTURE_LINES = [
  '// header comment',
  'var boot = 1;',
  '',
  '// utils/settings.js',
  'function readF1(s) {',
  '  // 作者注释：f1 默认开启',
  '  if (s.f1 === "true") return "on";',
  '  return "off";',
  '}',
  '',
  '// utils/answers.js',
  'var Answers = {',
  '  f1: "f1 是开关，关闭后不会生成图片。",',
  '  f2: "f2 控制间隔。",',
  '};',
  '',
  '// utils/engine.js',
  'function run(s) {',
  '  const interval = s.f2 || 100;',
  '  console.warn("请先检查接口地址是否填写正确，然后再试。");',
  '  return readF1(s) + interval;',
  '}',
  '',
];
const L = {
  headerComment: 1,
  boot: 2,
  blank1: 3,
  settingsMarker: 4,
  readF1: 5,
  authorComment: 6,
  f1Branch: 7,
  returnOff: 8,
  closeSettings: 9,
  blank2: 10,
  answersMarker: 11,
  answersEnd: 16,
  engineMarker: 17,
  run: 18,
  interval: 19,
  warn: 20,
  call: 21,
  closeEngine: 22,
};
const FIXTURE = FIXTURE_LINES.join('\n');

function isolateFixture(overrides = {}) {
  return isolateText(FIXTURE, {
    source: 'fixture.js',
    excludeSectionPatterns: ['answers'],
    ...overrides,
  });
}

test('parseSections：识别区段注释并把文件头单独成段', () => {
  const { lines, sections } = parseSections(FIXTURE);
  assert.equal(lines.length, FIXTURE_LINES.length);
  assert.deepEqual(
    sections.map((s) => [s.name, s.start, s.end]),
    [
      ['（文件头）', 1, L.blank1],
      ['utils/settings.js', L.settingsMarker, L.blank2],
      ['utils/answers.js', L.answersMarker, L.answersEnd],
      ['utils/engine.js', L.engineMarker, FIXTURE_LINES.length],
    ],
  );
  assert.deepEqual(parseSections('const a = 1;\n').sections, [{ name: '（文件头）', start: 1, end: 2 }]);
  assert.throws(() => parseSections(null), (err) => err instanceof H05Error && err.code === 'INVALID_SOURCE');
});

test('normalizeConfig：缺 source、越界行范围、类型错误都拒绝', () => {
  assert.throws(() => normalizeConfig({}), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig(null), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', exclude: [{ start: 5, end: 3, reason: 'x' }] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', exclude: [{ start: 0, end: 3, reason: 'x' }] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', exclude: [{ start: 1, end: 3 }] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', excludeSectionPatterns: [''] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', stripComments: 'yes' }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeConfig({ source: 'a.js', maxLineLength: 0 }), (err) => err.code === 'INVALID_CONFIG');
  assert.equal(normalizeConfig({ source: 'a.js' }).guidanceMinCjk, 12);
});

test('isolateText：按区段名剔除答案表，保留原始行号并剥离整行注释', () => {
  const isolated = isolateFixture();
  const kept = isolated.lines.map((line) => line.n);
  assert.deepEqual(kept, [
    L.boot,
    L.blank1,
    L.settingsMarker,
    L.readF1,
    L.f1Branch,
    L.returnOff,
    L.closeSettings,
    L.blank2,
    L.engineMarker,
    L.run,
    L.interval,
    L.warn,
    L.call,
    L.closeEngine,
    FIXTURE_LINES.length,
  ]);
  assert.equal(isolated.totalLines, FIXTURE_LINES.length);
  // 被剥离的是两条整行注释（文件头注释与作者注释）；区段标记行是打包路径，保留下来便于定位来源。
  assert.equal(isolated.manifest.strippedComments, 2);
  assert.ok(!isolated.lines.some((line) => line.n === L.headerComment || line.n === L.authorComment));
  assert.ok(isolated.lines.some((line) => line.n === L.engineMarker && line.text === '// utils/engine.js'));
  assert.equal(isolated.manifest.excludedLines, L.answersEnd - L.answersMarker + 1);
  assert.deepEqual(isolated.manifest.excludedRanges, [
    { start: L.answersMarker, end: L.answersEnd, reason: 'section:answers' },
  ]);
  const answers = isolated.sections.find((s) => s.name === 'utils/answers.js');
  assert.equal(answers.excluded, true);
  assert.equal(answers.kept, 0);
  const engine = isolated.sections.find((s) => s.name === 'utils/engine.js');
  assert.equal(engine.kept, 7);
  // 隔离后文本里不出现答案表里的句子。
  assert.ok(!isolated.lines.some((line) => line.text.includes('f1 是开关')));
  assert.ok(isolated.lines.some((line) => line.n === L.readF1 && line.text.includes('function readF1')));
});

test('isolateText：显式行范围剔除，且不越界到文件之外', () => {
  const isolated = isolateFixture({
    excludeSectionPatterns: [],
    exclude: [
      { start: L.answersMarker, end: L.answersEnd, reason: '答案表' },
      { start: L.warn, end: 999, reason: '越界也只删到末行' },
    ],
  });
  assert.deepEqual(isolated.manifest.excludedRanges, [
    { start: L.answersMarker, end: L.answersEnd, reason: '答案表' },
    { start: L.warn, end: FIXTURE_LINES.length, reason: '越界也只删到末行' },
  ]);
  assert.ok(!isolated.lines.some((line) => line.n >= L.answersMarker && line.n <= L.answersEnd));
  assert.ok(isolated.lines.some((line) => line.n === L.interval));
  assert.ok(!isolated.lines.some((line) => line.n === L.warn));
});

test('isolateText：关闭剥离注释后作者注释留在隔离输入里', () => {
  const isolated = isolateFixture({ stripComments: false });
  assert.ok(isolated.lines.some((line) => line.n === L.authorComment && line.text.includes('作者注释')));
  assert.equal(isolated.manifest.strippedComments, 0);
});

test('findGuidanceLiterals：只标出带指引措辞的长中文字面量', () => {
  assert.ok(findGuidanceLiterals('console.warn("请先检查接口地址是否填写正确，然后再试。");'));
  // 纯标签、纯英文、含中文但没有指引词，都不标。
  assert.equal(findGuidanceLiterals('toastr.error("保存失败");'), null);
  assert.equal(findGuidanceLiterals('const label = "生图后端";'), null);
  assert.equal(findGuidanceLiterals('throw new Error("endpoint returned HTML instead of a zip archive");'), null);
  // 转义写法同样识别。
  assert.ok(findGuidanceLiterals('msg = "\\u8BF7\\u5148\\u68C0\\u67E5\\u63A5\\u53E3\\u5730\\u5740\\u662F\\u5426\\u586B\\u5199\\u6B63\\u786E";'));
});

test('isolateText：存疑行进入 manifest.flagged，且保留在隔离输入里', () => {
  const isolated = isolateFixture();
  assert.equal(isolated.manifest.flaggedGuidanceLines, 1);
  assert.deepEqual(isolated.manifest.flagged[0].n, L.warn);
  assert.ok(isolated.lines.some((line) => line.n === L.warn));
  const off = isolateFixture({ flagGuidanceLiterals: false });
  assert.equal(off.manifest.flaggedGuidanceLines, 0);
});

test('renderLine：超长行截断并注明原长度', () => {
  const long = { n: 7, text: 'x'.repeat(30) };
  assert.equal(renderLine(long, { maxLineLength: 10 }), `L7: ${'x'.repeat(10)} …[截断，原行 30 字符]`);
  assert.equal(renderLine({ n: 7, text: 'short' }), 'L7: short');
});

test('sliceByTerms：按关键词取窗口、相邻合并、按预算裁剪', () => {
  const isolated = isolateFixture();
  // f1 命中三行：readF1 的声明与分支相邻，合并成一个窗口；调用处单独成一个窗口。
  const sliced = sliceByTerms(isolated, ['f1'], { context: 1, maxLines: 100 });
  assert.deepEqual(sliced.lines.map((line) => line.n), [
    L.settingsMarker,
    L.readF1,
    L.f1Branch,
    L.returnOff,
    L.warn,
    L.call,
    L.closeEngine,
  ]);
  assert.equal(sliced.hits, 3);
  assert.equal(sliced.truncated, false);
  assert.deepEqual(sliced.windows, [
    { startLine: L.settingsMarker, endLine: L.returnOff, score: 1 },
    { startLine: L.warn, endLine: L.closeEngine, score: 1 },
  ]);

  // 预算只够一个窗口：同分时取行号靠前的那个，另一个如实标为截断。
  const tight = sliceByTerms(isolated, ['f1'], { context: 1, maxLines: 4 });
  assert.deepEqual(tight.lines.map((line) => line.n), [L.settingsMarker, L.readF1, L.f1Branch, L.returnOff]);
  assert.equal(tight.truncated, true);

  // 命中关键词种类多的窗口优先：readF1 声明行同时含 f1 与 readf1，调用处只含 readf1。
  // context 为 0 时相邻命中行仍合并成一个窗口。
  const ranked = sliceByTerms(isolated, ['f1', 'readf1'], { context: 0, maxLines: 3 });
  assert.deepEqual(ranked.lines.map((line) => line.n), [L.readF1, L.f1Branch, L.call]);

  // 预算连一个窗口都放不下时，至少给出命中行本身。
  const tiny = sliceByTerms(isolated, ['f1'], { context: 3, maxLines: 1 });
  assert.deepEqual(tiny.lines.map((line) => line.n), [L.readF1]);
  assert.equal(tiny.truncated, true);

  assert.deepEqual(sliceByTerms(isolated, ['不存在的词']).lines, []);
  assert.deepEqual(sliceByTerms(isolated, []).lines, []);
  assert.throws(() => sliceByTerms(null, ['f1']), (err) => err.code === 'INVALID_ISOLATED');
});

test('findSection / sectionExcerpt：精确、后缀、唯一包含；歧义与缺失报错', () => {
  const isolated = isolateFixture();
  assert.equal(findSection(isolated, 'utils/engine.js').start, L.engineMarker);
  assert.equal(findSection(isolated, 'engine.js').start, L.engineMarker);
  assert.equal(findSection(isolated, 'settings').start, L.settingsMarker);
  assert.throws(() => findSection(isolated, 'nope'), (err) => err.code === 'SECTION_NOT_FOUND');
  assert.throws(() => findSection(isolated, 'utils/'), (err) => err.code === 'SECTION_AMBIGUOUS');
  assert.throws(() => findSection(isolated, ''), (err) => err.code === 'SECTION_NOT_FOUND');

  const full = sectionExcerpt(isolated, 'utils/engine.js');
  assert.equal(full.lines.length, 7);
  assert.equal(full.truncated, false);
  // 区段比预算大时只给命中行及其上下文：context 为 0 时就是命中行本身。
  const capped = sectionExcerpt(isolated, 'utils/engine.js', { maxLines: 3, context: 0, terms: ['f2'] });
  assert.deepEqual(capped.lines.map((line) => line.n), [L.interval]);
  assert.equal(capped.total, 7);
  assert.equal(capped.truncated, true);
  // 没有关键词命中时退回区段前 N 行，不假装覆盖全段。
  const head = sectionExcerpt(isolated, 'utils/engine.js', { maxLines: 2, terms: ['不存在的词'] });
  assert.deepEqual(head.lines.map((line) => line.n), [L.engineMarker, L.run]);
  assert.equal(head.truncated, true);
});

test('parseLineRef / verifyEvidence：行号引用按保留行核实', () => {
  assert.deepEqual(parseLineRef('L12'), { start: 12, end: 12 });
  assert.deepEqual(parseLineRef(' L12-15 '), { start: 12, end: 15 });
  assert.deepEqual(parseLineRef('L12-L15'), { start: 12, end: 15 });
  assert.equal(parseLineRef('12'), null);
  assert.equal(parseLineRef('L15-12'), null);
  assert.equal(parseLineRef('Labc'), null);
  assert.equal(parseLineRef(12), null);

  const isolated = isolateFixture();
  const inAnswers = L.answersMarker + 1;
  const check = verifyEvidence(isolated, [
    `L${L.readF1}`,
    `L${L.settingsMarker}-${L.closeSettings}`,
    `L${inAnswers}`,
    `L${L.authorComment}`,
    'L999',
    `L${L.returnOff}-${L.answersMarker + 2}`,
    'bad',
  ]);
  assert.deepEqual(check.valid.map((item) => [item.ref, item.crossesExcluded]), [
    [`L${L.readF1}`, false],
    [`L${L.settingsMarker}-${L.closeSettings}`, true], // 区间跨过被剥离的注释行
  ]);
  assert.deepEqual(check.invalid, [
    { ref: `L${inAnswers}`, reason: 'EXCLUDED' },
    { ref: `L${L.authorComment}`, reason: 'STRIPPED' },
    { ref: 'L999', reason: 'OUT_OF_RANGE' },
    // 区间末端落在被剔除的答案表里：整条引用不通过，不把它当成「部分可证」。
    { ref: `L${L.returnOff}-${L.answersMarker + 2}`, reason: 'EXCLUDED' },
    { ref: 'bad', reason: 'FORMAT' },
  ]);
  assert.deepEqual(verifyEvidence(isolated, null), { valid: [], invalid: [] });
});

test('verifyEvidence：传入 shown 时，没给模型看过的行号一律不通过', () => {
  const isolated = isolateFixture();
  const shown = [L.readF1, L.f1Branch, L.returnOff, L.interval];
  const check = verifyEvidence(
    isolated,
    [
      `L${L.readF1}`,
      `L${L.call}`, // 保留行，但没发给模型
      `L${L.readF1}-${L.f1Branch}`,
      `L${L.f1Branch}-${L.returnOff}`,
      `L${L.readF1}-${L.interval}`, // 两端都看过，但中间有缺口
      `L${inAnswers}`, // 既被剔除也没给模型看过：剔除优先
    ],
    { shown },
  );
  assert.deepEqual(check.valid.map((item) => [item.ref, item.crossesExcluded, item.notFullyShown]), [
    [`L${L.readF1}`, false, false],
    // L5-L7 中间夹着被剥离的作者注释行（L6）：仍是保留行区间，但如实标出缺口。
    [`L${L.readF1}-${L.f1Branch}`, true, false],
    [`L${L.f1Branch}-${L.returnOff}`, false, false],
    // 两端都看过，中间既有被剥离的注释也有没发给模型的行。
    [`L${L.readF1}-${L.interval}`, true, true],
  ]);
  assert.deepEqual(check.invalid, [
    { ref: `L${L.call}`, reason: 'NOT_SHOWN' },
    { ref: `L${inAnswers}`, reason: 'EXCLUDED' },
  ]);
  // 不传 shown（老记录）时行为不变：只看隔离输入。
  assert.deepEqual(verifyEvidence(isolated, [`L${L.call}`]).invalid, []);
  assert.equal(verifyEvidence(isolated, [`L${L.call}`], { shown: null }).valid.length, 1);
});

test('writeIsolated / readIsolated：落盘后可原样读回；缺失与损坏如实报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-'));
  const isolated = isolateFixture();
  const { textPath, jsonPath } = writeIsolated(isolated, dir);
  const text = fs.readFileSync(textPath, 'utf8');
  assert.ok(text.includes(`L${L.readF1}: function readF1(s) {`));
  assert.ok(!text.includes('f1 是开关'));
  const back = readIsolated(dir, 'fixture.js');
  assert.deepEqual(back.lines, isolated.lines);
  assert.equal(back.manifest.excludedLines, L.answersEnd - L.answersMarker + 1);
  fs.writeFileSync(jsonPath, '{not json');
  assert.throws(() => readIsolated(dir, 'fixture.js'), (err) => err.code === 'ISOLATED_INVALID');
  assert.throws(() => readIsolated(dir, 'other.js'), (err) => err.code === 'ISOLATED_NOT_FOUND');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collectExcerpts：区段与关键词片段合并、去重、按行号排序', () => {
  const isolated = isolateFixture();
  const result = collectExcerpts(isolated, { sections: ['utils/engine.js'], terms: ['f1'] }, { maxLinesPerSample: 100 });
  const numbers = result.lines.map((line) => line.n);
  assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b));
  assert.ok(numbers.includes(L.readF1) && numbers.includes(L.interval));
  assert.deepEqual(result.sources.map((s) => s.kind), ['section', 'terms']);
  assert.equal(result.truncated, false);

  const capped = collectExcerpts(isolated, { sections: ['utils/engine.js'], terms: ['f1'] }, { maxLinesPerSample: 4 });
  assert.ok(capped.lines.length <= 4);
  assert.equal(capped.truncated, true);

  // 未知区段跳过，不让整批失败：只剩关键词窗口（f2 命中处上下各 6 行）。
  const missing = collectExcerpts(isolated, { sections: ['does/not/exist.js'], terms: ['f2'] });
  assert.deepEqual(missing.lines.map((line) => line.n), [
    L.f1Branch,
    L.returnOff,
    L.closeSettings,
    L.blank2,
    L.engineMarker,
    L.run,
    L.interval,
    L.warn,
    L.call,
    L.closeEngine,
    FIXTURE_LINES.length,
  ]);
  assert.deepEqual(missing.sources.map((source) => source.kind), ['terms']);
});

test('buildFieldMessages / buildTroubleshootingMessages：只带隔离片段与问题，要求 JSON 输出', () => {
  const isolated = isolateFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1', 'f2'] });
  const field = buildFieldMessages({ key: 'f1', question: 'f1 是干嘛的？' }, excerpts);
  assert.equal(field[0].role, 'system');
  assert.match(field[0].content, /JSON/);
  // 关键实验控制：只许引用片段里出现过的行号，且答案长度有上限（否则会被 max_tokens 截断）。
  assert.match(field[0].content, /只能引用下面片段里出现过的行号/);
  assert.match(field[0].content, /最多给 5 条 evidence/);
  assert.match(field[1].content, /字段标识（代码里的键名）：f1/);
  assert.match(field[1].content, new RegExp(`L${L.readF1}: function readF1`));
  assert.ok(!field[1].content.includes('f1 是开关'));
  assert.ok(!field[1].content.includes('作者注释'));

  const trouble = buildTroubleshootingMessages({ symptom: '没有出图', context: '后端是 engine' }, excerpts);
  assert.match(trouble[0].content, /只能引用下面片段里出现过的行号/);
  assert.match(trouble[0].content, /最多给 4 条 provableCauses/);
  assert.match(trouble[1].content, /用户描述的故障现象：没有出图/);
  assert.match(trouble[1].content, /用户补充的环境信息：后端是 engine/);
  const noContext = buildTroubleshootingMessages({ symptom: '没有出图' }, excerpts);
  assert.ok(!noContext[1].content.includes('用户补充的环境信息'));
});

test('parseModelJson：容忍围栏与前后多余文字；非对象返回 null', () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseModelJson('```json\n{"a": 2}\n```'), { a: 2 });
  assert.deepEqual(parseModelJson('好的：\n{"a": 3}\n以上。'), { a: 3 });
  assert.deepEqual(parseModelJson('{"a": "}"}'), { a: '}' });
  assert.equal(parseModelJson('[1,2]'), null);
  assert.equal(parseModelJson('完全不是 JSON'), null);
  assert.equal(parseModelJson(null), null);
});

function fakeFetch(payload, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (!ok) return { ok: false, status, text: async () => payload };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  return { fetchImpl, calls };
}

const inAnswers = L.answersMarker + 1;

const FIELD_REPLY = {
  choices: [{ message: { content: '```json\n' + JSON.stringify({
    meaning: 'f1 是开关',
    defaultValue: null,
    constraints: ['取 "true" 或其他'],
    effect: ['run 时读取（L18-19）'],
    evidence: [{ line: 'L7', claim: '判断是否为 true' }, { line: 'L12', claim: '伪造的答案表行' }],
    needsExternal: ['用户当前值'],
    unverified: [],
  }) + '\n```' } }],
  usage: { total_tokens: 321 },
};

test('generate：请求不带工具、不带完整仓库；证据行号按隔离输入核实', async () => {
  const isolated = isolateFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1'] });
  const { fetchImpl, calls } = fakeFetch(FIELD_REPLY);
  const record = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'test-key-not-real', model: 'mock-model' },
    kind: 'field',
    sample: { id: 'F01', key: 'f1', question: 'f1 是什么？' },
    excerpts,
    isolated,
    fetchImpl,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer test-key-not-real');
  assert.equal(calls[0].body.tools, undefined);
  assert.equal(calls[0].body.tool_choice, undefined);
  assert.equal(calls[0].body.model, 'mock-model');
  assert.equal(calls[0].body.temperature, 0);
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(record.parsed, true);
  assert.equal(record.data.meaning, 'f1 是开关');
  assert.deepEqual(record.evidenceRefs, [`L${L.f1Branch}`, `L${inAnswers}`, `L${L.run}-${L.interval}`]);
  // 引用落在被剔除的答案表里，必须被判为不通过。
  assert.deepEqual(record.evidenceCheck.invalid, [{ ref: `L${inAnswers}`, reason: 'EXCLUDED' }]);
  assert.equal(record.evidenceCheck.valid.length, 2);
  // 记录里存下实际发给模型的行号，供事后复核「模型是否真的看到过这一行」。
  assert.deepEqual(record.shownLines, excerpts.lines.map((line) => line.n));
  assert.equal(record.truncated, false);
  assert.equal(record.finishReason, null);
  // 不传隔离输入时不做行号核实，如实记为 null。
  const unchecked = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    kind: 'field',
    sample: { id: 'F01', key: 'f1', question: 'q' },
    excerpts,
    fetchImpl: fakeFetch(FIELD_REPLY).fetchImpl,
  });
  assert.equal(unchecked.evidenceCheck, null);
  assert.equal(record.usage.total_tokens, 321);
  assert.equal(record.excerptLines, excerpts.lines.length);
});

test('generate：未知样本类型、HTTP 错误、非 JSON 响应都抛真实错误', async () => {
  const excerpts = { lines: [{ n: 1, text: 'x' }], sources: [], truncated: false };
  const config = { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' };
  await assert.rejects(
    () => generate({ config, kind: 'other', sample: {}, excerpts, fetchImpl: fakeFetch({}).fetchImpl }),
    (err) => err.code === 'INVALID_KIND',
  );
  await assert.rejects(
    () => generate({ config, kind: 'field', sample: {}, excerpts, fetchImpl: fakeFetch('sk-secretvalue123456 boom', { ok: false, status: 429 }).fetchImpl }),
    (err) => err.code === 'HTTP_ERROR' && !err.message.includes('sk-secretvalue123456'),
  );
  await assert.rejects(
    () => generate({ config, kind: 'field', sample: {}, excerpts, fetchImpl: fakeFetch('<html>').fetchImpl }),
    (err) => err.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () => generate({ config, kind: 'field', sample: {}, excerpts, fetchImpl: fakeFetch({ choices: [] }).fetchImpl }),
    (err) => err.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () =>
      generate({
        config,
        kind: 'field',
        sample: {},
        excerpts,
        fetchImpl: async () => {
          throw new Error('socket hang up');
        },
      }),
    (err) => err.code === 'NETWORK_ERROR',
  );
});

test('generate：模型没按 JSON 输出时如实记 parsed=false，证据列表为空', async () => {
  const { fetchImpl } = fakeFetch({ choices: [{ message: { content: '我不知道。' } }] });
  const record = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    kind: 'troubleshooting',
    sample: { id: 'T01', symptom: '没出图' },
    excerpts: { lines: [{ n: 1, text: 'x' }], sources: [], truncated: false },
    fetchImpl,
  });
  assert.equal(record.parsed, false);
  assert.equal(record.data, null);
  assert.deepEqual(record.evidenceRefs, []);
});

test('generate：输出被 max_tokens 截断时如实记 truncated，并按 shown 核实行号', async () => {
  const isolated = isolateFixture();
  // 只发 readF1 附近的片段：调用处（L21）保留在隔离输入里，但不在本次片段里。
  const excerpts = { lines: isolated.lines.filter((line) => line.n >= L.settingsMarker && line.n <= L.returnOff), sources: [], truncated: false };
  const reply = {
    choices: [{ finish_reason: 'length', message: { content: '{"meaning":"f1","evidence":[{"line":"L7"},{"line":"L21"}]}' } }],
  };
  const record = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    kind: 'field',
    sample: { id: 'F01', key: 'f1', question: 'q' },
    excerpts,
    isolated,
    fetchImpl: fakeFetch(reply).fetchImpl,
  });
  assert.equal(record.truncated, true);
  assert.equal(record.finishReason, 'length');
  // L21 是保留行，但不在发给模型的片段里：不能算「片段可证」。
  assert.deepEqual(record.evidenceCheck.invalid, [{ ref: `L${L.call}`, reason: 'NOT_SHOWN' }]);
  assert.deepEqual(record.evidenceCheck.valid.map((item) => item.ref), [`L${L.f1Branch}`]);
});

test('normalizeSamples：必填字段、id 唯一性与字符集校验', () => {
  const good = normalizeSamples({
    fields: [{ id: 'F01', key: 'f1', question: 'q', sections: 'engine.js', terms: ['f1'] }],
    troubleshooting: [{ id: 'T01', symptom: 's' }],
  });
  assert.deepEqual(good.fields[0].sections, ['engine.js']);
  assert.deepEqual(good.fields[0].terms, ['f1']);
  assert.deepEqual(good.troubleshooting[0].terms, []);
  assert.throws(() => normalizeSamples(null), (err) => err.code === 'INVALID_SAMPLES');
  assert.throws(() => normalizeSamples({ fields: [{ key: 'f1', question: 'q' }] }), (err) => err.code === 'INVALID_SAMPLES');
  assert.throws(() => normalizeSamples({ fields: [{ id: 'F01', question: 'q' }] }), (err) => err.code === 'INVALID_SAMPLES');
  assert.throws(() => normalizeSamples({ troubleshooting: [{ id: 'T01' }] }), (err) => err.code === 'INVALID_SAMPLES');
  assert.throws(
    () => normalizeSamples({ fields: [{ id: 'X', key: 'k', question: 'q' }], troubleshooting: [{ id: 'X', symptom: 's' }] }),
    (err) => err.code === 'INVALID_SAMPLES',
  );
  assert.throws(
    () => normalizeSamples({ fields: [{ id: '../X', key: 'k', question: 'q' }] }),
    (err) => err.code === 'INVALID_SAMPLES',
  );
});

test('runSamples：逐样本落盘、失败不中断、已存在默认跳过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-run-'));
  const isolated = isolateFixture();
  const samples = normalizeSamples({
    fields: [
      { id: 'F01', key: 'f1', question: 'q1', terms: ['f1'] },
      { id: 'F02', key: 'f2', question: 'q2', terms: ['f2'] },
    ],
    troubleshooting: [{ id: 'T01', symptom: '没出图', terms: ['readF1'] }],
  });
  const events = [];
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    if (body.messages[1].content.includes('F02') || calls === 2) {
      return { ok: false, status: 500, text: async () => 'boom' };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(FIELD_REPLY) };
  };
  const results = await runSamples({
    samples,
    isolated,
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    outDir: dir,
    onEvent: (event) => events.push(event),
    fetchImpl,
  });
  // 失败记录同样带行号核实结果（没有引用，所以是空）。
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'F02.json'), 'utf8')).evidenceCheck, { valid: [], invalid: [] });
  assert.equal(calls, 3);
  assert.deepEqual(results.map((r) => [r.id, r.error]), [
    ['F01', null],
    ['F02', 'HTTP_ERROR'],
    ['T01', null],
  ]);
  assert.equal(events.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'F02.json'), 'utf8')).error.code, 'HTTP_ERROR');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'T01.json'), 'utf8')).sample.symptom, '没出图');

  // 第二次运行全部跳过，不产生新请求。
  const again = await runSamples({
    samples,
    isolated,
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    outDir: dir,
    fetchImpl,
  });
  assert.equal(calls, 3);
  assert.ok(again.every((item) => item.skipped));

  // --only 与 --force 生效。
  const forced = await runSamples({
    samples,
    isolated,
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    outDir: dir,
    only: ['F01'],
    force: true,
    fetchImpl,
  });
  assert.deepEqual(forced.map((r) => r.id), ['F01']);
  assert.equal(calls, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runSamples：缺模型配置、隔离输入里没有片段时直接报错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-run2-'));
  const isolated = isolateFixture();
  const samples = normalizeSamples({ fields: [{ id: 'F01', key: 'f1', question: 'q', terms: ['f1'] }] });
  await assert.rejects(
    () => runSamples({ samples, isolated, config: { apiBase: 'https://example.test/v1', apiKey: '', model: 'm' }, outDir: dir }),
    (err) => err.code === 'CONFIG_MISSING',
  );
  const empty = normalizeSamples({ fields: [{ id: 'F02', key: 'zz', question: 'q', terms: ['不存在的词'] }] });
  await assert.rejects(
    () => runSamples({ samples: empty, isolated, config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' }, outDir: dir }),
    (err) => err.code === 'EMPTY_EXCERPT',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DEFAULT_RUN_OPTIONS：生成请求不使用任何工具或外部检索', () => {
  assert.equal(DEFAULT_RUN_OPTIONS.temperature, 0);
  assert.ok(DEFAULT_RUN_OPTIONS.maxLinesPerSample > 0);
  assert.ok(!('tools' in DEFAULT_RUN_OPTIONS));
  assert.ok(!('maxRounds' in DEFAULT_RUN_OPTIONS));
});

test('normalizeAuditEntry：分类必须落在四类之内', () => {
  assert.equal(CATEGORIES.length, 4);
  assert.deepEqual(Object.keys(CATEGORY_LABELS).sort(), [...CATEGORIES].sort());
  const entry = normalizeAuditEntry('F01', {
    category: 'supported-correct',
    contaminated: false,
    determinableFromImplementation: true,
    claims: [{ claim: '默认关闭', verdict: 'correct' }, { claim: '随便猜的', verdict: 'bogus' }],
    extraAssertions: [{ text: '建议重启', basis: 'none' }, { text: '读的是 s.f2', basis: 'code' }],
    missing: ['取值范围'],
    authorDeviations: ['作者说关闭后不生效，实际仍读取'],
  });
  assert.equal(entry.claims[1].verdict, 'unsupported');
  assert.equal(entry.extraAssertions.length, 2);
  assert.throws(() => normalizeAuditEntry('F01', { category: 'mostly-ok' }), (err) => err.code === 'INVALID_AUDIT');
  assert.throws(() => normalizeAuditEntry('F01', null), (err) => err.code === 'INVALID_AUDIT');
  assert.throws(() => normalizeAudit(null), (err) => err.code === 'INVALID_AUDIT');
  assert.throws(() => normalizeAudit({ fields: [] }), (err) => err.code === 'INVALID_AUDIT');
});

test('summarize：四分法计数、可判定正确率、经验占比与无依据断言', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-stats-'));
  const write = (id, record) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record));
  write('F01', { id: 'F01', parsed: true, evidenceCheck: { valid: [{ ref: 'L5' }], invalid: [] } });
  write('F02', { id: 'F02', parsed: true, evidenceCheck: { valid: [], invalid: [{ ref: 'L99', reason: 'OUT_OF_RANGE' }] } });
  write('T01', { id: 'T01', parsed: false, error: { code: 'HTTP_ERROR' } });

  const audit = normalizeAudit({
    fields: {
      F01: {
        category: 'supported-correct',
        determinableFromImplementation: true,
        claims: [{ claim: 'a', verdict: 'correct' }],
        extraAssertions: [{ text: 'x', basis: 'none' }],
      },
      F02: {
        category: 'provable-wrong-or-missing',
        determinableFromImplementation: true,
        contaminated: true,
        claims: [{ claim: 'b', verdict: 'wrong' }, { claim: 'c', verdict: 'unsupported' }],
        extraAssertions: [{ text: 'y', basis: 'code' }, { text: 'z', basis: 'none' }],
        authorDeviations: ['偏差'],
      },
      F03: { category: 'needs-external', determinableFromImplementation: false, missing: ['现场日志'] },
    },
    troubleshooting: {
      T01: { category: 'undetermined', determinableFromImplementation: false },
      T02: { category: 'needs-external', determinableFromImplementation: false, extraAssertions: [{ text: 'q', basis: 'none' }] },
    },
  });
  const summary = summarize({ audit, runsDir: dir });
  assert.deepEqual(summary.fields.counts, {
    'supported-correct': 1,
    'provable-wrong-or-missing': 1,
    'needs-external': 1,
    undetermined: 0,
  });
  assert.equal(summary.fields.total, 3);
  assert.equal(summary.fields.determinable, 2);
  assert.equal(summary.fields.determinableCorrect, 1);
  assert.equal(summary.fields.determinableRate, 0.5);
  assert.equal(summary.fields.contaminated, 1);
  assert.equal(summary.fields.experienceShare, 1 / 3);
  assert.deepEqual(summary.fields.extraAssertions, { none: 2, code: 1 });
  assert.deepEqual(summary.fields.claims, { correct: 1, wrong: 1, unsupported: 1 });
  assert.equal(summary.fields.authorDeviations, 1);
  assert.equal(summary.fields.runs.ok, 2);
  assert.equal(summary.fields.runs.parsed, 2);
  assert.deepEqual(summary.fields.evidence, { valid: 1, invalid: 1 });
  // T02 没有落盘记录：如实计为未成功运行，不当成 0 断言错误。
  assert.deepEqual(summary.troubleshooting.runs, { ok: 0, parsed: 0 });
  assert.equal(summary.troubleshooting.experienceShare, 0.5);

  const md = renderSummaryMarkdown(summary);
  assert.match(md, /\| 字段说明 \| 3 \| 1 \| 1 \| 1 \| 0 \| 1 \|/);
  assert.match(md, /1\/2（50\.0%）/);
  assert.match(md, /33\.3%/);

  // 空样本组不产生 0/0 的假正确率；没有任何样本时直接说明，不渲染空表头。
  const empty = summarize({ audit: normalizeAudit({}), runsDir: dir });
  assert.equal(empty.fields.determinableRate, null);
  assert.equal(empty.fields.experienceShare, null);
  assert.equal(renderSummaryMarkdown(empty), '（核对记录里没有任何样本）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cli parseArgs：取值参数、--force 与未知参数', () => {
  assert.deepEqual(parseArgs(['--config', 'a.json', '--out', 'dir', '--force']), {
    config: 'a.json',
    out: 'dir',
    force: true,
  });
  assert.deepEqual(parseArgs(['--only', 'F01,T01']), { only: 'F01,T01' });
  assert.throws(() => parseArgs(['--config']), (err) => err.code === 'CLI_USAGE');
  assert.throws(() => parseArgs(['--config', '--out']), (err) => err.code === 'CLI_USAGE');
  assert.throws(() => parseArgs(['--bogus']), (err) => err.code === 'CLI_USAGE');
});

// ───────────────────────── HTML 隔离 ─────────────────────────
// 虚构的设置面板模板：注释、title 悬浮解释、帮助文本元素都带「作者解释」，
// 控件结构与 id / name / data-* 定位属性是模型需要的线索。
const HTML_FIXTURE_LINES = [
  '<div id="panel-demo">', // 1
  '    <!-- 作者注释：这个开关决定是否启用示例功能 -->', // 2
  '    <label for="demoEnabled">启用示例</label>', // 3
  '    <input id="demoEnabled" name="demoEnabled" type="checkbox" title="作者写的悬浮解释：打开后会请求外部服务" />', // 4
  '    <select id="demoMode" data-section-id="core">', // 5
  '        <option value="fast">快速</option>', // 6
  '        <option value="safe">稳妥</option>', // 7
  '    </select>', // 8
  '    <p class="demo-help-text">作者写的帮助正文：建议先在测试环境里验证这个模式。</p>', // 9
  '    <span class="demo-hint" data-for="demoMode">作者写的提示：请注意这里会改写配置。</span>', // 10
  '    <input id="demoToken" type="password" placeholder="作者写的占位说明：填入你的访问令牌，不要外传" />', // 11
  '    <button id="demoSave" data-action="save">保存</button>', // 12
  '</div>', // 13
  '', // 14
];
const HTML_FIXTURE = HTML_FIXTURE_LINES.join('\n');
const HL = {
  open: 1,
  comment: 2,
  label: 3,
  checkbox: 4,
  selectOpen: 5,
  optionFast: 6,
  optionSafe: 7,
  selectClose: 8,
  helpText: 9,
  hint: 10,
  token: 11,
  save: 12,
  close: 13,
  blank: 14,
};

/** 与第二轮实际使用的配置同类：剥离 title/placeholder 与帮助文本元素。 */
function isolateHtmlFixture(overrides = {}) {
  return isolateHtml(HTML_FIXTURE, {
    source: 'demo.html',
    stripAttributes: ['title', 'placeholder'],
    stripClassPatterns: ['help-text', '-hint'],
    ...overrides,
  });
}

test('normalizeHtmlConfig：缺 source、类型错误、空数组项都拒绝', () => {
  assert.throws(() => normalizeHtmlConfig({}), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig(null), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig({ source: 'a.html', stripComments: 'yes' }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig({ source: 'a.html', stripAttributes: [''] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig({ source: 'a.html', keepAttributePatterns: 'id' }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig({ source: 'a.html', stripClassPatterns: [1] }), (err) => err.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeHtmlConfig({ source: 'a.html', guidanceMinCjk: 0 }), (err) => err.code === 'INVALID_CONFIG');
  const defaults = normalizeHtmlConfig({ source: 'a.html' });
  assert.deepEqual(defaults.stripAttributes, ['title']);
  assert.deepEqual(defaults.stripClassPatterns, []);
  assert.throws(() => isolateHtml(null, { source: 'a.html' }), (err) => err.code === 'INVALID_SOURCE');
});

test('findGuidanceText：与 JS 侧同一套中文指引判定', () => {
  assert.ok(findGuidanceText('作者写的帮助正文：建议先在测试环境里验证这个模式。'));
  assert.equal(findGuidanceText('启用示例'), null);
  assert.equal(findGuidanceText('please check your endpoint before retrying'), null);
  assert.equal(findGuidanceText(null), null);
  // 转义写法同样识别。
  assert.ok(findGuidanceText('\\u8BF7\\u5148\\u68C0\\u67E5\\u63A5\\u53E3\\u5730\\u5740\\u662F\\u5426\\u586B\\u5199\\u6B63\\u786E'));
});

test('isolateHtml：剥离注释、悬浮解释属性与帮助文本元素，保留控件结构与定位属性', () => {
  const isolated = isolateHtmlFixture();
  assert.equal(isolated.totalLines, HTML_FIXTURE_LINES.length);
  assert.equal(isolated.manifest.kind, 'html');
  // HTML 侧没有区段概念，sections 恒为空；没有剔除区段，只有剥离区间。
  assert.deepEqual(isolated.sections, []);
  assert.equal(isolated.manifest.excludedLines, 0);
  assert.deepEqual(isolated.manifest.excludedRanges, []);

  const byLine = new Map(isolated.lines.map((line) => [line.n, line.text]));
  // 整行注释、整块帮助文本元素被剥离：原行有内容、剥离后只剩空白，不进隔离输入。
  for (const n of [HL.comment, HL.helpText, HL.hint]) {
    assert.ok(!byLine.has(n), `L${n} 应被剥离`);
  }
  // 控件结构完整保留，行号仍是原始行号。
  assert.equal(byLine.get(HL.open), HTML_FIXTURE_LINES[HL.open - 1]);
  assert.equal(byLine.get(HL.close), HTML_FIXTURE_LINES[HL.close - 1]);
  assert.match(byLine.get(HL.checkbox), /<input id="demoEnabled"/);
  assert.match(byLine.get(HL.selectOpen), /<select id="demoMode" data-section-id="core">/);
  assert.equal(byLine.get(HL.optionFast), HTML_FIXTURE_LINES[HL.optionFast - 1]);
  assert.equal(byLine.get(HL.save), HTML_FIXTURE_LINES[HL.save - 1]);

  // 定位属性（id / name / data-*）与 for / value 逐个保留，一个都不能少。
  const out = isolated.lines.map((line) => line.text).join('\n');
  for (const needle of [
    'id="panel-demo"', 'for="demoEnabled"', 'id="demoEnabled"', 'name="demoEnabled"',
    'id="demoMode"', 'data-section-id="core"', 'value="fast"', 'value="safe"',
    'id="demoToken"', 'type="password"', 'id="demoSave"', 'data-action="save"',
  ]) {
    assert.ok(out.includes(needle), `隔离结果应保留 ${needle}`);
  }
  // 剥离后残留的只有属性值被删掉，属性名本身不能留下半个字符。
  assert.ok(!/\btitle\s*=/.test(out));
  assert.ok(!/\bplaceholder\s*=/.test(out));
  assert.ok(!/help-text/.test(out));
  assert.ok(!/-hint/.test(out));
  // 作者解释的内容不残留。
  assert.ok(!out.includes('作者写的悬浮解释'));
  assert.ok(!out.includes('作者写的帮助正文'));
  assert.ok(!out.includes('作者写的提示'));
  assert.ok(!out.includes('作者写的占位说明'));
  assert.ok(!out.includes('作者注释'));

  assert.equal(isolated.manifest.strippedComments, 1);
  assert.equal(isolated.manifest.strippedAttributeCount, 2);
  assert.equal(isolated.manifest.strippedElementCount, 2);
  assert.deepEqual(isolated.manifest.strippedElements.map((item) => [item.n, item.tag, item.pattern]), [
    [HL.helpText, 'p', 'help-text'],
    [HL.hint, 'span', '-hint'],
  ]);
});

test('isolateHtml：剥离不改行数，原始行号映射不需要补偿', () => {
  const isolated = isolateHtmlFixture();
  // 剥离的是行内区间与整行内容，行号空间保持不变。
  const numbers = isolated.lines.map((line) => line.n);
  assert.ok(numbers.every((n) => n >= 1 && n <= HTML_FIXTURE_LINES.length));
  assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b));
  // 多行注释也不让后面的行号错位。
  const multi = isolateHtml(
    ['<div>', '  <!-- 跨行', '       注释 -->', '  <input id="after" />', '</div>', ''].join('\n'),
    { source: 'multi.html' },
  );
  assert.deepEqual(multi.lines.map((line) => line.n), [1, 4, 5, 6]);
  assert.match(multi.lines[1].text, /id="after"/);
});

test('isolateHtml：定位属性即使被配置进 stripAttributes 也一律保留', () => {
  const isolated = isolateHtmlFixture({ stripAttributes: ['title', 'placeholder', 'id', 'name', 'data-section-id'] });
  const out = isolated.lines.map((line) => line.text).join('\n');
  for (const needle of ['id="demoEnabled"', 'name="demoEnabled"', 'data-section-id="core"', 'id="demoSave"', 'data-action="save"']) {
    assert.ok(out.includes(needle), `定位属性 ${needle} 必须保留`);
  }
  // 仍然只剥离配置里那两个非定位属性。
  assert.deepEqual(isolated.manifest.strippedAttributes.map((item) => item.name), ['title', 'placeholder']);
  assert.equal(isolated.manifest.strippedAttributeCount, 2);
});

test('isolateHtml：关闭开关时什么都不剥离', () => {
  const kept = isolateHtmlFixture({ stripComments: false, stripAttributes: [], stripClassPatterns: [] });
  assert.equal(kept.lines.length, HTML_FIXTURE_LINES.length);
  assert.equal(kept.manifest.strippedComments, 0);
  assert.equal(kept.manifest.strippedAttributeCount, 0);
  assert.equal(kept.manifest.strippedElementCount, 0);
  const out = kept.lines.map((line) => line.text).join('\n');
  assert.ok(out.includes('作者写的悬浮解释'));
  assert.ok(out.includes('作者写的帮助正文'));
});

test('isolateHtml：存疑行记入 manifest.flagged，且保留在隔离输入里', () => {
  // 关闭剥离后，作者解释原样留在隔离输入里，必须被标记出来供人工判定。
  const kept = isolateHtmlFixture({ stripComments: false, stripAttributes: [], stripClassPatterns: [] });
  const flaggedLines = kept.manifest.flagged.map((item) => item.n);
  assert.ok(flaggedLines.includes(HL.checkbox));
  assert.ok(flaggedLines.includes(HL.helpText));
  assert.ok(flaggedLines.includes(HL.hint));
  assert.ok(kept.lines.some((line) => line.n === HL.helpText));
  // 开启剥离后这些解释已不在输入里，存疑行随之减少。
  const stripped = isolateHtmlFixture();
  assert.ok(stripped.manifest.flaggedGuidanceLines < kept.manifest.flaggedGuidanceLines);
  const off = isolateHtmlFixture({ flagGuidanceText: false });
  assert.equal(off.manifest.flaggedGuidanceLines, 0);
});

test('verifyEvidence：HTML 隔离下引用被剥离的行判为 EXCLUDED', () => {
  const isolated = isolateHtmlFixture();
  const check = verifyEvidence(isolated, [
    `L${HL.checkbox}`,
    `L${HL.helpText}`,
    `L${HL.comment}`,
    `L${HL.token}`,
    `L999`,
    'bad',
  ]);
  assert.deepEqual(check.valid.map((item) => item.ref), [`L${HL.checkbox}`, `L${HL.token}`]);
  assert.deepEqual(check.invalid, [
    { ref: `L${HL.helpText}`, reason: 'EXCLUDED' },
    { ref: `L${HL.comment}`, reason: 'EXCLUDED' },
    { ref: 'L999', reason: 'OUT_OF_RANGE' },
    { ref: 'bad', reason: 'FORMAT' },
  ]);
});

test('writeIsolated / readIsolated：HTML 隔离输入同样落盘并可读回', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-html-'));
  const isolated = isolateHtmlFixture();
  const { textPath, jsonPath } = writeIsolated(isolated, dir);
  const text = fs.readFileSync(textPath, 'utf8');
  assert.ok(text.includes(`L${HL.checkbox}: `));
  assert.ok(!text.includes('作者写的帮助正文'));
  const back = readIsolated(dir, 'demo.html');
  assert.deepEqual(back.lines, isolated.lines);
  assert.equal(back.manifest.kind, 'html');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ───────────────────── 新增两类产物：提示词与消息 ─────────────────────

test('SYSTEM_PROMPTS：四类产物各有一份提示词，且都不要求工具或外部检索', () => {
  assert.deepEqual(SAMPLE_KINDS, ['field', 'troubleshooting', 'ui_action', 'config_io']);
  for (const kind of SAMPLE_KINDS) {
    const prompt = SYSTEM_PROMPTS[kind];
    assert.equal(typeof prompt, 'string');
    // 关键实验控制：只许引用片段里出现过的行号、要求 JSON 输出、不提供任何工具。
    assert.match(prompt, /只能引用下面片段里出现过的行号/);
    assert.match(prompt, /只输出一个 JSON 对象/);
    // 四份提示词都不许模型让用户做写操作（措辞各自不同）。
    assert.match(prompt, /写操作/);
  }
  // 界面动作：要求触发入口、事件处理、实际效果与副作用。
  assert.match(SYSTEM_PROMPTS.ui_action, /trigger/);
  assert.match(SYSTEM_PROMPTS.ui_action, /handler/);
  assert.match(SYSTEM_PROMPTS.ui_action, /effect/);
  assert.match(SYSTEM_PROMPTS.ui_action, /sideEffects/);
  assert.match(SYSTEM_PROMPTS.ui_action, /id \/ name \/ data-\*/);
  // 设置读写入口：要求存储位置、读取、写入与权限脱敏边界。
  assert.match(SYSTEM_PROMPTS.config_io, /storage/);
  assert.match(SYSTEM_PROMPTS.config_io, /read/);
  assert.match(SYSTEM_PROMPTS.config_io, /write/);
  assert.match(SYSTEM_PROMPTS.config_io, /boundary/);
  assert.match(SYSTEM_PROMPTS.config_io, /脱敏/);
});

test('parseEvidenceRef：实现引用与带来源的控件引用都解析，格式不对返回 null', () => {
  assert.deepEqual(parseEvidenceRef('L12'), { source: null, start: 12, end: 12 });
  assert.deepEqual(parseEvidenceRef('L12-15'), { source: null, start: 12, end: 15 });
  assert.deepEqual(parseEvidenceRef('demo.html#L4'), { source: 'demo.html', start: 4, end: 4 });
  assert.deepEqual(parseEvidenceRef(' demo.html#L4-L8 '), { source: 'demo.html', start: 4, end: 8 });
  assert.equal(parseEvidenceRef('L15-12'), null);
  assert.equal(parseEvidenceRef('demo.html#12'), null);
  assert.equal(parseEvidenceRef('12'), null);
  assert.equal(parseEvidenceRef(null), null);
});

test('collectExcerpts：界面控件片段单独记账，行号不与实现文件混用', () => {
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  const result = collectExcerpts(
    isolated,
    { terms: ['f1'], htmlSources: [html], htmlTerms: ['demoEnabled'] },
    { maxLinesPerSample: 100 },
  );
  // 实现片段仍是原样的一组行号。
  assert.ok(result.lines.some((line) => line.n === L.readF1));
  // 控件片段单独成块，来源名随行号一起给出。
  assert.equal(result.htmlBlocks.length, 1);
  assert.equal(result.htmlBlocks[0].source, 'demo.html');
  assert.ok(result.htmlBlocks[0].lines.some((line) => line.n === HL.checkbox));
  assert.deepEqual(result.sources.map((s) => s.kind), ['terms', 'html']);
  // 没命中任何控件时整块跳过，不留空块。
  const noHit = collectExcerpts(isolated, { terms: ['f1'], htmlSources: [html], htmlTerms: ['不存在的控件'] }, { maxLinesPerSample: 100 });
  assert.deepEqual(noHit.htmlBlocks, []);
  // 没给 htmlSources 时与第一轮行为完全一致。
  const plain = collectExcerpts(isolated, { terms: ['f1'] }, { maxLinesPerSample: 100 });
  assert.deepEqual(plain.htmlBlocks, []);
  assert.deepEqual(plain.lines.map((line) => line.n), result.lines.map((line) => line.n));
});

test('renderHtmlBlocks：控件片段标明来源与引用写法，行号带 L 前缀', () => {
  const html = isolateHtmlFixture();
  const rendered = renderHtmlBlocks([{ source: 'demo.html', lines: html.lines.filter((line) => line.n === HL.checkbox) }]);
  assert.match(rendered, /<!-- 来源：demo\.html（引用本段时写成 demo\.html#L<行号>） -->/);
  assert.match(rendered, new RegExp(`L${HL.checkbox}: `));
  assert.deepEqual(renderHtmlBlocks(undefined), '');
  assert.deepEqual(renderHtmlBlocks([]), '');
});

test('buildUiActionMessages：同时给实现片段与控件片段，来源名只允许照抄', () => {
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1'], htmlSources: [html], htmlTerms: ['demoEnabled'] }, { maxLinesPerSample: 100 });
  const messages = buildUiActionMessages({ action: '保存示例设置', question: '点保存会怎样？' }, excerpts);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, SYSTEM_PROMPTS.ui_action);
  assert.match(messages[1].content, /界面动作：保存示例设置/);
  assert.match(messages[1].content, /用户会这样问：点保存会怎样？/);
  assert.match(messages[1].content, /隔离后的实现片段：/);
  // 来源名必须显式给出，并明确禁止自造（实测模型编过 <main>）。
  assert.match(messages[1].content, /本次可用的来源名只有：demo\.html/);
  assert.match(messages[1].content, /不要自造来源名/);
  assert.match(messages[1].content, new RegExp(`L${HL.checkbox}: `));
  // 作者解释不进提示词。
  assert.ok(!messages[1].content.includes('作者写的悬浮解释'));
  assert.ok(!messages[1].content.includes('f1 是开关'));

  // 没有控件片段时如实不写控件段，不假装有界面证据。
  const implOnly = collectExcerpts(isolated, { terms: ['f1'] }, { maxLinesPerSample: 100 });
  const noHtml = buildUiActionMessages({ action: '保存示例设置' }, implOnly);
  assert.ok(!noHtml[1].content.includes('隔离后的界面控件片段'));
  assert.ok(!noHtml[1].content.includes('本次可用的来源名'));
  assert.ok(!noHtml[1].content.includes('用户会这样问'));
});

test('buildConfigIoMessages：只带实现片段与问题，要求存储/读取/写入/边界', () => {
  const isolated = isolateFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1', 'f2'] });
  const messages = buildConfigIoMessages({ key: 'f2', question: '这个设置存在哪？谁能读？' }, excerpts);
  assert.equal(messages[0].content, SYSTEM_PROMPTS.config_io);
  assert.match(messages[1].content, /设置项标识（代码里的键名）：f2/);
  assert.match(messages[1].content, /用户会这样问：这个设置存在哪？谁能读？/);
  assert.match(messages[1].content, /隔离后的实现片段：/);
  assert.ok(!messages[1].content.includes('f1 是开关'));
  assert.ok(!messages[1].content.includes('作者注释'));
});

test('buildMessages：按类型分派，未知类型抛 INVALID_KIND', () => {
  const isolated = isolateFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1'] });
  assert.equal(buildMessages('field', { key: 'f1', question: 'q' }, excerpts)[0].content, SYSTEM_PROMPTS.field);
  assert.equal(buildMessages('troubleshooting', { symptom: 's' }, excerpts)[0].content, SYSTEM_PROMPTS.troubleshooting);
  assert.equal(buildMessages('ui_action', { action: 'a' }, excerpts)[0].content, SYSTEM_PROMPTS.ui_action);
  assert.equal(buildMessages('config_io', { key: 'k', question: 'q' }, excerpts)[0].content, SYSTEM_PROMPTS.config_io);
  assert.throws(() => buildMessages('nope', {}, excerpts), (err) => err.code === 'INVALID_KIND');
});

// ───────────────────── 新增两类产物：证据收集与核实 ─────────────────────

const UI_ACTION_REPLY = {
  choices: [{ message: { content: '```json\n' + JSON.stringify({
    trigger: ['设置页里的启用开关（demo.html#L4 的 id="demoEnabled"）'],
    handler: ['change 事件读取 f1（L5）'],
    effect: ['按 f2 间隔执行（L19）'],
    sideEffects: ['无'],
    evidence: [
      { line: `L${L.f1Branch}`, claim: '判断是否为 true' },
      { line: `demo.html#L${HL.checkbox}`, claim: '开关的定位属性' },
    ],
    needsExternal: ['用户当前值'],
    unverified: [],
  }) + '\n```' } }],
  usage: { total_tokens: 210 },
};

const CONFIG_IO_REPLY = {
  choices: [{ message: { content: JSON.stringify({
    storage: ['存在本地设置对象里，键名 f2（L19）'],
    read: ['run 时读取，缺省回退 100（L19）'],
    write: ['片段中未出现'],
    boundary: ['片段中未出现'],
    evidence: [{ line: `L${L.interval}`, claim: '读取与回退' }],
    needsExternal: [],
    unverified: ['写入入口'],
  }) } }],
  usage: { total_tokens: 180 },
};

test('generate（ui_action）：引用按来源分别核实，控件引用只认本来源', async () => {
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f1'], htmlSources: [html], htmlTerms: ['demoEnabled'] }, { maxLinesPerSample: 100 });
  const { fetchImpl, calls } = fakeFetch(UI_ACTION_REPLY);
  const record = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'test-key-not-real', model: 'mock-model' },
    kind: 'ui_action',
    sample: { id: 'U01', action: '保存示例设置' },
    excerpts,
    isolated,
    fetchImpl,
  });
  assert.equal(calls[0].body.tools, undefined);
  assert.equal(record.parsed, true);
  assert.equal(record.kind, 'ui_action');
  // 实现引用与控件引用都进了清单。
  assert.ok(record.evidenceRefs.includes(`L${L.f1Branch}`));
  assert.ok(record.evidenceRefs.includes(`demo.html#L${HL.checkbox}`));
  // 记录里存下每个来源实际发给模型的行号。
  assert.deepEqual(record.shownLines, excerpts.lines.map((line) => line.n));
  assert.deepEqual(record.shownHtmlLines['demo.html'], excerpts.htmlBlocks[0].lines.map((line) => line.n));
  assert.equal(record.evidenceCheck.invalid.length, 0);
  // 断言正文里的行号（trigger / handler / effect）也一并核实：实现 3 条 + 控件 1 条。
  assert.deepEqual(
    record.evidenceCheck.valid.map((item) => item.ref).sort(),
    [`L${L.f1Branch}`, `L${L.readF1}`, `L${L.interval}`, `demo.html#L${HL.checkbox}`].sort(),
  );
  // 同一行号在 evidence 与断言正文里各出现一次时只算一条。
  assert.equal(new Set(record.evidenceRefs).size, record.evidenceRefs.length);
});

test('generate（config_io）：解析失败如实记 parsed=false', async () => {
  const isolated = isolateFixture();
  const excerpts = collectExcerpts(isolated, { terms: ['f2'] });
  const { fetchImpl } = fakeFetch({ choices: [{ message: { content: '我不知道存在哪。' } }] });
  const record = await generate({
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    kind: 'config_io',
    sample: { id: 'C01', key: 'f2', question: 'q' },
    excerpts,
    isolated,
    fetchImpl,
  });
  assert.equal(record.parsed, false);
  assert.deepEqual(record.evidenceRefs, []);
  assert.equal(record.kind, 'config_io');
  // 未解析出 JSON 时仍然给出空核实结果，不留 null 让统计口径含混。
  assert.deepEqual(record.evidenceCheck, { valid: [], invalid: [] });
});

test('verifyEvidenceRefs：裸引用在控件来源里也成立时回退并标 resolvedSource', () => {
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  // 只给模型看过控件的 L4；实现文件里 L4 是区段标记行（保留），这里用 L2（实现里被剥离的注释）制造歧义。
  const blocks = [{ source: 'demo.html', isolated: html, lines: html.lines.filter((line) => line.n === HL.checkbox || line.n === HL.label) }];
  const check = verifyEvidenceRefs({
    refs: [
      `L${L.readF1}`, // 实现文件里成立：按实现核实通过
      `L${HL.checkbox}`, // 裸引用指控件：实现文件里 L4 是区段标记行，也保留 → 先按实现通过
      `L${L.authorComment}`, // 实现里被剥离、控件里也没有 → 保留真实原因，并注明找过哪些来源
      `demo.html#L${HL.checkbox}`,
    ],
    isolated,
    htmlBlocks: blocks,
    shown: [L.readF1, L.f1Branch],
  });
  assert.ok(check.valid.some((item) => item.ref === `L${L.readF1}`));
  // 带来源的引用照常按本来源核实。
  assert.ok(check.valid.some((item) => item.ref === `demo.html#L${HL.checkbox}` && item.source === 'demo.html'));
  // 裸引用在实现文件里不成立、但在控件来源里成立：回退通过并如实标注。
  const rescue = verifyEvidenceRefs({
    refs: [`L${HL.label}`],
    isolated,
    htmlBlocks: blocks,
    shown: [],
  });
  assert.equal(rescue.invalid.length, 0);
  assert.equal(rescue.valid[0].resolvedSource, true);
  assert.equal(rescue.valid[0].source, 'demo.html');
  // 实现与控件都不成立：保留实现文件给出的真实原因，并列出已尝试的来源。
  const failed = verifyEvidenceRefs({
    refs: [`L${L.authorComment}`],
    isolated,
    htmlBlocks: blocks,
    shown: null,
  });
  assert.equal(failed.valid.length, 0);
  assert.equal(failed.invalid[0].reason, 'STRIPPED');
  assert.deepEqual(failed.invalid[0].triedSources, ['demo.html']);
});

test('verifyEvidenceRefs：来源不认识、格式不对、没给模型看过都判为不通过', () => {
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  const blocks = [{ source: 'demo.html', isolated: html, lines: html.lines.filter((line) => line.n === HL.checkbox) }];
  const check = verifyEvidenceRefs({
    refs: [
      `L${L.readF1}`,
      `L${L.call}`, // 保留行，但没发给模型
      `demo.html#L${HL.checkbox}`,
      `demo.html#L${HL.save}`, // 保留行，但不在本次片段里
      `demo.html#L${HL.helpText}`, // 被剥离的作者解释
      'other.html#L1', // 来源不存在
      'nonsense',
    ],
    isolated,
    htmlBlocks: blocks,
    shown: [L.readF1, L.f1Branch],
  });
  assert.deepEqual(check.valid.map((item) => item.ref), [`L${L.readF1}`, `demo.html#L${HL.checkbox}`]);
  assert.deepEqual(check.invalid.map((item) => [item.ref, item.reason]), [
    [`L${L.call}`, 'NOT_SHOWN'],
    [`demo.html#L${HL.save}`, 'NOT_SHOWN'],
    [`demo.html#L${HL.helpText}`, 'EXCLUDED'],
    ['other.html#L1', 'UNKNOWN_SOURCE'],
    ['nonsense', 'FORMAT'],
  ]);
  // 没有隔离输入时，实现侧引用不能算通过。
  const noSource = verifyEvidenceRefs({ refs: [`L${L.readF1}`], isolated: null });
  assert.deepEqual(noSource.invalid, [{ ref: `L${L.readF1}`, reason: 'NO_SOURCE' }]);
});

// ───────────────────── 样本清单与整批运行 ─────────────────────

test('normalizeSamples：四类样本的必填字段、id 全局唯一与字符集校验', () => {
  const good = normalizeSamples({
    fields: [{ id: 'F01', key: 'f1', question: 'q', sections: 'engine.js', terms: ['f1'] }],
    troubleshooting: [{ id: 'T01', symptom: 's' }],
    uiActions: [{ id: 'U01', action: '保存', htmlSources: 'demo.html', htmlTerms: ['demoSave'] }],
    configIo: [{ id: 'C01', key: 'f2', question: 'q' }],
  });
  assert.deepEqual(good.uiActions[0].htmlSources, ['demo.html']);
  assert.deepEqual(good.uiActions[0].htmlTerms, ['demoSave']);
  assert.deepEqual(good.configIo[0].htmlSources, []);
  // 第一轮的两类样本行为不变。
  assert.deepEqual(good.fields[0].sections, ['engine.js']);
  assert.deepEqual(good.troubleshooting[0].terms, []);

  assert.throws(() => normalizeSamples({ uiActions: [{ id: 'U01' }] }), (err) => err.code === 'INVALID_SAMPLES');
  assert.throws(() => normalizeSamples({ configIo: [{ id: 'C01', key: 'k' }] }), (err) => err.code === 'INVALID_SAMPLES');
  // id 跨组唯一：界面动作不能和字段说明撞号。
  assert.throws(
    () => normalizeSamples({ fields: [{ id: 'X', key: 'k', question: 'q' }], uiActions: [{ id: 'X', action: 'a' }] }),
    (err) => err.code === 'INVALID_SAMPLES',
  );
  assert.throws(
    () => normalizeSamples({ configIo: [{ id: '../X', key: 'k', question: 'q' }] }),
    (err) => err.code === 'INVALID_SAMPLES',
  );
  // 没有新分组时不报错，返回空数组。
  const onlyFields = normalizeSamples({ fields: [{ id: 'F01', key: 'f1', question: 'q' }] });
  assert.deepEqual(onlyFields.uiActions, []);
  assert.deepEqual(onlyFields.configIo, []);
});

test('runSamples：四类样本都能跑，样本摘要按类型保存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-run4-'));
  const isolated = isolateFixture();
  const html = isolateHtmlFixture();
  const samples = normalizeSamples({
    fields: [{ id: 'F01', key: 'f1', question: 'q1', terms: ['f1'] }],
    troubleshooting: [{ id: 'T01', symptom: '没出图', terms: ['readF1'] }],
    uiActions: [{ id: 'U01', action: '保存示例设置', terms: ['f1'], htmlSources: ['demo.html'], htmlTerms: ['demoEnabled'] }],
    configIo: [{ id: 'C01', key: 'f2', question: '存在哪？', terms: ['f2'] }],
  });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages[0].content;
    if (system === SYSTEM_PROMPTS.ui_action) {
      return { ok: true, status: 200, text: async () => JSON.stringify(UI_ACTION_REPLY) };
    }
    if (system === SYSTEM_PROMPTS.config_io) {
      return { ok: true, status: 200, text: async () => JSON.stringify(CONFIG_IO_REPLY) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(FIELD_REPLY) };
  };
  const results = await runSamples({
    samples,
    isolated,
    htmlIsolated: { 'demo.html': html },
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    outDir: dir,
    fetchImpl,
  });
  assert.deepEqual(results.map((r) => [r.id, r.kind, r.error]), [
    ['F01', 'field', null],
    ['T01', 'troubleshooting', null],
    ['U01', 'ui_action', null],
    ['C01', 'config_io', null],
  ]);
  const read = (id) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
  assert.deepEqual(read('U01').sample, { action: '保存示例设置', question: null });
  assert.deepEqual(read('C01').sample, { key: 'f2', question: '存在哪？' });
  assert.deepEqual(read('F01').sample, { key: 'f1', question: 'q1' });
  assert.deepEqual(read('T01').sample, { symptom: '没出图', context: null });
  // 界面动作记录里带控件来源的行号清单。
  assert.ok(Array.isArray(read('U01').shownHtmlLines['demo.html']));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runSamples：样本引用的界面来源不存在时直接报错，不静默降级', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-run5-'));
  const isolated = isolateFixture();
  const samples = normalizeSamples({
    uiActions: [{ id: 'U01', action: '保存', terms: ['f1'], htmlSources: ['missing.html'] }],
  });
  await assert.rejects(
    () => runSamples({
      samples,
      isolated,
      htmlIsolated: {},
      config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
      outDir: dir,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    }),
    (err) => err.code === 'HTML_SOURCE_NOT_FOUND',
  );
  // 只有控件片段、没有实现片段时不算空片段。
  const html = isolateHtmlFixture();
  const htmlOnly = normalizeSamples({
    uiActions: [{ id: 'U02', action: '保存', terms: ['不存在的实现关键词'], htmlSources: ['demo.html'], htmlTerms: ['demoEnabled'] }],
  });
  const results = await runSamples({
    samples: htmlOnly,
    isolated,
    htmlIsolated: { 'demo.html': html },
    config: { apiBase: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    outDir: dir,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(UI_ACTION_REPLY) }),
  });
  assert.equal(results[0].error, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ───────────────────── 四组统计 ─────────────────────

test('KIND_GROUPS / KIND_GROUP_LABELS：四类产物齐全且一一对应', () => {
  assert.deepEqual(KIND_GROUPS, ['fields', 'troubleshooting', 'uiActions', 'configIo']);
  assert.deepEqual(Object.keys(KIND_GROUP_LABELS).sort(), [...KIND_GROUPS].sort());
});

test('summarize：四组样本分别统计，互不串号', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-h05-stats4-'));
  const write = (id, record) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record));
  write('F01', { id: 'F01', parsed: true, evidenceCheck: { valid: [{ ref: 'L5' }], invalid: [] } });
  write('U01', { id: 'U01', parsed: true, evidenceCheck: { valid: [{ ref: 'L5' }, { ref: 'demo.html#L4' }], invalid: [] } });
  write('C01', { id: 'C01', parsed: false, error: { code: 'HTTP_ERROR' } });

  const audit = normalizeAudit({
    fields: { F01: { category: 'supported-correct', determinableFromImplementation: true } },
    troubleshooting: {},
    uiActions: {
      U01: {
        category: 'provable-wrong-or-missing',
        determinableFromImplementation: true,
        contaminated: true,
        claims: [{ claim: '入口位置', verdict: 'wrong' }],
        authorDeviations: ['注册表描述与实现不符'],
      },
      U02: { category: 'needs-external', determinableFromImplementation: false },
    },
    configIo: { C01: { category: 'undetermined', determinableFromImplementation: false } },
  });
  const summary = summarize({ audit, runsDir: dir });
  assert.equal(summary.fields.total, 1);
  assert.equal(summary.troubleshooting.total, 0);
  assert.equal(summary.uiActions.total, 2);
  assert.equal(summary.configIo.total, 1);
  // 界面动作组：可判定 1 条且答错，正确率 0%，不是 100%。
  assert.equal(summary.uiActions.determinable, 1);
  assert.equal(summary.uiActions.determinableCorrect, 0);
  assert.equal(summary.uiActions.determinableRate, 0);
  assert.equal(summary.uiActions.contaminated, 1);
  assert.equal(summary.uiActions.authorDeviations, 1);
  assert.equal(summary.uiActions.experienceShare, 0.5);
  // 控件引用也计入证据核实。
  assert.deepEqual(summary.uiActions.evidence, { valid: 2, invalid: 0 });
  // 缺记录的那条如实计为未成功运行。
  assert.deepEqual(summary.uiActions.runs, { ok: 1, parsed: 1 });
  assert.deepEqual(summary.configIo.runs, { ok: 0, parsed: 0 });

  const md = renderSummaryMarkdown(summary);
  // 没有样本的组不列，避免一排 0 被误读成「评测过但全错」。
  assert.match(md, /\| 字段说明 \| 1 \| 1 \| 0 \| 0 \| 0 \| 0 \|/);
  assert.match(md, /\| 可定位的界面动作 \| 2 \| 0 \| 1 \| 1 \| 0 \| 1 \|/);
  assert.match(md, /\| 设置的读写入口 \| 1 \| 0 \| 0 \| 0 \| 1 \| 0 \|/);
  assert.ok(!md.includes('排障要点'));
  // 指标表只给有样本的组留列。
  assert.match(md, /\| 指标 \| 字段说明 \| 可定位的界面动作 \| 设置的读写入口 \|/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('normalizeAudit：四组都接受；组不是对象时报错', () => {
  const audit = normalizeAudit({
    fields: { F01: { category: 'supported-correct' } },
    uiActions: { U01: { category: 'needs-external' } },
    configIo: { C01: { category: 'undetermined' } },
  });
  assert.equal(audit.fields.F01.category, 'supported-correct');
  assert.equal(audit.uiActions.U01.category, 'needs-external');
  assert.equal(audit.configIo.C01.category, 'undetermined');
  assert.deepEqual(audit.troubleshooting, {});
  assert.throws(() => normalizeAudit({ uiActions: [] }), (err) => err.code === 'INVALID_AUDIT');
  assert.throws(() => normalizeAudit({ configIo: { C01: { category: 'maybe' } } }), (err) => err.code === 'INVALID_AUDIT');
});
