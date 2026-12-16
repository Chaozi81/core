# Deepening

给定依赖，如何安全地 deepening 一个由 shallow modules 组成的 cluster。假设已掌握 [SKILL.md](SKILL.md) 中的词汇：**module**、**interface**、**seam**、**adapter**。

## Dependency categories

评估 deepening 候选者时，对其依赖分类。类别决定 deepened module 如何跨 seam 测试。

### 1. In-process

纯计算、in-memory state、无 I/O。永远可以 deepen：合并 module 并直接通过新 interface 测试。不需要 adapter。

### 2. Local-substitutable

有本地测试替身的依赖（Postgres 用 PGLite、in-memory filesystem）。存在替身时即可 deepen。deepened module 用跑在测试套件中的替身测试。Seam 是内部的；module 的 external interface 上不需要 port。

### 3. Remote but owned (Ports & Adapters)

跨网络边界的自有服务（microservices、内部 API）。在 seam 处定义一个 **port**（interface）。Deep module 拥有逻辑；transport 作为 **adapter** 注入。测试用 in-memory adapter，生产用 HTTP/gRPC/queue adapter。

推荐说辞：*"在 seam 处定义一个 port，production 实现 HTTP adapter，测试用 in-memory adapter，这样即使跨网络部署，逻辑仍坐在一个 deep module 里。"*

### 4. True external (Mock)

你不控制的第三方服务（Stripe、Twilio 等）。Deepened module 接收外部依赖作为注入的 port；测试提供 mock adapter。

## Seam discipline

- **One adapter means a hypothetical seam. Two adapters means a real one.** 除非至少两个 adapter 说得通（典型是 production + test），否则不要引入 port。单 adapter 的 seam 只是 indirection。
- **Internal seams vs external seams.** Deep module 可以有 internal seams（对其 implementation 私有，供自身测试使用）以及 interface 处的 external seam。不要因为测试用到就把 internal seam 暴露到 interface 上。

## Testing strategy: replace, don't layer

- 一旦 deepened module interface 处的测试存在，shallow module 上的旧 unit test 就是浪费；删掉它们。
- 在 deepened module 的 interface 处写新测试。**interface is the test surface**。
- 测试断言通过 interface 观察到的 outcome，而非内部状态。
- 测试应能承受内部重构，因为它们描述 behavior 而非 implementation。如果 implementation 变了测试就跟着改，那它测的是 interface 之外的东西。
