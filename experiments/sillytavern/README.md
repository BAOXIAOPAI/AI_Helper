# SillyTavern 只读接入实验

这是 2026 年 10–11 月在 macOS 上进行的酒馆插件实验。M0 完成了真实 UI 接入检查点后暂停。此目录保留当时的代码、计划和证据，供复现以及区分「源码可知」与「必须实测」时参考。当前产品范围见[项目首页](../../README.md)。

| 入口 | 用途 |
| --- | --- |
| [插件](extension/README.md) · [实验脚本](scripts/) | 插件读取配置摘要、检查模型列表并导出报告 |
| [实测记录](docs/m0-experiment.md) | 固定版本和提交、已运行的检查、未验证项 |
| [环境使用](docs/lab-usage.md) · [日常环境保护约束](docs/sillytavern-plan.md#2-日常环境保护约束) | 从项目根目录运行原有 npm 命令，仅操作项目专用实例 |
| [原产品范围](docs/product.md) · [原路线图](docs/roadmap.md) · [原决策 D001～D009](docs/decisions.md) | 了解当时为什么选择应用内插件及其未完成事项 |
| [架构草案](docs/architecture.md) · [评估草案](docs/evaluation.md) · [早期调研](docs/research.md) | 当时的设计、案例与参考资料 |

原记录中的 `.local/lab/` 始终相对于 AI Helper 项目根目录。2026-11-02 的受控案例验证了摘要、无效地址、未监听端口和报告导出；真实远程生成与用户试用仍无验证记录。
