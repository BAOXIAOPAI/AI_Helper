# 调研依据与局限

资料核对日期：2026-10-27。整理日期：2026-10-28。这里保存项目前期调研结论，不代表所有来源在之后仍保持相同状态。

## 1. 需求证据

| 来源 | 观察 | 能支持的结论与限制 |
| --- | --- | --- |
| [SillyTavern 连接求助 #700](https://github.com/SillyTavern/SillyTavern/issues/700) | 用户无法根据连接提示确定原因 | 属于历史个案，证明问题类型存在，不能估算当前发生频率 |
| [ComfyUI 缺失节点问题 #9486](https://github.com/Comfy-Org/ComfyUI/issues/9486) | 用户难以从提示识别缺失项和下一步操作 | 说明错误解释和现场定位有价值，不能证明 AI 一定能解决 |
| [ComfyUI 官方排障指南](https://docs.comfy.org/troubleshooting/custom-node-issues) | 扩展、依赖和版本冲突需要分步排查 | 文档存在仍可能需要执行知识；适合研究引导式诊断 |
| [OBS 设置求助](https://obsproject.com/forum/threads/how-do-i-turn-on-indistinguishable-recording-quality.183516/) | 用户需要帮助寻找录制质量设置 | 功能发现也有需求；属于定性个案 |
| [Kapa 发布的 Mapbox 案例](https://www.kapa.ai/customer-stories/mapbox) | 厂商披露了应用内及其他渠道的技术问答使用情况和支持改善 | 属于供应商案例，未经本项目独立审计，不能外推小众开源软件的需求规模 |

本轮未进行代表性抽样、用户访谈或本项目效果实验。当前结论为“存在值得验证的痛点”，没有可靠依据声称市场规模或实际采用率。

## 2. 相近项目

| 项目 | 调研时观察到的方向 | 与本项目的关系 |
| --- | --- | --- |
| [智绘姬 st-chatu8](https://github.com/damoshen123/st-chatu8) | 源码中的助手指令涉及配置读写、日志、UI 操作和按需加载说明 | 直接灵感来源；检查过相关源码，未运行实测 |
| [ComfyUI-Copilot](https://github.com/ATH-MaaS/ComfyUI-Copilot) | 项目说明包含环境感知、工作流调试与修改 | 单软件深度助手；核对时公告说明部分托管服务调整，Agent 需自填连接信息 |
| [Comfy Agent](https://docs.comfy.org/agent-tools) | 官方说明包含内置工作流助手；当时 Cloud 可用、本地桌面支持待推出 | 官方产品也采用应用内助手；不能把路线图当作已交付功能 |
| [Tavern Agent](https://github.com/keepermttl/st-tavern-agent) | 酒馆内部的角色、世界书、预设、扩展和界面管理工具 | 接近目标生态，实际成熟度需单独测试 |
| [OBS-MCP](https://github.com/xDarkzx/OBS_MCP) | 通过 MCP 提供 OBS 控制和健康诊断工具 | 展示通用模型与软件适配器组合的路线 |
| [CopilotKit](https://docs.copilotkit.ai/) | Agent 与应用交互、共享状态和人工确认 | 可评估的基础能力，不自动提供目标软件诊断知识 |
| [Pillar](https://github.com/pillarhq/pillar) | 嵌入式助手、文档查询及开发者定义的应用操作 | 提供相近的接入方式，具体维护与部署成本需验证 |
| [Inkeep 应用内助手](https://docs.inkeep.com/guides/agents/in-product-copilot) | 获取实时状态并执行操作，教程要求已有产品操作 MCP 服务 | 证明接口准备仍是开发工作；框架采用 source-available 许可，见其[许可说明](https://docs.inkeep.com/community/license) |
| [Microsoft UFO²](https://github.com/microsoft/UFO/blob/main/ufo/README.md) | 结合系统控件、视觉、软件 API 与专属知识 | 泛化研究参考，工程范围明显大于本项目首版 |

除注明源码观察外，能力描述主要来自作者文档。未对这些项目做统一安装、性能评估或安全审计；不据此排名或保证效果。

## 3. 可复用的传统诊断与接入基础

- [OBS 日志分析器](https://obsproject.com/tools/analyzer) 已提供常见问题检查；[自动配置向导](https://obsproject.com/kb/quick-start-guide) 可帮助选择录制或直播设置。AI 助手可以组织和解释这类检查，无需让模型猜测所有判断。
- [Ollama API](https://docs.ollama.com/api/introduction) 与 [macOS 文档](https://docs.ollama.com/macos) 提供可检查的接口和日志位置，因此适合作为实验后端候选，实际选择仍需 M0 验证。
- [Open WebUI 连接排障](https://docs.openwebui.com/troubleshooting/connection-error/) 涉及连接地址、模型列表、配置持久化和部署网络，适合作为第二软件候选；不同部署方式不能直接套用同一修复。
- [MCP 工具结构定义](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-06-18/schema.mdx) 展示工具发现、描述及参数结构。统一协议不能自动消除软件适配工作。

## 4. 当前推断

以下是项目判断，不是来源直接证明的事实：

1. 获取配置、日志和运行状态，可能比单纯提供聊天入口更能降低排障负担。
2. 同领域的软件可能共享检查知识，但操作接口仍需适配。
3. 首版聚焦有限任务，可以更清楚地验证真实修复与错误处理。
4. 第二软件的人工接入成本和核心改动，是早期泛化评估的重要信号。

相应验证计划见 [评估与验收](evaluation.md)。未完成评估前，不把上述推断写成项目已经具备的优势。

## 5. 后续调查重点

- 目标用户最常见的问题及愿意使用助手的场景。
- 固定酒馆版本中的配置、日志和测试接口。
- 助手独立模型通道带来的配置负担。
- 现成框架相比最小自建实现的实际收益。
- 第二软件能否通过新增知识与适配完成接入，而无需大量改动核心。

选定第三方依赖或具体兼容版本前，重新核对当时的文档、代码与发布状态，并记录精确版本。
