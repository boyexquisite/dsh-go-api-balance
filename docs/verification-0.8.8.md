# 0.8.8 自动余额与用量验收

2026-12-27，在 0.8.7 本地版 `e904e0f` 上迭代。验收使用脱敏样例和合成数据，第三方服务没有逐家使用真实账户登录。新协议需要确认字段含义、计量单位和鉴权方式，未知单位不自动折算。

## 检查记录

| 轮次 | 核对内容 | 实测结果 |
|---|---|---|
| 01 | 旧版基线 | 625 项测试通过 |
| 02 | 自动与手工取值 | 自动入口无需平台名，手动字段不重复换算 |
| 03 | 中转站 | 新旧站点、前缀、无权限、换算信息缺失或冲突均有回归。公开单位请求不附带凭据或原查询串 |
| 04 | 账户和密钥 | 无限制占位、零余额、负余额、密钥限额、账户配额分列 |
| 05 | 多钱包 | 充值、赠送、现金、授信、代金券按账户和币种各自核对 |
| 06 | 用量看板 | 大驼峰和下划线字段兼容，不完整列跳过。缓存读写不重复计入总量 |
| 07 | 订阅 | 有效期、主次窗口、实际时长、滚动 7 天、无周期限额与多套餐同存均有覆盖 |
| 08 | 组织月报 | 多币种、冲正、小数美分、空记录、分页、重叠时间桶、UTC 日界和跨月缓存通过 |
| 09 | 计量单位 | 本机 ICU 支持 162 个货币代码，另有 USDT 和 USDC。每种单位交叉验证 6 组直接金额、数值盒和缩放响应 |
| 10 | 换算矩阵 | 6 个除数、5 种汇率、4 类显示方式共 120 组。相同输入的请求次数和 Token 不变 |
| 11 | 异常响应 | 新增固定种子的 2,048 组混合输入。数值、窗口、缓存重读、隐私和行数限制通过 |
| 12 | 速率限制 | 只取本次成功请求的指定头。相对时长、绝对重置时间、重复冲突和近似值分别处理 |
| 13 | 云账单 | 阿里云、腾讯云、火山引擎和华为云的代表性返回结构通过。不生成云 API 签名 |
| 14 | 协议混合 | 钱包、Token、缓存、限流及订阅同时出现时保留独立数据，禁用积分和无限额度占位不回流 |
| 15 | 官方套件 | 中英文、v1/v2、24 家 3 页、24 窗口、隐私与菜单共 928 种状态、32 次交互，无截断和占位。最大视图 11,499 字节、数据 21,717 字节、89 节点、补丁 768 字节 |
| 16 | 跨时区回归 | 6 个固定时区假设已改为独立日历核对。Node 22.22.1 洛杉矶和 Node 26.15.0 UTC 各 732 项通过，跳过 0。中途另在加德满都通过 727 项 |
| 17 | 包与源码 | 本地包 29 个文件，清单和内容逐一一致。源码与解包目录在 3 个入口各 2 种语言均可加载，仅有暗色主题对比度自动校正提示 |
| 18 | 引用与文件 | `npm run check`、`npm test` 的 pretest 与 inode 体检通过，引用基线和本次均为 0，扫描 21 个模块 |

## 复查依据

- 中转站采用 [New API 令牌额度](https://github.com/QuantumNous/new-api/blob/main/controller/channel-billing.go)、[用量表](https://github.com/QuantumNous/new-api/blob/main/model/usedata.go)、[站点计价](https://github.com/QuantumNous/new-api/blob/main/setting/operation_setting/general_setting.go)、[兼容账单](https://github.com/QuantumNous/new-api/blob/main/controller/billing.go)、[订阅](https://github.com/QuantumNous/new-api/blob/main/model/subscription.go)、[One API 日志统计](https://github.com/songquanpeng/one-api/blob/main/model/log.go)和 [Sub2API 用量](https://github.com/Wei-Shaw/sub2api/blob/main/backend/internal/handler/gateway_handler.go)的计量规则。
- 钱包和密钥对照 [MiMo](https://mimo.mi.com/docs/zh-CN/api/asset/balance-get)、[Kimi](https://platform.kimi.com/docs/api/balance)、[SiliconFlow](https://github.com/siliconflow-inc/siliconflow-api/blob/main/openapi.yaml)、[OpenRouter](https://openrouter.ai/docs/api/reference/limits) 和 [Tavily](https://docs.tavily.com/documentation/api-reference/endpoint/usage)。镜像地址不继承官方域名的默认币种。
- 订阅窗口参考 [Codex](https://github.com/openai/codex/blob/main/codex-rs/tui/src/status/rate_limits.rs)、[OpenCode Go](https://opencode.ai/docs/console/go/#usage-endpoint)、[GLM](https://github.com/zai-org/ZCode/blob/main/docs/coding-plan-quota-remaining-api.md) 和 [MiniMax](https://platform.minimax.io/docs/m-plan/usage-rules)。[Command Code](https://commandcode.ai/docs/resources/usage-limits) 的窗口语义结合仓库已有响应样例验证，未发现完整的公开响应规范。
- 组织报表和用量对照 [OpenAI Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)、[Claude Usage and Cost](https://platform.claude.com/docs/en/manage-claude/usage-cost-api)、[Gemini](https://aistudio.google.com/api-reference/generate-content)、[OpenAI 限流](https://developers.openai.com/api/docs/guides/rate-limits) 和 [Claude 限流](https://platform.claude.com/docs/en/api/rate-limits)。
- 云账单参考 [阿里云](https://help.aliyun.com/zh/user-center/developer-reference/api-bssopenapi-2017-12-14-queryaccountbalance)、[腾讯云](https://cloud.tencent.com.cn/document/product/555/20253)、[火山引擎](https://docs.volcengine.com/docs/billing-center/query-balance-acct-query-user-account-balance-information?lang=zh) 和 [华为云](https://support.huaweicloud.com/api-bpconsole/mt_060003.html) 的接口说明。

## 可复跑检查

```sh
npm run check
npm test
TZ=UTC npm test
TZ=America/Los_Angeles npm test
npm run check:panels
```

`check:panels` 依赖本机 DSH Go 官方 kit。上述测试使用模拟请求与临时目录。不会为测试余额发真实的模型 POST。官方套件验证原生视图和交互，实机的字号、系统主题和网络条件仍有差异。
