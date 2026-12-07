// 双栏工作台前端：收集输入、调用 /api/ask/stream 并渲染实时进度、渲染结构化结果、
// 管理本机 BYOK 配置；另提供纯前端粘贴脱敏、多轮追问、本机历史归档只读回看。
// 桌面端多一个 window.aiHelperDesktop 桥（选文件夹、外链走系统浏览器）；浏览器里没有它。
//
// 安全约定：
// - 回答正文、追问记录、历史归档一律用 createElement / textContent 渲染（或 renderMarkdown，
//   它内部同样只用 DOM 创建），从不使用 innerHTML；链接只放行 http/https。
// - 页面从不保存或回显明文密钥；用户粘贴的疑似密钥在浏览器里就地脱敏后才提交。
import { t, tGroup } from './i18n.js';
import { redactUserInput } from './redact.js';
import { renderMarkdown, isSafeLinkUrl } from './markdown.js';

const form = document.getElementById('ask-form');
const submitButton = document.getElementById('submit');
const stopButton = document.getElementById('stop');
const statusEl = document.getElementById('status');
const errorSection = document.getElementById('error');
const errorCode = document.getElementById('error-code');
const errorMessage = document.getElementById('error-message');

const progressSection = document.getElementById('progress');
const progressBar = document.getElementById('progress-bar');
const progressFill = document.getElementById('progress-fill');
const progressCurrent = document.getElementById('progress-current');
const progressLog = document.getElementById('progress-log');

const settingsPanel = document.getElementById('settings-panel');
const settingsStatus = document.getElementById('settings-status');
const settingsSource = document.getElementById('settings-source');
const presetsEl = document.getElementById('presets');
const cfgApiBase = document.getElementById('cfg-api-base');
const cfgApiKey = document.getElementById('cfg-api-key');
const cfgModel = document.getElementById('cfg-model');
const cfgSave = document.getElementById('cfg-save');
const cfgReset = document.getElementById('cfg-reset');
const cfgStatus = document.getElementById('cfg-status');
const cfgNotes = document.getElementById('cfg-notes');

const repoInput = document.getElementById('repo');
const refInput = document.getElementById('ref');
const questionInput = document.getElementById('question');
const quickReposField = document.getElementById('quick-repos-field');
const quickReposEl = document.getElementById('quick-repos');
const exampleQuestionsEl = document.getElementById('example-questions');
const redactQuestionButton = document.getElementById('redact-question');
const questionRedactNotice = document.getElementById('question-redact-notice');

const followUpSection = document.getElementById('followup');
const turnsEl = document.getElementById('turns');
const followUpLimit = document.getElementById('followup-limit');
const desktop = window.aiHelperDesktop?.isDesktop ? window.aiHelperDesktop : null;
const emptyState = document.getElementById('empty-state');
const currentQuestion = document.getElementById('current-question');
const newQuestion = document.getElementById('new-question');
const pickFolder = document.getElementById('pick-folder');
const scrollArea = document.getElementById('conversation-scroll');
const sidebarToggle = document.getElementById('toggle-sidebar');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
let archiveRequest = 0;

const historyStatus = document.getElementById('history-status');
const historyRefresh = document.getElementById('history-refresh');
const historyList = document.getElementById('history-list');
const historyView = document.getElementById('history-view');
const historyViewId = document.getElementById('history-view-id');
const historyMeta = document.getElementById('history-meta');
const historyWarnings = document.getElementById('history-warnings');
const historySections = document.getElementById('history-sections');
const historyCitationsCard = document.getElementById('history-citations-card');
const historyCitations = document.getElementById('history-citations');
const historyUnverified = document.getElementById('history-unverified');
const historyUnverifiedList = document.getElementById('history-unverified-list');
const historyTrace = document.getElementById('history-trace');

const MODE_KEYS = {
  'docs-and-source': 'result.modeSource',
  'docs-only': 'result.modeDocs',
};

const MAX_PROGRESS_LOG = 200;
// 与服务端 qa.mjs 的 MAX_HISTORY_TURNS 一致；只提交最近几轮，避免上下文膨胀。
const MAX_HISTORY_TURNS = 6;
const TOOL_LABEL_KEYS = {
  find_docs: 'progress.toolStart.find_docs',
  list_files: 'progress.toolStart.list_files',
  search_text: 'progress.toolStart.search_text',
  read_file: 'progress.toolStart.read_file',
  verify_citation: 'progress.toolStart.verify_citation',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(text) {
  statusEl.textContent = text;
}

/** Markdown 渲染统一走这里：复制按钮文案取自 i18n。 */
function renderMarkdownInto(container, text) {
  return renderMarkdown(text, document, {
    container,
    copyLabel: t('markdown.copy'),
    copiedLabel: t('markdown.copied'),
  });
}

// ---------- 结果渲染 ----------
// 历史回看与已完成轮次共用同一套渲染：目标容器作为参数传入，互不干扰。

/** 历史回看区的目标容器。 */
function historyTargets() {
  return {
    meta: historyMeta,
    warnings: historyWarnings,
    sections: historySections,
    citationsCard: historyCitationsCard,
    citations: historyCitations,
    unverifiedWrap: historyUnverified,
    unverifiedList: historyUnverifiedList,
    trace: historyTrace,
  };
}

function renderMeta(result, nodes) {
  nodes.meta.replaceChildren();
  const repo = result.repo ?? {};
  const row = (label, value) => {
    const line = el('div');
    line.appendChild(el('strong', null, `${label}：`));
    if (value instanceof Node) line.appendChild(value);
    else line.appendChild(document.createTextNode(String(value ?? '—')));
    nodes.meta.appendChild(line);
  };
  row(t('result.metaRepo'), repo.display ?? '—');
  row(
    t('result.metaRef'),
    repo.refRequested
      ? t('result.metaRefRequested', { ref: repo.refRequested, kind: repo.refKind })
      : t('result.metaRefDefault'),
  );
  if (repo.commit) {
    row(t('result.metaCommit'), el('span', 'commit', repo.commit));
  } else {
    row(t('result.metaCommit'), t('result.metaCommitMissing'));
  }
  row(t('result.metaMode'), t(MODE_KEYS[result.mode] ?? '', undefined) || (result.mode ?? '—'));
  row(
    t('result.metaProcessLabel'),
    t('result.metaProcess', {
      rounds: result.rounds,
      toolCalls: result.toolUsage?.toolCalls ?? 0,
      model: result.model,
    }),
  );
  if (typeof result.followUpTurns === 'number' && result.followUpTurns > 0) {
    row(t('result.metaFollowUpLabel'), t('result.metaFollowUp', { turns: result.followUpTurns }));
  }
  if (typeof result.savedAt === 'string') row(t('result.metaSavedAt'), result.savedAt);
  for (const note of repo.notes ?? []) {
    nodes.warnings.appendChild(el('div', 'warning', note));
  }
}

function renderWarnings(result, nodes) {
  for (const warning of result.warnings ?? []) {
    nodes.warnings.appendChild(el('div', 'warning', warning));
  }
  // 失败归档（ok:false）没有 warnings 数组，错误信息单独成一条如实展示。
  if (result.ok === false && result.error) {
    nodes.warnings.appendChild(
      el(
        'div',
        'warning',
        t('result.traceFailed', { code: result.error.code ?? 'ERROR', message: result.error.message ?? '' }),
      ),
    );
  }
}

function renderSections(result, nodes) {
  nodes.sections.replaceChildren();
  if (result.structured && Array.isArray(result.sections)) {
    for (const section of result.sections) {
      const card = el('section', 'card section');
      card.appendChild(el('h2', null, `${section.index}. ${section.title}`));
      const body = el('div', 'section-body');
      renderMarkdownInto(body, section.body);
      card.appendChild(body);
      nodes.sections.appendChild(card);
    }
    return;
  }
  const card = el('section', 'card section');
  card.appendChild(el('h2', null, t('result.unstructuredTitle')));
  const body = el('div', 'section-body');
  // 失败归档没有 answer，只有最后一轮的模型文本（若有）：照实展示，不补写。
  renderMarkdownInto(body, result.answer ?? result.lastAssistantText ?? '');
  card.appendChild(body);
  nodes.sections.appendChild(card);
}

function formatRange(item) {
  if (item.startLine === null || item.startLine === undefined) return '';
  return `:${item.startLine}${item.endLine ? `-${item.endLine}` : ''}`;
}

function renderCitations(result, nodes) {
  const citations = result.citations ?? [];
  const unverified = result.unverifiedCitations ?? [];
  nodes.citationsCard.hidden = citations.length === 0 && unverified.length === 0;
  nodes.citations.replaceChildren();
  nodes.unverifiedList.replaceChildren();
  nodes.unverifiedWrap.hidden = unverified.length === 0;

  for (const citation of citations) {
    const item = el('li');
    item.appendChild(el('code', null, `${citation.path}${formatRange(citation)}`));
    if (isSafeLinkUrl(citation.url)) {
      item.appendChild(document.createTextNode(' '));
      const start = citation.startLine ?? 1;
      const end = citation.endLine ? `–L${citation.endLine}` : '';
      const link = el('a', 'citation-badge', `#L${start}${end}`);
      link.title = t('result.citationLink');
      link.href = citation.url;
      link.rel = 'noreferrer noopener';
      link.target = '_blank';
      item.appendChild(link);
    } else {
      item.appendChild(document.createTextNode(t('result.citationLocal')));
    }
    nodes.citations.appendChild(item);
  }

  for (const item of unverified) {
    const li = el('li');
    li.appendChild(el('code', null, `${item.path}${formatRange(item)}`));
    li.appendChild(document.createTextNode(` — ${item.reason}：${item.message}`));
    nodes.unverifiedList.appendChild(li);
  }
}

function renderTrace(result, nodes) {
  nodes.trace.replaceChildren();
  const usage = result.toolUsage ?? {};
  nodes.trace.appendChild(
    el(
      'p',
      'help',
      t('result.traceUsage', {
        calls: usage.toolCalls ?? 0,
        searches: usage.searches ?? 0,
        files: usage.filesRead?.length ?? 0,
      }),
    ),
  );

  if (usage.filesRead?.length) {
    const readWrap = el('div');
    readWrap.appendChild(el('h3', null, t('result.traceFilesRead')));
    const list = el('ul', 'trace-list');
    for (const file of usage.filesRead) list.appendChild(el('li', null, file));
    readWrap.appendChild(list);
    nodes.trace.appendChild(readWrap);
  }

  const trace = result.trace ?? [];
  nodes.trace.appendChild(el('h3', null, t('result.traceOrder')));
  if (trace.length === 0) {
    nodes.trace.appendChild(el('p', 'help', t('result.traceNoTools')));
    return;
  }
  const list = el('ol', 'trace-list');
  for (const entry of trace) {
    const item = el('li', 'trace-item');
    item.appendChild(el('span', 'tool-name', entry.tool));
    item.appendChild(document.createTextNode(` ${t('result.traceRound', { round: entry.round })} `));
    if (entry.args) {
      item.appendChild(el('code', null, JSON.stringify(entry.args)));
    }
    if (entry.ok === false) {
      item.appendChild(
        el(
          'div',
          'trace-error',
          t('result.traceFailed', { code: entry.error?.code ?? 'TOOL_FAILED', message: entry.error?.message ?? '' }),
        ),
      );
    } else {
      const details = [];
      if (entry.path) details.push(entry.path);
      if (entry.startLine) details.push(t('result.traceLines', { start: entry.startLine, end: entry.endLine }));
      if (entry.count !== undefined) details.push(t('result.traceCount', { n: entry.count }));
      if (entry.totalMatches !== undefined) details.push(t('result.traceTotal', { n: entry.totalMatches }));
      if (entry.engine) details.push(t('result.traceEngine', { engine: entry.engine }));
      if (entry.firstPaths?.length) details.push(t('result.traceFirstPaths', { paths: entry.firstPaths.slice(0, 4).join('、') }));
      if (entry.files?.length) details.push(t('result.traceHitFiles', { files: entry.files.slice(0, 4).join('、') }));
      if (details.length) item.appendChild(el('div', 'trace-detail', details.join(' · ')));
    }
    list.appendChild(item);
  }
  nodes.trace.appendChild(list);
}

function showError(error) {
  errorSection.hidden = false;
  errorCode.textContent = error.code ? t('error.codeLabel', { code: error.code }) : '';
  errorMessage.textContent = error.message ?? String(error);
}

// ---------- 实时进度渲染 ----------

let progressState = null;

function resetProgress() {
  progressState = { maxRounds: null, round: 0, startedAt: Date.now(), entries: 0, lastText: '' };
  progressLog.replaceChildren();
  progressCurrent.textContent = '';
  setProgressPercent(0);
  progressSection.hidden = false;
}

function setProgressPercent(percent) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  progressFill.style.width = `${clamped}%`;
  progressBar.setAttribute('aria-valuenow', String(clamped));
}

/** 进度条按「已完成的轮数 + 当前轮内的工具进度」估算，避免长时间停在同一位置。 */
function updateProgressPercent() {
  const max = progressState?.maxRounds;
  const round = progressState?.round ?? 0;
  if (!max || max <= 0) {
    setProgressPercent(0);
    return;
  }
  const withinRound = Math.min(1, (progressState.entries % 4) / 4);
  const done = Math.max(0, round - 1) + withinRound;
  // 最后一轮是「生成最终回答」，不占检索进度；最多画到 95%，留给 done 事件收尾。
  setProgressPercent(Math.min(95, (done / max) * 100));
}

function appendProgressLine(text, className) {
  if (!text || text === progressState.lastText) return;
  progressState.lastText = text;
  progressState.entries += 1;
  const item = el('li', className ?? null, text);
  progressLog.appendChild(item);
  while (progressLog.childElementCount > MAX_PROGRESS_LOG) {
    progressLog.removeChild(progressLog.firstElementChild);
  }
  progressLog.parentElement.scrollTop = progressLog.parentElement.scrollHeight;
  progressCurrent.textContent = text;
}

function elapsedSeconds() {
  if (!progressState) return 0;
  return Math.round((Date.now() - progressState.startedAt) / 1000);
}

/** 把服务端发来的结构化进度事件翻译成一句中文并追加到滚动列表。 */
function renderProgressEvent(event) {
  if (!event || typeof event !== 'object') return;
  switch (event.type) {
    case 'stream_open':
      break;
    case 'resolving_repo':
      appendProgressLine(t('progress.resolvingRepo', { repo: event.repo ?? '' }));
      break;
    case 'repo_ready':
      appendProgressLine(t('progress.repoReady', { commit: event.commit }));
      break;
    case 'round_start':
      progressState.round = event.round ?? progressState.round;
      progressState.maxRounds = event.maxRounds ?? progressState.maxRounds;
      appendProgressLine(t('progress.roundStart', { round: event.round, maxRounds: event.maxRounds }));
      updateProgressPercent();
      break;
    case 'tool_start': {
      progressState.round = event.round ?? progressState.round;
      progressState.maxRounds = event.maxRounds ?? progressState.maxRounds;
      const labelKey = TOOL_LABEL_KEYS[event.tool];
      const args = event.args ?? {};
      const desc = labelKey ? t(labelKey, args) : event.tool ?? '';
      const budget =
        typeof event.remainingToolCalls === 'number'
          ? ` · ${t('progress.remaining', { n: event.remainingToolCalls })}`
          : '';
      appendProgressLine(`${desc}${budget}`);
      updateProgressPercent();
      break;
    }
    case 'tool_end': {
      const tail = event.ok
        ? t('progress.toolEnd.ok', { count: event.summary?.count ?? null })
        : t('progress.toolEnd.failed', { code: event.error?.code ?? 'TOOL_FAILED' });
      appendProgressLine(`  ↳ ${tail}`, event.ok ? 'progress-detail' : 'progress-detail progress-failed');
      updateProgressPercent();
      break;
    }
    case 'synthesizing':
      appendProgressLine(t('progress.synthesizing'));
      break;
    case 'done':
      setProgressPercent(100);
      appendProgressLine(t('progress.done', { rounds: event.rounds }));
      break;
    case 'error':
      appendProgressLine(t('progress.error', { code: event.code ?? 'ERROR' }), 'progress-failed');
      break;
    default:
      break;
  }
}

// ---------- SSE 流式提问 ----------

let activeController = null;

function setRunning(running) {
  submitButton.disabled = running;
  stopButton.hidden = !running;
  stopButton.disabled = false;
  stopButton.textContent = t('form.stop');
  for (const node of document.querySelectorAll('#repo, #ref, input[name="mode"], #new-question, #pick-folder, .history-open, #quick-repos button')) {
    node.disabled = running;
  }
}

/**
 * 解析一个 SSE 响应体，逐个产出 { event, data }。
 * 只在完整的一行上分割，避免把 event: / data: 拆在两个 chunk 里。
 */
async function* readSseEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const rawBlock = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const event = parseSseBlock(rawBlock);
      if (event) yield event;
    }
  }
  const tail = parseSseBlock(buffer);
  if (tail) yield tail;
}

function parseSseBlock(block) {
  if (!block || !block.trim()) return null;
  let eventName = 'message';
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue; // 心跳注释
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  try {
    return { event: eventName, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

/**
 * 发一次提问（或追问）并渲染结果。
 * @param {object} payload /api/ask/stream 的请求体（可含 history）
 * @param {(result: object) => void} onResult 拿到结果后的回调
 */
async function askStream(payload, onResult = () => {}) {
  const controller = new AbortController();
  activeController = controller;
  resetProgress();
  setRunning(true);
  setStatus(t('status.starting'));
  const ticker = setInterval(() => {
    if (progressState) {
      setStatus(t('progress.elapsed', { s: elapsedSeconds() }));
    }
  }, 1000);

  try {
    const response = await fetch('/api/ask/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      // 开流之前的参数/配置错误：服务端回的是普通 JSON。
      const body = await response.json().catch(() => null);
      showError(body?.error ?? { code: t('error.http', { status: response.status }), message: t('error.noResult') });
      return;
    }

    let gotResult = false;
    let gotError = false;
    for await (const { event, data } of readSseEvents(response)) {
      if (event === 'progress') {
        renderProgressEvent(data);
      } else if (event === 'result') {
        gotResult = true;
        setStatus(t('status.done'));
        onResult(data.result);
      } else if (event === 'error') {
        gotError = true;
        showError(data.error ?? { code: data.code ?? 'ERROR', message: data.message ?? '' });
      }
    }
    // 流正常结束但既没有结果也没有错误事件：如实说明，不当作成功。
    if (!gotResult && !gotError) {
      showError({ code: 'NO_RESULT', message: t('error.stream') });
    }
  } catch (err) {
    if (controller.signal.aborted) {
      appendProgressLine(t('progress.stopped'), 'progress-failed');
      setStatus(t('progress.stopped'));
    } else {
      showError({ code: 'NETWORK_ERROR', message: t('error.network', { message: err.message }) });
    }
  } finally {
    clearInterval(ticker);
    activeController = null;
    setRunning(false);
    if (progressFill.style.width === '100%') progressSection.hidden = true;
    scrollArea.scrollTop = scrollArea.scrollHeight;
  }
}

// ---------- 多轮追问 ----------

let conversation = [];
let conversationContext = null;

function renderTurns() {
  turnsEl.replaceChildren();
  followUpLimit.textContent = `${t('followUp.limit', { max: MAX_HISTORY_TURNS })} ${t('workbench.contextLocked')}`;
  followUpLimit.hidden = conversation.length === 0;
  conversation.forEach((turn, index) => {
    const item = el('li', 'turn');
    item.appendChild(el('span', 'turn-label', t('followUp.turnLabel', { n: index + 1 })));
    item.appendChild(el('div', 'question-bubble', turn.question));
    const metadata = el('details', 'card');
    metadata.appendChild(el('summary', null, t('workbench.answerDetails')));
    const nodes = {
      meta: el('div', 'meta'), warnings: el('div'), sections: el('div'),
      citationsCard: el('section', 'card'), citations: el('ul', 'citations'),
      unverifiedWrap: el('div'), unverifiedList: el('ul'), trace: el('div'),
    };
    metadata.appendChild(nodes.meta);
    nodes.citationsCard.appendChild(el('h2', null, t('result.citationsTitle')));
    nodes.citationsCard.appendChild(nodes.citations);
    nodes.unverifiedWrap.appendChild(el('h3', null, t('result.unverifiedTitle')));
    nodes.unverifiedWrap.appendChild(nodes.unverifiedList);
    nodes.citationsCard.appendChild(nodes.unverifiedWrap);
    const trace = el('details', 'card');
    trace.appendChild(el('summary', null, t('result.traceSummary')));
    trace.appendChild(nodes.trace);
    renderMeta(turn.result, nodes);
    renderWarnings(turn.result, nodes);
    renderSections(turn.result, nodes);
    renderCitations(turn.result, nodes);
    renderTrace(turn.result, nodes);
    item.append(metadata, nodes.warnings, nodes.sections, nodes.citationsCard, trace);
    turnsEl.appendChild(item);
  });
}

function historyPayload() {
  return conversation.slice(-MAX_HISTORY_TURNS).map(({ question, answer }) => ({ question, answer }));
}

function recordTurn(question, result) {
  const answer = typeof result?.answer === 'string' ? result.answer.trim() : '';
  if (!answer) return;
  conversation.push({ question, answer, result });
  renderTurns();
  followUpSection.hidden = false;
  currentQuestion.hidden = true;
  submitButton.textContent = t('followUp.submit');
  questionInput.placeholder = t('followUp.placeholder');
  void loadHistory();
  void loadQuickRepos();
}

function resetConversation() {
  const hadContext = conversation.length > 0;
  archiveRequest += 1;
  conversation = [];
  conversationContext = null;
  renderTurns();
  followUpSection.hidden = true;
  historyView.hidden = true;
  progressSection.hidden = true;
  errorSection.hidden = true;
  currentQuestion.hidden = true;
  form.hidden = false;
  emptyState.hidden = false;
  questionInput.value = '';
  questionInput.placeholder = t('form.questionPlaceholder');
  submitButton.textContent = t('form.submit');
  hideRedactNotice(questionRedactNotice);
  setStatus(hadContext ? t('status.newTopic') : t('progress.idle'));
}

newQuestion.addEventListener('click', () => {
  if (activeController) return;
  resetConversation();
  closeSidebar();
  questionInput.focus();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (activeController || form.hidden) return;
  const formData = new FormData(form);
  const context = {
    repo: repoInput.value.trim(),
    ref: refInput.value.trim() || null,
    mode: String(formData.get('mode') ?? 'docs-and-source'),
  };
  if (conversationContext && (context.repo !== conversationContext.repo || context.ref !== conversationContext.ref || context.mode !== conversationContext.mode)) {
    showError({ code: 'CONTEXT_CHANGED', message: t('workbench.contextLocked') });
    return;
  }
  const redacted = redactUserInput(questionInput.value.trim());
  if (!context.repo || !redacted.text) {
    showError({ code: 'MISSING_INPUT', message: t('error.missingInput') });
    return;
  }
  errorSection.hidden = true;
  emptyState.hidden = true;
  historyView.hidden = true;
  if (redacted.count > 0) showRedactNotice(questionRedactNotice, redacted);
  else hideRedactNotice(questionRedactNotice);
  questionInput.value = redacted.text;
  conversationContext = context;
  currentQuestion.textContent = redacted.text;
  currentQuestion.hidden = false;
  const payload = { ...context, question: redacted.text, history: historyPayload(), save: document.getElementById('save-run').checked };
  await askStream(payload, (result) => {
    recordTurn(redacted.text, result);
    questionInput.value = '';
  });
});

stopButton.addEventListener('click', () => {
  if (!activeController) return;
  stopButton.disabled = true;
  stopButton.textContent = t('form.stopping');
  // 断开请求：服务端监听连接关闭后通过 AbortController 中止检索，不再继续烧 token。
  activeController.abort();
});

// ---------- 纯前端脱敏 ----------

function typeLabels(types) {
  return (types ?? []).map((type) => t(`redact.types.${type}`)).join('、');
}

function showRedactNotice(node, redacted) {
  node.replaceChildren();
  node.appendChild(document.createTextNode(t('redact.found', { count: redacted.count })));
  if (redacted.types.length > 0) {
    node.appendChild(document.createTextNode(` ${t('redact.foundTypes', { types: typeLabels(redacted.types) })}`));
  }
  node.appendChild(document.createTextNode(` ${t('redact.note')}`));
  node.hidden = false;
}

function hideRedactNotice(node) {
  node.hidden = true;
  node.replaceChildren();
}

/**
 * 对一个输入框做脱敏检查：命中就地替换并提示，没命中也给出明确反馈。
 * 粘贴时同样自动执行一次，但不打扰没问题的用户。
 */
function runRedactCheck(input, notice, { manual }) {
  const raw = input.value;
  if (!raw.trim()) {
    if (manual) {
      notice.textContent = t('redact.nothing');
      notice.hidden = false;
    }
    return;
  }
  const redacted = redactUserInput(raw);
  if (redacted.count > 0) {
    input.value = redacted.text;
    showRedactNotice(notice, redacted);
    return;
  }
  hideRedactNotice(notice);
  if (manual) {
    notice.textContent = t('redact.clean');
    notice.hidden = false;
  }
}

redactQuestionButton.addEventListener('click', () =>
  runRedactCheck(questionInput, questionRedactNotice, { manual: true }),
);
// 粘贴即脱敏：用户不必记得先点按钮。
questionInput.addEventListener('paste', () => {
  setTimeout(() => runRedactCheck(questionInput, questionRedactNotice, { manual: false }), 0);
});

// ---------- 本机快捷仓库与示例问题 ----------

async function loadQuickRepos() {
  try {
    const response = await fetch('/api/repos');
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      quickReposEl.replaceChildren(el('span', 'help', t('form.quickReposFailed')));
      quickReposField.hidden = false;
      return;
    }
    const repos = body.repos ?? [];
    if (repos.length === 0) {
      quickReposEl.replaceChildren(el('span', 'help', t('form.quickReposEmpty')));
      quickReposField.hidden = false;
      return;
    }
    quickReposEl.replaceChildren();
    for (const repo of repos) {
      const chip = el('button', 'secondary chip');
      chip.type = 'button';
      chip.textContent = repo.label ?? repo.repo;
      chip.title = t('form.quickRepoApply', { label: repo.label ?? repo.repo });
      chip.appendChild(el('span', 'chip-kind', t('form.quickRepoCached', { kind: repo.kind })));
      chip.disabled = Boolean(activeController);
      chip.addEventListener('click', () => {
        resetConversation();
        closeSidebar();
        repoInput.value = repo.repo ?? '';
        refInput.value = repo.ref ?? '';
        // 填完直接聚焦问题框：新手接下来只需要写问题。
        questionInput.focus();
      });
      quickReposEl.appendChild(chip);
    }
    quickReposField.hidden = false;
  } catch {
    quickReposEl.replaceChildren(el('span', 'help', t('form.quickReposFailed')));
    quickReposField.hidden = false;
  }
}

function renderExampleQuestions() {
  const examples = t('form.examples');
  exampleQuestionsEl.replaceChildren();
  if (!Array.isArray(examples)) return;
  for (const example of examples) {
    const chip = el('button', 'secondary chip example');
    chip.type = 'button';
    chip.textContent = example;
    chip.addEventListener('click', () => {
      questionInput.value = example;
      questionInput.focus();
    });
    exampleQuestionsEl.appendChild(chip);
  }
}

// ---------- 本机历史归档（只读回看） ----------

async function loadHistory() {
  historyStatus.textContent = t('history.loading');
  try {
    const response = await fetch('/api/runs');
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      historyStatus.textContent = t('history.failed', { message: body?.error?.message ?? response.status });
      return;
    }
    const runs = body.runs ?? [];
    historyStatus.textContent = '';
    historyList.replaceChildren();
    if (runs.length === 0) {
      historyList.appendChild(el('li', 'help', t('history.empty')));
      return;
    }
    for (const run of runs) {
      const item = el('li', 'history-item');
      const button = el('button', 'secondary history-open');
      button.type = 'button';
      button.disabled = Boolean(activeController);
      button.textContent = t('history.itemTitle', { question: run.question });
      button.addEventListener('click', () => void openHistoryRun(run.id));
      item.appendChild(button);

      const meta = el('div', 'help history-meta-line');
      const parts = [run.savedAt ?? run.id, run.repo ?? t('history.unknownRepo')];
      parts.push(
        t('history.itemMeta', { rounds: run.rounds, citations: run.citationCount, mode: run.mode ?? '—' }),
      );
      meta.appendChild(document.createTextNode(parts.join(' · ')));
      if (run.forcedWrapUp) meta.appendChild(el('span', 'tag', t('history.forcedTag')));
      if (run.ok === false) {
        meta.appendChild(el('span', 'tag tag-error', t('history.failedTag', { code: run.errorCode ?? 'ERROR' })));
      }
      item.appendChild(meta);
      historyList.appendChild(item);
    }
  } catch (err) {
    historyStatus.textContent = t('history.failed', { message: err.message });
  }
}

async function openHistoryRun(id) {
  if (activeController) return;
  resetConversation();
  closeSidebar();
  const request = ++archiveRequest;
  form.hidden = true;
  emptyState.hidden = true;
  historyView.hidden = false;
  historyMeta.replaceChildren();
  historyWarnings.replaceChildren();
  historySections.replaceChildren();
  historyCitationsCard.hidden = true;
  historyTrace.replaceChildren();
  document.getElementById('history-question').textContent = '';
  scrollArea.scrollTop = 0;
  historyViewId.textContent = t('history.loadedId', { id });
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(id)}`);
    const body = await response.json().catch(() => null);
    if (request !== archiveRequest) return;
    if (!response.ok || !body?.ok) {
      historySections.replaceChildren(
        el('div', 'warning', t('history.openFailed', { message: body?.error?.message ?? response.status })),
      );
      return;
    }
    document.getElementById('history-question').textContent = body.run.question ?? '';
    const nodes = historyTargets();
    nodes.warnings.replaceChildren();
    renderMeta(body.run, nodes);
    renderWarnings(body.run, nodes);
    renderSections(body.run, nodes);
    renderCitations(body.run, nodes);
    renderTrace(body.run, nodes);
    historyView.scrollIntoView?.({ block: 'start' });
  } catch (err) {
    if (request !== archiveRequest) return;
    historySections.replaceChildren(el('div', 'warning', t('history.openFailed', { message: err.message })));
  }
}

historyRefresh.addEventListener('click', () => void loadHistory());

// ---------- 本机 BYOK 配置 ----------

function renderPresets(presets) {
  presetsEl.replaceChildren();
  const buttons = presets ?? [];
  for (const preset of buttons) {
    const button = el('button', 'secondary preset', preset.label);
    button.type = 'button';
    button.addEventListener('click', () => {
      cfgApiBase.value = preset.apiBase ?? '';
    });
    presetsEl.appendChild(button);
  }
  const custom = el('button', 'secondary preset', t('settings.presetCustom'));
  custom.type = 'button';
  custom.addEventListener('click', () => {
    cfgApiBase.value = '';
    cfgApiBase.focus();
  });
  presetsEl.appendChild(custom);
}

function renderConfigView(view) {
  const parts = [];
  parts.push(view.model ? t('settings.statusConfigured', { model: view.model }) : t('settings.statusNotConfigured'));
  parts.push(view.hasApiKey ? t('settings.statusKeyPresent', { masked: view.maskedApiKey ?? '***' }) : t('settings.statusKeyMissing'));
  settingsStatus.textContent = parts.join(' · ');
  const configured = Boolean(view.model && view.hasApiKey);
  document.getElementById('model-status').textContent = configured ? view.model : t('workbench.notReady');
  document.getElementById('settings-dot').classList.toggle('configured', configured);
  document.getElementById('onboarding').hidden = configured;

  const sourceKey = `settings.statusSource.${view.storageMode}`;
  settingsSource.textContent = t(sourceKey) === sourceKey ? '' : t(sourceKey);

  // 密码框永远不回显旧密钥：只提示是否已有密钥。
  cfgApiKey.value = '';
  cfgApiKey.placeholder = view.hasApiKey ? t('settings.apiKeyPlaceholder') : '';
  cfgApiBase.value = view.apiBase ?? '';
  cfgModel.value = view.model ?? '';

  renderPresets(view.presets);
  renderNotes(view.notes);
  renderBadge(view);
}

function renderNotes(notes) {
  cfgNotes.replaceChildren();
  const list = notes ?? [];
  cfgNotes.hidden = list.length === 0;
  for (const note of list) cfgNotes.appendChild(el('li', null, note));
}

function renderBadge(view) {
  const badge = document.getElementById('stage-badge');
  const parts = [t('page.badge.base')];
  parts.push(view.model ? t('page.badge.model', { model: view.model }) : t('page.badge.modelMissing'));
  parts.push(view.hasApiKey ? t('page.badge.keyPresent') : t('page.badge.keyMissing'));
  badge.textContent = parts.join(' · ');
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config');
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok) {
      renderConfigView(body.config);
      if (!body.config.hasApiKey || !body.config.model) {
        setStatus(t('status.notConfigured'));
        document.getElementById('onboarding').hidden = false;
      }
      return;
    }
  } catch {
    // 配置接口不可用时保持默认值，不阻塞提问。
  }
  setStatus(t('status.cannotConnect'));
}

function setConfigStatus(text) {
  cfgStatus.textContent = text;
}

async function saveConfig() {
  const payload = {
    apiBase: cfgApiBase.value.trim(),
    model: cfgModel.value.trim(),
  };
  const key = cfgApiKey.value.trim();
  // 空字符串表示「沿用当前已生效的密钥」，不把空值发给服务端。
  if (key) payload.apiKey = key;

  cfgSave.disabled = true;
  setConfigStatus(t('settings.saving'));
  try {
    const response = await fetch('/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      setConfigStatus(`${t('settings.saveFailed')}：${body?.error?.message ?? response.status}`);
      return;
    }
    renderConfigView(body.config);
    renderNotes([...(body.notes ?? []), ...(body.config.notes ?? [])]);
    setConfigStatus(t('settings.saved'));
  } catch (err) {
    setConfigStatus(`${t('settings.saveFailed')}：${err.message}`);
  } finally {
    cfgSave.disabled = false;
  }
}

async function resetConfig() {
  cfgReset.disabled = true;
  setConfigStatus(t('settings.saving'));
  try {
    const response = await fetch('/api/config', { method: 'DELETE' });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      setConfigStatus(`${t('settings.saveFailed')}：${body?.error?.message ?? response.status}`);
      return;
    }
    renderConfigView(body.config);
    renderNotes([...(body.notes ?? []), ...(body.config.notes ?? [])]);
    setConfigStatus(t('settings.resetDone'));
  } catch (err) {
    setConfigStatus(`${t('settings.saveFailed')}：${err.message}`);
  } finally {
    cfgReset.disabled = false;
  }
}

cfgSave.addEventListener('click', saveConfig);
cfgReset.addEventListener('click', resetConfig);

function closeSidebar() {
  document.body.classList.remove('sidebar-open');
  sidebarToggle.setAttribute('aria-expanded', 'false');
  sidebarBackdrop.hidden = true;
}

sidebarToggle.addEventListener('click', () => {
  const open = document.body.classList.toggle('sidebar-open');
  sidebarToggle.setAttribute('aria-expanded', String(open));
  sidebarBackdrop.hidden = !open;
});
sidebarBackdrop.addEventListener('click', closeSidebar);
sidebarBackdrop.setAttribute('aria-label', t('workbench.close'));

document.getElementById('open-settings').addEventListener('click', () => settingsPanel.showModal());
document.getElementById('onboarding-settings').addEventListener('click', () => settingsPanel.showModal());
document.getElementById('close-settings').addEventListener('click', () => settingsPanel.close());
settingsPanel.addEventListener('close', () => { cfgApiKey.value = ''; });

pickFolder.addEventListener('click', async () => {
  if (!desktop || activeController) return;
  try {
    const folder = await desktop.pickRepoFolder();
    if (!folder) return;
    resetConversation();
    repoInput.value = folder;
    refInput.value = '';
    questionInput.focus();
  } catch {
    showError({ code: 'FOLDER_PICK_FAILED', message: t('workbench.folderFailed') });
  }
});

if (desktop) document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[href]');
  if (!link) return;
  event.preventDefault();
  if (!isSafeLinkUrl(link.href)) return;
  desktop.openExternal(link.href).then((opened) => {
    if (!opened) setStatus(t('workbench.externalFailed'));
  }).catch(() => setStatus(t('workbench.externalFailed')));
});

async function initDesktop() {
  if (!desktop) return;
  document.body.classList.add('desktop');
  document.body.classList.toggle('macos', desktop.platform === 'darwin');
  pickFolder.hidden = false;
  try {
    const info = await desktop.appInfo();
    document.getElementById('git-warning').hidden = info.git;
  } catch {
    setStatus(t('workbench.desktopInfoFailed'));
  }
}

// ---------- 启动 ----------

/** 把带 data-i18n 的静态元素替换成字典里的文案（占位符单独处理）。 */
function applyStaticI18n() {
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    const text = t(key);
    if (typeof text === 'string' && text !== key) node.textContent = text;
  }
  // placeholder / title 这类属性不在 textContent 里，单独按 key 填。
  repoInput.placeholder = t('form.repoPlaceholder');
  refInput.placeholder = t('form.refPlaceholder');
  questionInput.placeholder = t('form.questionPlaceholder');
  document.title = t('page.title');
}

applyStaticI18n();
void tGroup('progress.toolStart');
renderTurns();
renderExampleQuestions();
await Promise.all([loadConfig(), loadQuickRepos(), loadHistory(), initDesktop()]);
document.documentElement.dataset.appReady = 'true';
