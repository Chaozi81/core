---
name: codebase-design
description: 设计 deep modules 的共享词汇。适用于用户想设计或改进 module 的 interface、寻找 deepening 机会、决定 seam 放在哪里、让代码更可测试或更利于 AI 导航，或其他 skill 需要 deep-module 词汇时。
---

# Codebase Design

设计 **deep modules**：大量 behavior 藏在很小的 interface 后面，放在干净的 seam 上，通过该 interface 可测试。凡是在设计或重构代码的地方，都使用这套语言和这些原则。目标是给 caller 的 leverage、给 maintainer 的 locality，以及给所有人的 testability。

## Glossary

严格使用这些术语：不要用 "component"、"service"、"API"、"boundary" 替换。一致的语言就是全部意义。

**Module**：任何有 interface 和 implementation 的东西。刻意 scale-agnostic：可以是 function、class、package，或横跨多个 tier 的 slice。_避免_：unit、component、service。

**Interface**：caller 正确使用该 module 必须知道的全部内容：type signature，也包括 invariants、ordering constraints、error modes、required configuration 和 performance characteristics。_避免_：API、signature（太窄，它们只指 type 层面的表面）。

**Implementation**：module 内部的东西，它的代码主体。与 **Adapter** 区分：一个东西可以是小 adapter + 大 implementation（Postgres repo），也可以是大 adapter + 小 implementation（in-memory fake）。当话题是 seam 时说 "adapter"；否则说 "implementation"。

**Depth**：interface 处的 leverage。caller（或 test）每学习一单位 interface 能驱动的 behavior 量。module 的 **deep** 指大量 behavior 坐在小 interface 后面；**shallow** 指 interface 几乎和 implementation 一样复杂。

**Seam** _（Michael Feathers）_：可以在不编辑该处的情况下改变 behavior 的地方；也就是 module 的 interface 所在的 _位置_。seam 放在哪里本身就是设计决策，与 seam 后面放什么无关。_避免_：boundary（与 DDD 的 bounded context 重载）。

**Adapter**：在 seam 处满足某个 interface 的具体东西。描述 _角色_（填哪个槽），不描述实质（里面是什么）。

**Leverage**：caller 从 depth 得到的东西。学一单位 interface 得到更多能力。一份 implementation 在 N 个 call site 和 M 个 test 上回本。

**Locality**：maintainer 从 depth 得到的东西。变更、bug、知识、验证集中在一处，而不是分散到各个 caller。修一次，处处修好。

## Deep vs shallow

**Deep module** = 小 interface + 大量 implementation：

```
┌─────────────────────┐
│   Small Interface   │  ← Few methods, simple params
├─────────────────────┤
│                     │
│  Deep Implementation│  ← Complex logic hidden
│                     │
└─────────────────────┘
```

**Shallow module** = 大 interface + 少量 implementation（避免）：

```
┌─────────────────────────────────┐
│       Large Interface           │  ← Many methods, complex params
├─────────────────────────────────┤
│  Thin Implementation            │  ← Just passes through
└─────────────────────────────────┘
```

设计 interface 时问：

- 能减少 method 数量吗？
- 能简化参数吗？
- 能把更多复杂度藏进去吗？

## Principles

- **Depth 是 interface 的属性，不是 implementation 的属性。** Deep module 内部可以由小而可 mock、可替换的部件组成；它们只是不属于 interface。module 可以有 **internal seams**（对其 implementation 私有，供自身测试使用）以及 interface 处的 **external seam**。
- **The deletion test。** 想象删掉这个 module。如果复杂度消失，它只是 pass-through。如果复杂度在 N 个 caller 中重新出现，它是在赚自己的饭钱。
- **The interface is the test surface。** Caller 和 test 穿过同一个 seam。如果你想测试 _越过_ interface，module 的形状很可能错了。
- **One adapter means a hypothetical seam. Two adapters means a real one.** 除非真的有什么东西跨 seam 变化，否则不要引入 seam。

## Designing for testability

好 interface 让测试变自然：

1. **接受依赖，不要创建依赖。**

   ```typescript
   // Testable
   function processOrder(order, paymentGateway) {}

   // Hard to test
   function processOrder(order) {
     const gateway = new StripeGateway();
   }
   ```

2. **返回结果，不要制造 side effect。**

   ```typescript
   // Testable
   function calculateDiscount(cart): Discount {}

   // Hard to test
   function applyDiscount(cart): void {
     cart.total -= discount;
   }
   ```

3. **Small surface area。** Method 越少 = 需要的测试越少。参数越少 = test setup 越简单。

## Relationships

- 一个 **Module** 恰好有一个 **Interface**（它对 caller 和 test 呈现的表面）。
- **Depth** 是 **Module** 的属性，相对其 **Interface** 度量。
- **Seam** 是 **Module** 的 **Interface** 所在之处。
- **Adapter** 位于 **Seam** 上并满足 **Interface**。
- **Depth** 为 caller 产生 **Leverage**，为 maintainer 产生 **Locality**。

## Rejected framings

- **Depth 作为 implementation 行数与 interface 行数之比**（Ousterhout）：会奖励往 implementation 里灌水。我们改用 depth-as-leverage。
- **"Interface" 当作 TypeScript `interface` 关键字或 class 的 public methods**：太窄——这里 interface 包含 caller 必须知道的每一个事实。
- **"Boundary"**：与 DDD 的 bounded context 重载。说 **seam** 或 **interface**。

## Going deeper

- **给定依赖，deepening 一个 cluster**，见 [DEEPENING.md](DEEPENING.md)：依赖类别、seam 纪律、replace-don't-layer 测试。
- **探索备选 interface**，见 [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md)：并行 sub-agent 用几种截然不同的方式设计 interface，再比较 depth、locality 和 seam placement。
