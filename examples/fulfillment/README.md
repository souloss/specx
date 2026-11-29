# 全渠道履约演示

在本地 Web 实例中，加载器通过已登录会话创建演示分组、服务、规范、修订、Mock 环境和两个可公开访问的 API 阅读页。已有服务和规范按固定 ID 复用。订单约定与数据模型各有两次修订，可在详情页比较。

```sh
SPECX_PASSWORD_FILE=/path/to/local-password node examples/fulfillment/load.mjs
```

默认连接 `http://127.0.0.1:5173` 和 `default` 工作区。可用 `SPECX_DEMO_ORIGIN`、`SPECX_DEMO_WORKSPACE` 指定实例。要为仓配台加载 Git 托管的《承运商回执契约》，设置 `SPECX_DEMO_GIT_BRANCH` 为 souloss/specx 中包含该文件的分支。加载器打印本机阅读页地址。

1. 在「全渠道履约 → 交易域 → 订单中心」打开《订单履约约定》，通过大纲跳到「异常与补偿」，再打开修订历史。
2. 在《交易与仓配数据模型》选择 `sales.orders`，启用「仅显示所选表及直接关联表」。点击 `sales.order_lines` 可沿订单行追到预留和商品。
3. 打开订单 API 阅读页，按 GET 和「拆单」筛选，进入「查看拆单包裹 → 调试」并发送。沙箱返回已揽收的 SHP-621 和待补货的 SHP-622。Mock 按契约返回固定示例。
4. 在「履约域」从库存服务的分仓余额、预留规则切换到仓配台的交接清单。Git 托管的回执契约可在详情里查看来源和检查更新。
