// H05 实验的外部配置与样本清单加载。
// 隔离范围、样本题目、切片关键词都放在仓库外的 JSON 里，跟踪代码里不出现任何项目专属内容。
import fs from 'node:fs';
import { H05Error } from './errors.mjs';

export function loadJsonFile(file, label = '配置文件') {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new H05Error('FILE_NOT_FOUND', `${label}不存在：${file}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new H05Error('INVALID_JSON', `${label}不是合法 JSON：${file}（${err.message}）`);
  }
}

// 单个字符串按单元素数组处理，省得每个样本都写方括号。
const strList = (value) => {
  if (typeof value === 'string') return value ? [value] : [];
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : [];
};

/** 校验样本清单；样本 id 必须在全部样本组里各自唯一。 */
export function normalizeSamples(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new H05Error('INVALID_SAMPLES', '样本清单必须是对象');
  }
  const base = (sample) => ({
    ...sample,
    sections: strList(sample.sections),
    terms: strList(sample.terms),
    sectionTerms: sample.sectionTerms && typeof sample.sectionTerms === 'object' ? sample.sectionTerms : {},
    // 界面控件来源（可选）：与隔离 HTML 的来源名对应。
    htmlSources: strList(sample.htmlSources),
    htmlTerms: strList(sample.htmlTerms),
  });
  const requireString = (sample, index, group, key) => {
    if (typeof sample[key] !== 'string' || !sample[key]) {
      throw new H05Error('INVALID_SAMPLES', `${group}[${index}] 缺少 ${key}`);
    }
  };
  const mapGroup = (group, required) => (Array.isArray(raw[group]) ? raw[group] : []).map((sample, i) => {
    if (!sample || typeof sample.id !== 'string' || !sample.id) {
      throw new H05Error('INVALID_SAMPLES', `${group}[${i}] 缺少字符串 id`);
    }
    for (const name of required) requireString(sample, i, group, name);
    return base(sample);
  });

  const fields = mapGroup('fields', ['key', 'question']);
  const troubleshooting = mapGroup('troubleshooting', ['symptom']);
  // 界面动作与设置读写入口：样本形状不同，分别校验必填字段。
  const uiActions = mapGroup('uiActions', ['action']);
  const configIo = mapGroup('configIo', ['key', 'question']);

  const ids = [...fields, ...troubleshooting, ...uiActions, ...configIo].map((sample) => sample.id);
  if (new Set(ids).size !== ids.length) {
    throw new H05Error('INVALID_SAMPLES', '样本 id 有重复');
  }
  if (ids.some((id) => !/^[A-Za-z0-9_-]+$/.test(id))) {
    throw new H05Error('INVALID_SAMPLES', '样本 id 只能含字母、数字、下划线与连字符');
  }
  return { ...raw, fields, troubleshooting, uiActions, configIo };
}
