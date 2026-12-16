---
name: domain-modeling
description: 构建并打磨项目的 domain model。适用于讨论代码库术语、编写或编辑 GLOSSARY.md，或记录、编辑 ADR 时。
---

# Domain Modeling

设计时主动构建并打磨项目的 domain model。这是一种 *主动* 的纪律：挑战术语、发明 edge-case 场景，并在它们一成型就写下 glossary 和 decision。（仅仅为了取词而 *读* `GLOSSARY.md` 不算这个 skill：那是任何 skill 都能做的一行习惯。这个 skill 用于你在改变模型，而不是只消费它。）

## File structure

多数 repo 只有一个 [bounded context](https://martinfowler.com/bliki/BoundedContext.html)（DDD 意义下）：

```
/
├── GLOSSARY.md
├── docs/
│   └── adr/
│       ├── 0001-event-sourced-orders.md
│       └── 0002-postgres-for-write-model.md
└── src/
```

如果根目录存在 `GLOSSARY-MAP.md`，repo 有多个 contexts。这个 map 指向每一个所在的位置：

```
/
├── GLOSSARY-MAP.md
├── docs/
│   └── adr/                          ← system-wide decisions
├── src/
│   ├── ordering/
│   │   ├── GLOSSARY.md
│   │   └── docs/adr/                 ← context-specific decisions
│   └── billing/
│       ├── GLOSSARY.md
│       └── docs/adr/
```

懒创建文件：只在有东西要写时才建。如果没有 `GLOSSARY.md`，在第一个术语敲定时创建一个。如果没有 `docs/adr/`，在第一个 ADR 需要时创建。

## During the session

### Challenge against the glossary

当用户使用的术语与 `GLOSSARY.md` 中的既有语言冲突时，立即指出。"你的 glossary 把 'cancellation' 定义为 X，但你似乎想表达 Y。到底是哪个？"

### Sharpen fuzzy language

当用户使用含糊或 overloaded 的术语时，提出精确的 canonical term。"你说的 'account'：是指 Customer 还是 User？这是两回事。"

### Discuss concrete scenarios

当讨论 domain relationships 时，用具体场景做压力测试。发明探测 edge case 的场景，迫使用户把概念之间的边界讲精确。

### Cross-reference with code

当用户陈述某件事如何运作时，检查代码是否同意。如果发现矛盾，摊出来："你的代码 cancel 整个 Orders，但你刚说 partial cancellation 是可能的。哪个对？"

### Update GLOSSARY.md inline

当一个术语敲定时，当场更新 `GLOSSARY.md`。不要攒着：发生时就捕获。使用 [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md) 中的格式。

`GLOSSARY.md` 应完全不含 implementation details。不要把 `GLOSSARY.md` 当作 spec、scratch pad 或 implementation decisions 的仓库。它只是 glossary，仅此而已。

### Offer ADRs sparingly

只有以下三条同时成立时才提议创建 ADR：

1. **Hard to reverse**：以后改变主意的代价很大
2. **Surprising without context**：未来的读者会想"他们当初为什么要这样做？"
3. **The result of a real trade-off**：确实存在真实的备选方案，而你出于具体原因选了一个

如果缺任何一条，跳过 ADR。使用 [ADR-FORMAT.md](./ADR-FORMAT.md) 中的格式。
