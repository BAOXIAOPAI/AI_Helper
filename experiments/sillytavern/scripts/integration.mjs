import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// Real ST + real browser + real refused TCP connection. No route interception.
const lab = fileURLToPath(new URL('../../../.local/lab/', import.meta.url));
assert.equal(await fs.realpath(lab), lab.replace(/\/$/, ''));
const state = JSON.parse(await fs.readFile(`${lab}instance.json`, 'utf8'));
assert.ok(state.port >= 18123 && state.port <= 18133);
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
page.setDefaultTimeout(15000);
const results = [];
let requests = 0;
page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/backends/chat-completions/status') requests++;
});
try {
    await page.goto(`http://127.0.0.1:${state.port}`);
    await page.locator('#ai-helper-toggle').waitFor({ timeout: 30000 });
    const onboarding = page.locator('dialog[open] .popup-input');
    if (await onboarding.isVisible()) {
        await onboarding.fill('AI Helper Test');
        await page.locator('dialog[open] .popup-button-ok').click();
    }
    // Refuse to overwrite a previously configured API, even in this lab.
    const existingUrl = await page.locator('#custom_api_url_text').inputValue();
    assert.ok(existingUrl === '' || existingUrl === 'invalid-url', '实验连接已配置，拒绝覆盖。请使用全新实验数据运行。');
    const original = {
        mainApi: await page.locator('#main_api').inputValue(),
        source: await page.locator('#chat_completion_source').inputValue(),
    };
    const action = name => page.locator(`#ai-helper-panel [data-action="${name}"]`);
    const message = page.locator('#ai-helper-panel [data-role="message"]');
    const report = page.locator('#ai-helper-panel [data-role="result"]');
    const openConnections = async () => {
        await page.waitForTimeout(400); // ST closes drawers with a slide animation.
        if (!(await page.locator('#main_api').isVisible())) await page.locator('#API-status-top').click();
        await page.waitForTimeout(400);
    };
    await page.locator('#ai-helper-toggle').click();
    await action('read').click();
    await action('read').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#ai-helper-panel pre').textContent.includes('SillyTavern'));
    assert.equal(JSON.parse(await report.textContent()).summary.version, '1.19.0');
    results.push({ case: '真实宿主加载和摘要读取', passed: true });
    await action('close').click();
    await openConnections();
    await page.locator('#main_api').selectOption('openai');
    await page.locator('#chat_completion_source').selectOption('custom');
    try {
        await page.locator('#custom_api_url_text').fill('invalid-url');
        await page.locator('#custom_api_url_text').dispatchEvent('input');
        await page.waitForFunction(() => SillyTavern.getContext().chatCompletionSettings.custom_url === 'invalid-url');
        await page.locator('#ai-helper-toggle').click();
        const beforeInvalid = requests;
        await action('check').click();
        await page.waitForFunction(() => document.querySelector('#ai-helper-panel [role=status]').textContent.includes('格式不正确'));
        assert.equal(requests, beforeInvalid);
        results.push({ case: '真实界面无效地址，阻止错误请求', passed: true });
        await action('close').click();
        await openConnections();
        const server = net.createServer();
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const closedPort = server.address().port;
        await new Promise(resolve => server.close(resolve));
        await page.locator('#custom_api_url_text').fill(`http://127.0.0.1:${closedPort}/v1`);
        await page.locator('#custom_api_url_text').dispatchEvent('input');
        await page.waitForFunction(() => SillyTavern.getContext().chatCompletionSettings.custom_url.startsWith('http://127.0.0.1:'));
        await page.locator('#ai-helper-toggle').click();
        const beforeRefused = requests;
        await action('check').click();
        await page.waitForFunction(() => !document.querySelector('#ai-helper-panel [data-action=check]').disabled, null, { timeout: 20000 });
        console.log('连接观察：', await report.textContent(), await message.textContent());
        assert.equal(requests, beforeRefused + 1);
        assert.match(await message.textContent(), /证据不足/);
        const output = JSON.parse(await report.textContent());
        assert.equal(output.observation.kind, 'upstream-error');
        assert.equal(output.summary.mainApi, 'openai');
        assert.equal(output.summary.source, 'custom');
        assert.ok(!JSON.stringify(output).includes(String(closedPort)));
        const [download] = await Promise.all([page.waitForEvent('download'), action('export').click()]);
        const exported = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
        assert.deepEqual(exported, output);
        assert.equal(await page.locator('#custom_api_url_text').inputValue(), `http://127.0.0.1:${closedPort}/v1`);
        results.push({ case: '真实宿主向未监听端口发请求、如实报告、导出及检查后配置未变', passed: true });
        await page.screenshot({ path: `${lab}integration.png` });
    } finally {
        if (await page.locator('#ai-helper-panel').isVisible()) await action('close').click();
        await openConnections();
        await page.locator('#custom_api_url_text').fill('');
        await page.locator('#custom_api_url_text').dispatchEvent('input');
        await page.locator('#chat_completion_source').selectOption(original.source);
        await openConnections();
        await page.locator('#main_api').selectOption(original.mainApi);
        await page.waitForTimeout(1000); // Let ST persist restored experiment settings.
    }
    await fs.writeFile(`${lab}integration-results.json`, JSON.stringify({ date: new Date().toISOString(), version: state.version, commit: state.commit, results }, null, 2));
    console.log(JSON.stringify(results));
} catch (error) {
    await page.screenshot({ path: `${lab}integration-failure.png` });
    console.error('已完成步骤：', JSON.stringify(results));
    throw error;
} finally {
    await browser.close();
}
