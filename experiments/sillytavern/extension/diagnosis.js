// Only structured observations enter the explanation layer; no raw server errors.
export function explain(observation) {
    switch (observation.kind) {
        case 'models':
            return observation.selectedModelListed
                ? '模型列表请求成功，当前模型出现在列表中。尚未验证生成请求，不能据此认定对话可用。'
                : '模型列表请求成功，但没有确认当前模型在列表中。请核对模型名称；部分服务的列表可能不完整。';
        case 'upstream-error':
            return '酒馆返回连接检查失败，但没有提供可区分的上游错误码。可能涉及地址、认证或服务状态，当前证据不足以确定原因。';
        case 'unexpected-response':
            return '请求有返回，但没有可识别的模型列表。接口路径、协议或服务的模型列表支持情况需要进一步核对。';
        case 'http-error':
            return `酒馆检查接口返回 HTTP ${observation.httpStatus}。这是宿主接口的状态，不一定是模型服务的原始状态。`;
        case 'timeout':
            return '检查在 15 秒内未完成，已停止等待。无法据此判断是网络问题还是服务响应较慢。';
        case 'cancelled': return '已取消本次检查，未修改连接设置。';
        case 'network-error': return '浏览器未能完成到酒馆检查接口的请求，尚未确认模型服务状态。';
        default: return '当前没有足够证据作出诊断。';
    }
}
