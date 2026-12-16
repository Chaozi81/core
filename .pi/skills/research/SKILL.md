---
name: research
description: 对高可信的 primary sources 调查一个问题，并把发现保存为 repo 里的 Markdown 文件。适用于用户想研究某个主题、收集 docs 或 API 事实，或把阅读工作委派给 background agent 时。
---

启动一个 **background agent** 来做研究，这样它阅读时你可以继续工作。用全新 context window 启动它。

它的任务：

1. 对 **primary sources**（官方 docs、source code、specs、第一方 API）调查问题，而不是对它们的二手转述。把每个 claim 追溯回拥有它的那个来源。
2. 把发现写进单个 Markdown 文件，每个 claim 都引用来源。
3. 保存到 repo 已经存放此类笔记的地方；匹配已有惯例，如果没有惯例，就放到合理位置并说明在哪。
