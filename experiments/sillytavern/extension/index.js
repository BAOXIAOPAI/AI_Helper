import { snapshot, checkConnection } from './sillytavern.js';
import { explain } from './diagnosis.js';

const panel = document.createElement('section');
panel.id = 'ai-helper-panel';
panel.hidden = true;
panel.innerHTML = `
    <header><strong>连接排查 · 实验版</strong><button type="button" data-action="close" aria-label="关闭排查面板">×</button></header>
    <p>读取连接摘要，使用酒馆的接口检查模型列表。不会修改设置、读取聊天或发送给另一个 AI；当前尚未接入 AI 解释。</p>
    <p>检查会向当前配置的服务发起模型列表请求，使用酒馆保存的凭据；不发送生成请求。</p>
    <div class="ai-helper-actions">
        <button type="button" data-action="read">读取摘要</button>
        <button type="button" data-action="check">检查连接</button>
        <button type="button" data-action="cancel" disabled>取消</button>
        <button type="button" data-action="export" disabled>导出报告</button>
    </div>
    <p data-role="message" role="status">等待检查。</p>
    <pre data-role="result"></pre>`;
const toggle = document.createElement('button');
toggle.id = 'ai-helper-toggle';
toggle.type = 'button';
toggle.textContent = '连接排查';
toggle.addEventListener('click', () => { panel.hidden = !panel.hidden; });
document.body.append(toggle, panel);

let report;
let controller;
const button = name => panel.querySelector(`[data-action="${name}"]`);
const message = panel.querySelector('[data-role="message"]');
const result = panel.querySelector('[data-role="result"]');
button('close').onclick = () => { panel.hidden = true; };
button('cancel').onclick = () => controller?.abort();

async function run(check) {
    report = undefined;
    result.textContent = '';
    button('export').disabled = true;
    button('read').disabled = button('check').disabled = true;
    button('cancel').disabled = !check;
    controller = new AbortController();
    message.textContent = check ? '正在检查连接…' : '正在读取摘要…';
    try {
        report = check ? await checkConnection(controller.signal) : { summary: await snapshot() };
        message.textContent = check ? explain(report.observation) : '已读取最少必要摘要，地址、密钥、模型名称和聊天内容不进入报告。';
        result.textContent = JSON.stringify(report, null, 2);
        button('export').disabled = false;
    } catch (error) {
        // Adapter errors are fixed local messages; no raw response body is shown.
        message.textContent = error instanceof TypeError || error.name === 'TimeoutError'
            ? '无法读取酒馆状态，请确认测试实例仍在运行。' : error.message;
    } finally {
        controller = undefined;
        button('read').disabled = button('check').disabled = false;
        button('cancel').disabled = true;
    }
}
button('read').onclick = () => run(false);
button('check').onclick = () => run(true);
button('export').onclick = () => {
    if (!report) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'ai-helper-report.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
};
