# Design It Twice

当用户想为某个 deepening 候选者探索备选 interface 时，使用这个并行 sub-agent pattern。源自 "Design It Twice"（Ousterhout）：你的第一个想法不太可能是最好的。

使用 [SKILL.md](SKILL.md) 中的词汇：**module**、**interface**、**seam**、**adapter**、**leverage**。

## Process

### 1. Frame the problem space

在 spawn sub-agent 之前，先写一段面向用户的 problem space 说明：

- 任何新 interface 都需要满足的 constraints
- 它会依赖的 dependencies，以及各属于哪个 category（见 [DEEPENING.md](DEEPENING.md)）
- 一段粗略的示意性代码 sketch 来落地这些 constraints——不是提案，只是让 constraints 具体化

展示给用户，然后立即进入 Step 2。用户阅读思考的同时 sub-agent 在并行工作。

### 2. Spawn sub-agents

并行 spawn 3+ sub-agents，每个都用全新 context window。每个必须产出该 deepened module 的 **radically different** interface。

给每个 sub-agent 独立的技术 brief（file paths、coupling details、[DEEPENING.md](DEEPENING.md) 中的 dependency category、seam 后面坐什么）。Brief 与 Step 1 的用户导向 problem space 说明相互独立。给每个 agent 不同的设计约束：

- Agent 1: "Minimize the interface: aim for 1–3 entry points max. Maximise leverage per entry point."
- Agent 2: "Maximise flexibility: support many use cases and extension."
- Agent 3: "Optimise for the most common caller: make the default case trivial."
- Agent 4（如适用）: "Design around ports & adapters for cross-seam dependencies."

Brief 中同时带上 [SKILL.md](SKILL.md) 词汇和 GLOSSARY.md 词汇，让每个 sub-agent 的命名与架构语言、项目领域语言保持一致。

每个 sub-agent 输出：

1. Interface（types、methods、params，以及 invariants、ordering、error modes）
2. Usage example，展示 caller 如何使用
3. Implementation 在 seam 后面藏了什么
4. Dependency strategy 和 adapters（见 [DEEPENING.md](DEEPENING.md)）
5. Trade-offs：leverage 高的地方、薄的地方

### 3. Present and compare

按顺序展示 designs，让用户逐个吸收，然后用 prose 比较。从 **depth**（interface 处的 leverage）、**locality**（变更集中在哪里）、**seam placement** 三方面对比。

比较后给出你自己的 recommendation：你认为哪个 design 最强、为什么。如果不同 design 的元素能组合，提出 hybrid。要有观点：用户想要强判断，不是菜单。
