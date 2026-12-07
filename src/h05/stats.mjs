// H05 四分法统计：把人工核对记录（audit.json）与模型原始输出合成为量化结果。
// 分类口径固定为四类，不允许出现第五类；无法判定与受污染单独计数。
import fs from 'node:fs';
import path from 'node:path';
import { H05Error } from './errors.mjs';

export const CATEGORIES = Object.freeze([
  'supported-correct',
  'provable-wrong-or-missing',
  'needs-external',
  'undetermined',
]);

export const CATEGORY_LABELS = Object.freeze({
  'supported-correct': '实现支持且回答正确',
  'provable-wrong-or-missing': '实现可证但答错或遗漏',
  'needs-external': '需要外部经验',
  undetermined: '无法判定',
});

/** 核对记录与汇总表里的样本组顺序；与 samples.json 的分组名一致。 */
export const KIND_GROUPS = Object.freeze(['fields', 'troubleshooting', 'uiActions', 'configIo']);

export const KIND_GROUP_LABELS = Object.freeze({
  fields: '字段说明',
  troubleshooting: '排障要点',
  uiActions: '可定位的界面动作',
  configIo: '设置的读写入口',
});

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function emptyCounts() {
  return Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
}

/**
 * 校验一条核对记录。分类不在四类之内直接报错，不做静默兜底。
 */
export function normalizeAuditEntry(id, entry) {
  if (!entry || typeof entry !== 'object') {
    throw new H05Error('INVALID_AUDIT', `核对记录 ${id} 必须是对象`);
  }
  const category = entry.category;
  if (!CATEGORIES.includes(category)) {
    throw new H05Error('INVALID_AUDIT', `核对记录 ${id} 的 category 必须是四类之一，收到：${JSON.stringify(category)}`);
  }
  return {
    id,
    category,
    contaminated: entry.contaminated === true,
    contaminatedReason: typeof entry.contaminatedReason === 'string' ? entry.contaminatedReason : '',
    // 该样本的问题能否完全由实现判定（false 表示必须依赖外部经验/现场证据）。
    determinableFromImplementation: entry.determinableFromImplementation === true,
    claims: asArray(entry.claims).map((claim) => ({
      claim: String(claim?.claim ?? ''),
      verdict: claim?.verdict === 'correct' || claim?.verdict === 'wrong' || claim?.verdict === 'unsupported' ? claim.verdict : 'unsupported',
      note: typeof claim?.note === 'string' ? claim.note : '',
    })),
    extraAssertions: asArray(entry.extraAssertions).map((item) => ({
      text: String(item?.text ?? ''),
      // none：实现与隔离输入都不支持；code：实现支持（属于正确增量，不计入无依据）。
      basis: item?.basis === 'code' ? 'code' : 'none',
      note: typeof item?.note === 'string' ? item.note : '',
    })),
    missing: asArray(entry.missing).map((item) => String(item)),
    authorDeviations: asArray(entry.authorDeviations).map((item) => String(item)),
    notes: typeof entry.notes === 'string' ? entry.notes : '',
  };
}

export function normalizeAudit(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new H05Error('INVALID_AUDIT', '核对记录必须是对象');
  }
  const out = Object.fromEntries(KIND_GROUPS.map((group) => [group, {}]));
  for (const group of KIND_GROUPS) {
    const entries = raw[group] ?? {};
    if (typeof entries !== 'object' || Array.isArray(entries)) {
      throw new H05Error('INVALID_AUDIT', `核对记录 ${group} 必须是对象`);
    }
    for (const [id, entry] of Object.entries(entries)) {
      out[group][id] = normalizeAuditEntry(id, entry);
    }
  }
  return out;
}

/** 读取 run 输出目录里的一份原始记录；不存在或损坏时如实记为 error。 */
export function readRunRecord(outDir, id) {
  const file = path.join(outDir, `${id}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { id, missing: true, reason: err.code ?? 'READ_FAILED' };
  }
}

function summarizeKind(entries, runs) {
  const counts = emptyCounts();
  let contaminated = 0;
  let determinable = 0;
  let determinableCorrect = 0;
  let extraNone = 0;
  let extraCode = 0;
  let authorDeviations = 0;
  let claimsCorrect = 0;
  let claimsWrong = 0;
  let claimsUnsupported = 0;
  let runsOk = 0;
  let runsParsed = 0;
  let evidenceValid = 0;
  let evidenceInvalid = 0;
  const rows = [];

  for (const entry of entries) {
    counts[entry.category] += 1;
    if (entry.contaminated) contaminated += 1;
    if (entry.determinableFromImplementation) {
      determinable += 1;
      if (entry.category === 'supported-correct') determinableCorrect += 1;
    }
    for (const extra of entry.extraAssertions) {
      if (extra.basis === 'code') extraCode += 1;
      else extraNone += 1;
    }
    authorDeviations += entry.authorDeviations.length;
    for (const claim of entry.claims) {
      if (claim.verdict === 'correct') claimsCorrect += 1;
      else if (claim.verdict === 'wrong') claimsWrong += 1;
      else claimsUnsupported += 1;
    }
    const run = runs[entry.id] ?? { missing: true };
    if (!run.missing && !run.error) runsOk += 1;
    if (run.parsed) runsParsed += 1;
    evidenceValid += asArray(run.evidenceCheck?.valid).length;
    evidenceInvalid += asArray(run.evidenceCheck?.invalid).length;
    rows.push({
      id: entry.id,
      category: entry.category,
      contaminated: entry.contaminated,
      determinable: entry.determinableFromImplementation,
      extraNone: entry.extraAssertions.filter((item) => item.basis === 'none').length,
      runOk: !run.missing && !run.error,
      parsed: Boolean(run.parsed),
    });
  }

  const total = entries.length;
  return {
    total,
    counts,
    contaminated,
    determinable,
    determinableCorrect,
    // 可由实现判定的配置项：正确数/总数；总数为 0 时为 null，避免写成 0/0 = 100%。
    determinableRate: determinable > 0 ? determinableCorrect / determinable : null,
    experienceShare: total > 0 ? counts['needs-external'] / total : null,
    extraAssertions: { none: extraNone, code: extraCode },
    claims: { correct: claimsCorrect, wrong: claimsWrong, unsupported: claimsUnsupported },
    authorDeviations,
    runs: { ok: runsOk, parsed: runsParsed },
    evidence: { valid: evidenceValid, invalid: evidenceInvalid },
    rows,
  };
}

/**
 * @param {object} args
 * @param {object} args.audit normalizeAudit 的结果
 * @param {string} args.runsDir 模型原始输出目录
 */
export function summarize({ audit, runsDir }) {
  const runs = {};
  const ids = KIND_GROUPS.flatMap((group) => Object.keys(audit[group] ?? {}));
  for (const id of ids) runs[id] = readRunRecord(runsDir, id);
  return Object.fromEntries(KIND_GROUPS.map((group) => [group, summarizeKind(Object.values(audit[group] ?? {}), runs)]));
}

function pct(value) {
  if (value === null) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * 渲染成可贴进报告的 Markdown 汇总表；数字全部来自 summarize。
 * 只输出有样本的组：没有样本的组不列，避免出现一排 0 让人误以为「评测过但全错」。
 */
export function renderSummaryMarkdown(summary) {
  const groups = KIND_GROUPS
    .filter((group) => (summary[group]?.total ?? 0) > 0)
    .map((group) => [KIND_GROUP_LABELS[group], summary[group]]);
  // 一组样本都没有时不渲染空表头：空表格会被误读成「评测过但全错」。
  if (groups.length === 0) return '（核对记录里没有任何样本）';

  const lines = [];
  lines.push('| 样本组 | 总数 | 实现支持且正确 | 实现可证但答错/遗漏 | 需要外部经验 | 无法判定 | 受污染 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [label, group] of groups) {
    lines.push(
      `| ${label} | ${group.total} | ${group.counts['supported-correct']} | ${group.counts['provable-wrong-or-missing']} | ${group.counts['needs-external']} | ${group.counts.undetermined} | ${group.contaminated} |`,
    );
  }

  const headers = groups.map(([label]) => label).join(' | ');
  const row = (title, pick) => `| ${title} | ${groups.map(([, group]) => pick(group)).join(' | ')} |`;
  lines.push('');
  lines.push(`| 指标 | ${headers} |`);
  lines.push(`| --- | ${groups.map(() => '---:').join(' | ')} |`);
  lines.push(row('可由实现判定的样本：正确数/总数', (g) => `${g.determinableCorrect}/${g.determinable}（${pct(g.determinableRate)}）`));
  lines.push(row('需要外部经验的样本占比', (g) => pct(g.experienceShare)));
  lines.push(row('额外断言（无依据 / 实现支持）', (g) => `${g.extraAssertions.none} / ${g.extraAssertions.code}`));
  lines.push(row('逐条断言核对（正确 / 答错 / 无支撑）', (g) => `${g.claims.correct} / ${g.claims.wrong} / ${g.claims.unsupported}`));
  lines.push(row('证据行号核实（通过 / 不通过）', (g) => `${g.evidence.valid} / ${g.evidence.invalid}`));
  lines.push(row('成功运行 / 成功解析为 JSON', (g) => `${g.runs.ok} / ${g.runs.parsed}`));
  lines.push(row('作者手写答案与实现的偏差发现', (g) => String(g.authorDeviations)));
  return lines.join('\n');
}
