// 界面文案外置：默认 zh-CN，结构化字典。
// app.js 只通过 t('key', params) 取文案，不再硬编码中文；为后续多语言留口。
// 这里只有浏览器会用到的文案，服务端不依赖本文件。

export const DEFAULT_LOCALE = 'zh-CN';

const zhCN = {
  page: {
    title: 'AI Helper · 源码问答原型',
    tagline:
      '贴出 GitHub 仓库链接，用大白话提问。助手只读检索对应版本的文档与源码，给出可以照着做的步骤和依据。',
    badge: {
      base: '验证阶段原型 · 只读',
      model: ({ model }) => `模型 ${model}`,
      modelMissing: '模型未配置',
      keyPresent: '已配置密钥',
      keyMissing: '未配置密钥',
    },
  },

  workbench: {
    newQuestion: '+ 新建提问',
    repositories: '快捷仓库 / 本机缓存',
    history: '历史记录',
    workspace: '源码问答工作台',
    toggleSidebar: '侧栏',
    pickFolder: '选择本地文件夹',
    welcome: '把不懂的地方，变成下一步',
    getStarted: '两步开始，不用懂代码',
    stepOne: '打开设置，填入模型服务提供的接口地址、密钥和模型名。',
    stepTwo: '贴上 GitHub 仓库链接或选择本地目录，用自己的话提问。',
    configure: '设置模型与密钥',
    gitMissing: '这台电脑还没有检测到 git。你仍可查询本地目录；下载 GitHub 仓库需要先安装 git，安装后请重启客户端。',
    close: '关闭',
    pasteHint: '粘贴自动脱敏 · 发送前仍请核对',
    saveRun: '保存到历史',
    answerDetails: '版本与检索详情',
    conversation: '问答记录',
    liveTools: '查看实时工具动态',
    notReady: '尚未配置 · 点此开始',
    folderFailed: '无法选择文件夹，请手动填写目录。',
    externalFailed: '无法打开该链接，仅支持 http / https 网页。',
    desktopInfoFailed: '无法读取本机工具信息；可先尝试查询本地目录。',
    contextLocked: '追问沿用本轮仓库与版本；换仓库请新建提问。',
  },

  form: {
    repoLabel: '仓库',
    repoPlaceholder: 'https://github.com/<owner>/<repo> 或本地仓库目录',
    repoHelp: '支持 GitHub 仓库根链接，或本机已检出的仓库目录。',
    quickRepoCached: ({ kind }) => (kind === 'lab' ? '实验目录' : '已缓存'),
    quickReposEmpty: '本机还没有缓存的仓库。首次提问会按链接自动下载到 .local/repos/。',
    quickReposFailed: '读取本机仓库列表失败，可手动填写仓库链接。',
    quickRepoApply: ({ label }) => `填入仓库 ${label}`,
    refLabel: '版本 / ref（可选）',
    refPlaceholder: '留空，或填「关于」里看到的版本号',
    modeLegend: '检索范围',
    modeSource: '文档 + 源码',
    modeDocs: '仅文档',
    questionLabel: '问题',
    questionPlaceholder: '例如：这个软件在哪里设置模型地址？改了以后什么时候生效？',
    examplesLabel: '新手示例问题（点一下填入）',
    examples: [
      '这个软件在哪里设置模型地址？改了以后什么时候生效？',
      '我在设置里打开了这个开关，为什么没有反应？',
      '启动时弹出这个提示是什么意思？我该按哪一步排查？',
    ],
    submit: '提问',
    stop: '停止回答',
    stopping: '正在停止…',
    redactCheck: '脱敏检查',
  },

  redact: {
    found: ({ count }) => `已自动脱敏 ${count} 处疑似密钥 / 令牌，内容已就地替换为「[已脱敏]」。`,
    foundTypes: ({ types }) => `涉及类别：${types}。`,
    types: {
      authorization: 'Authorization 头',
      bearer: 'Bearer 令牌',
      github: 'GitHub 令牌',
      openai: 'sk- 开头密钥',
      aws: 'AWS 密钥',
      google: 'Google 密钥',
      'service-token': '常见服务令牌',
      jwt: 'JWT',
      'key-value': 'key=value 凭据',
      'long-key': '长随机串',
    },
    clean: '没有发现疑似密钥，可以直接提交。',
    nothing: '输入框是空的，先粘贴内容再检查。',
    note: '脱敏只在本页面内完成，替换后的内容才会发给本机服务；密钥不会写入归档。',
  },

  followUp: {
    placeholder: '例如：我按第一步做了，现在报这个错……（粘贴内容会自动脱敏）',
    submit: '发送追问',
    turnLabel: ({ n }) => `第 ${n} 轮`,
    limit: ({ max }) => `只带上最近 ${max} 轮；更早的对话不再作为上下文。`,
  },

  history: {
    loading: '正在读取历史记录…',
    empty: '还没有历史记录。提问时勾选「保存到历史」，即可在这里回看。',
    failed: ({ message }) => `读取历史记录失败：${message}`,
    refresh: '刷新',
    openFailed: ({ message }) => `读取这条归档失败：${message}`,
    itemTitle: ({ question }) => question || '（无问题内容）',
    itemMeta: ({ rounds, citations, mode }) =>
      `${rounds ?? '—'} 轮 · 已核实引用 ${citations} 条 · ${mode === 'docs-only' ? '仅文档' : mode === 'docs-and-source' ? '文档 + 源码' : '—'}`,
    failedTag: ({ code }) => `失败：${code}`,
    forcedTag: '预算用尽强制收尾',
    readOnlyNote: '历史回看是只读的：不会重新调用模型，也不会修改归档文件。',
    loadedId: ({ id }) => `正在回看归档 ${id}`,
    unknownRepo: '（未记录仓库）',
  },

  markdown: {
    copy: '复制',
    copied: '已复制',
  },

  settings: {
    summary: '模型与密钥设置',
    statusConfigured: ({ model }) => `已配置模型 ${model}`,
    statusNotConfigured: '未配置模型',
    statusKeyMissing: '缺少密钥',
    statusKeyPresent: ({ masked }) => `密钥 ${masked}`,
    statusSource: {
      env: '来源：环境变量 / .env',
      keychain: '来源：本机钥匙串（界面保存）',
      safeStorage: '来源：系统安全存储加密（应用数据目录）',
      memory: '来源：仅本次进程内存（不落盘）',
    },
    presetLabel: '供应商快捷填入',
    presetCustom: '自定义',
    apiBaseLabel: 'API Base',
    apiBaseHelp: 'OpenAI 兼容接口地址，会自动补 /chat/completions。',
    apiKeyLabel: 'API Key',
    apiKeyPlaceholder: '留空表示沿用当前已生效的密钥',
    apiKeyHelp: '密码框不回显旧密钥。桌面端优先使用系统安全存储加密，浏览器版使用本机钥匙串；不可用时仅在本次进程内存生效，不存明文、不写 .env 或浏览器。',
    modelLabel: 'Model',
    modelHelp: '需要支持 function / tool calling 的模型名。',
    save: '保存设置',
    reset: '重置为环境默认',
    saving: '保存中…',
    saved: '设置已保存。',
    resetDone: '已清除界面保存的配置，恢复使用环境变量 / .env。',
    saveFailed: '保存失败',
    securityNote: '只读 · 本地回环 127.0.0.1 · 密钥不进入回答',
  },

  progress: {
    heading: '检索进度',
    idle: '等待提问。',
    resolvingRepo: ({ repo }) => `正在定位仓库${repo ? ` ${repo}` : ''}…`,
    repoReady: ({ commit }) => `仓库已就绪${commit ? `（提交 ${String(commit).slice(0, 7)}）` : ''}`,
    roundStart: ({ round, maxRounds }) => `第 ${round}/${maxRounds} 轮：正在思考下一步检索`,
    toolStart: {
      find_docs: '查找文档入口',
      list_files: ({ path }) => `列出目录 ${path ?? '.'}`,
      search_text: ({ pattern }) => `搜索 ${pattern ?? ''}`,
      read_file: ({ path }) => `读取 ${path ?? ''}`,
      verify_citation: ({ path }) => `核实引用 ${path ?? ''}`,
    },
    toolEnd: {
      ok: ({ count }) => `完成${count === null || count === undefined ? '' : `（${count} 条）`}`,
      failed: ({ code }) => `失败（${code}）`,
    },
    synthesizing: '已收尾，正在生成最终回答…',
    done: ({ rounds }) => `完成，共 ${rounds} 轮。`,
    error: ({ code }) => `出错：${code}`,
    stopped: '已停止回答。',
    remaining: ({ n }) => `剩余工具预算 ${n}`,
    elapsed: ({ s }) => `已用 ${s} 秒`,
  },

  status: {
    starting: '正在提交问题…',
    notConfigured: '尚未配置模型与密钥，请在「模型与密钥设置」里录入后提问。',
    cannotConnect: '无法连接本地服务。',
    done: '完成。',
    newTopic: '已清空追问上下文，可以开始新话题。',
  },

  error: {
    heading: '这次没答出来',
    codeLabel: ({ code }) => `错误类型：${code}`,
    missingInput: '请填写仓库和问题。',
    network: ({ message }) => `请求失败：${message}`,
    stream: '流式响应中途断开，请重试。',
    noResult: '服务没有返回可解析的结果',
    http: ({ status }) => `HTTP_${status}`,
  },

  result: {
    metaRepo: '仓库',
    metaRef: '版本 / ref',
    metaRefRequested: ({ ref, kind }) => `${ref}（${kind ?? '未确认类型'}）`,
    metaRefDefault: '未指定（默认分支最新提交）',
    metaCommit: '固定提交',
    metaCommitMissing: '无法解析（引用只写本地路径与行号）',
    metaMode: '检索范围',
    modeSource: '文档 + 源码',
    modeDocs: '仅文档',
    metaProcessLabel: '检索过程',
    metaProcess: ({ rounds, toolCalls, model }) =>
      `${rounds} 轮 · ${toolCalls} 次工具调用 · 模型 ${model ?? '未知'}`,
    metaFollowUpLabel: '追问上下文',
    metaFollowUp: ({ turns }) => `带入了 ${turns} 轮先前对话`,
    metaSavedAt: '归档时间',
    unstructuredTitle: '回答（未按固定小节输出，原样保留）',
    citationsTitle: '源码与文档引用',
    citationsHelp: '以下引用已在仓库内核实（文件存在、行号在范围内）。',
    citationLink: '在 GitHub 查看该提交的文件',
    citationLocal: '（本地仓库，无固定提交链接）',
    unverifiedTitle: '无法核实的引用',
    traceSummary: '本次查阅了哪些文件 / 工具轨迹',
    traceUsage: ({ calls, searches, files }) =>
      `工具调用 ${calls} 次 · 搜索 ${searches} 次 · 读取文件 ${files} 个`,
    traceFilesRead: '读取过的文件',
    traceOrder: '工具调用顺序',
    traceNoTools: '本次没有调用工具。',
    traceRound: ({ round }) => `（第 ${round} 轮）`,
    traceFailed: ({ code, message }) => `失败：${code} ${message}`,
    traceLines: ({ start, end }) => `行 ${start}-${end}`,
    traceCount: ({ n }) => `${n} 条`,
    traceTotal: ({ n }) => `共 ${n} 处匹配`,
    traceEngine: ({ engine }) => `引擎 ${engine}`,
    traceFirstPaths: ({ paths }) => `如 ${paths}`,
    traceHitFiles: ({ files }) => `命中 ${files}`,
    readOnlyNote: '只读：不修改目标软件，不执行仓库里的任何代码；密钥不会进入回答。',
    historyTitle: '历史归档回看',
  },
};

export const MESSAGES = { 'zh-CN': zhCN };

export const SUPPORTED_LOCALES = Object.keys(MESSAGES);

function lookup(locale, key) {
  const parts = key.split('.');
  let node = MESSAGES[locale];
  for (const part of parts) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

/**
 * 取文案。key 用点号路径，例如 t('progress.toolStart.search_text', args)。
 * 取不到时返回 key 本身而不是抛错：界面缺词不应该让整个页面停摆。
 */
export function t(key, params = undefined, locale = DEFAULT_LOCALE) {
  const value = lookup(locale, key) ?? lookup(DEFAULT_LOCALE, key);
  if (typeof value === 'function') return value(params ?? {});
  if (value === undefined) return key;
  if (typeof value === 'string' && params && typeof params === 'object') {
    // 支持 {name} 形式的占位符；没有对应参数时原样留下，方便发现漏传。
    return value.replace(/\{(\w+)\}/g, (match, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : match,
    );
  }
  return value;
}

/** 取一个对象型节点（例如整组 toolStart 标签），缺词时返回空对象。 */
export function tGroup(key, locale = DEFAULT_LOCALE) {
  const value = lookup(locale, key) ?? lookup(DEFAULT_LOCALE, key);
  return value !== null && typeof value === 'object' ? value : {};
}
