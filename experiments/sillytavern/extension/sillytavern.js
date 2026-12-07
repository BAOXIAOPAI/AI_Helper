const supportedSources = new Set(['openai', 'custom']);

function context() {
    return SillyTavern.getContext();
}

export async function snapshot() {
    const ctx = context();
    const settings = ctx.chatCompletionSettings;
    const versionResponse = await fetch('/version', { signal: AbortSignal.timeout(5000) });
    if (!versionResponse.ok) throw new Error('无法读取酒馆版本。');
    const version = await versionResponse.json();
    return {
        software: 'SillyTavern',
        version: version.pkgVersion,
        mainApi: ctx.mainApi,
        source: settings.chat_completion_source,
        endpointConfigured: Boolean(settings.custom_url),
        modelSelected: Boolean(ctx.getChatCompletionModel()),
        reverseProxyConfigured: Boolean(settings.reverse_proxy),
        customHeadersConfigured: Boolean(settings.custom_include_headers),
        observedAt: new Date().toISOString(),
    };
}

// Status requests go through ST's server, which reads its own credential store.
// The extension never reads credential values or exports raw settings/errors.
export async function checkConnection(signal) {
    const summary = await snapshot();
    if (signal.aborted) throw new Error('检查已取消。');
    if (summary.version !== '1.19.0') throw new Error('此接入试验仅支持酒馆 1.19.0。');
    if (summary.mainApi !== 'openai' || !supportedSources.has(summary.source)) {
        throw new Error('当前仅试验聊天补全中的 OpenAI 和自定义兼容来源。请在酒馆连接设置中选择相应来源。');
    }
    if (summary.reverseProxyConfigured || summary.customHeadersConfigured) {
        throw new Error('本轮尚未适配反向代理或自定义请求头，已跳过请求，避免检查与实际配置不一致。');
    }
    const ctx = context();
    const settings = ctx.chatCompletionSettings;
    const request = { chat_completion_source: summary.source };
    if (summary.source === 'custom') {
        let url;
        try { url = new URL(settings.custom_url); } catch { throw new Error('自定义 API 地址为空或格式不正确。'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new Error('本轮仅支持不含用户信息、查询参数和片段的 HTTP(S) 地址。密钥请配置在酒馆的 API 密钥字段中。');
        }
        request.custom_url = url.href;
    }
    const selectedModel = ctx.getChatCompletionModel();
    const started = performance.now();
    const timeout = AbortSignal.timeout(15000);
    const common = { source: 'SillyTavern /api/backends/chat-completions/status', observedAt: summary.observedAt };
    let result;
    try {
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(request),
            signal: AbortSignal.any([signal, timeout]),
        });
        if (!response.ok) {
            result = { kind: 'http-error', httpStatus: response.status };
        } else {
            let data;
            try { data = await response.json(); } catch (error) {
                if (signal.aborted || timeout.aborted) throw error;
                data = null;
            }
            if (data?.error) result = { kind: 'upstream-error' };
            else if (Array.isArray(data?.data)) {
                result = {
                    kind: 'models', modelCount: data.data.length,
                    selectedModelListed: data.data.some(item => typeof item?.id === 'string' && item.id === selectedModel),
                };
            } else result = { kind: 'unexpected-response' };
        }
    } catch {
        result = { kind: signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'network-error' };
    }
    return { summary, observation: { ...common, ...result, elapsedMs: Math.round(performance.now() - started) } };
}
