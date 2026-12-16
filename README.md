# omp-unlimited-pvp

为 **oh-my-pi（OMP）** 提高原生重试预算，不替换 OMP 的重试流程。

## 行为

`/pvp` 只把当前会话的 `retry.maxRetries` 提高到 `999999`。如果原上限更高，保留原值。关闭 PVP、计数达标或退出会话时恢复原上限，不写入配置文件。

重试开关、错误判定、等待时间、供应商内部重试、模型回退和取消都由 OMP 决定。`retry.enabled` 为 `false` 时，PVP 会提示，但不会替你打开重试。上限不是保证次数：OMP 判定不再重试时，插件也会停止，不会补发消息。以前用于拦截回退或改变退避的开关已移除，避免覆盖 OMP 的原生策略。

## 安装

从仓库安装：`omp install https://github.com/Xeltra233/omp-unlimited-pvp`。在本地项目目录中可用 `omp -e ./src/index.ts` 试用，或用 `omp install .` 安装。

## 命令

| 命令 | 行为 |
|---|---|
| `/pvp` 或 `/pvp on` | 提高原生重试预算并持续启用 |
| `/pvp <n>` | 提高预算；累计成功 `n` 次后关闭 |
| `/pvp off` | 关闭并还原会话设置 |

状态标记显示当前模式和 OMP 报告的重试次数。`/pvp <n>` 的 `n` 是成功回合数，不是重试次数。要中断当前请求，请使用 OMP 的取消操作。

## 开发与验证

开发依赖固定为 OMP 19.3.0、Bun 1.4.5。

```bash
bun run test
bun run test:native-retry
bun run test:native-cancel
bun run typecheck
bun run build
```

`test:native-retry` 用 OMP SDK 和模拟响应验证原生重试、计数、取消、禁用重试及模型回退。`test:native-cancel` 使用 OMP CLI 和本地 HTTP 服务验证取消与后续请求。两者均不请求真实供应商。

## 兼容性

声明的 peer 版本：OMP `>=18.1.14 <19.0.0` 或 `19.3.0`。实际本地运行验收以当前 smoke 脚本和固定开发依赖为准。

## 许可

[MIT License](LICENSE)
