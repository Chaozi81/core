# 工作区约定

## 代码修改：先建 worktree

任何会改动仓库文件的任务（改代码、配置、文档），先建一个独立 git worktree，改动只在 worktree 里做，`main/` 保持干净。只读任务（定位问题、调研、只看不改）不需要 worktree。

### 目录约定

项目根下 `main/` 是主仓库（git 仓库），同级 `wt-<name>/` 是 worktree。`<name>` 用任务 id 或短描述，避免与已有目录重名。

### 新建

在项目根（含 `main/` 的那一层）执行；不在那一层就先 `cd` 过去（`--cwd` / `--path` 的相对路径按当前命令目录解析）：

```bash
herdr worktree create --cwd main --path wt-<name> --branch wt/<name> --label wt-<name> --no-focus
```

- 返回 JSON 里的 `result.worktree.path` 是 worktree 实际路径，`result.worktree.branch` 是分支名，`result.workspace.workspace_id` 是 herdr workspace
- 直接用 `result.worktree.path` 作为本次任务的工作目录；建完 `git -C <wt> status` 确认可用
- 已有同名 worktree（`herdr worktree list --cwd main` 能看到）：先 `herdr worktree open --cwd main --path wt-<name>` 打开，用返回的 workspace 信息
- 不在 herdr 里（`HERDR_ENV=1` 不成立）或 herdr 不可用时，回退：

```bash
git -C main worktree add ../wt-<name> -b wt/<name>
```

**完成标准**：worktree 目录存在，且你知道它的绝对路径。

### 在 worktree 里修改

- 所有编辑、写入、命令都用 worktree 的绝对路径（`<项目根>/wt-<name>/...`），或先在命令里 `cd` 进 worktree 再执行
- 不修改 `main/` 下的任何文件
- 构建、测试都在 worktree 里跑
- 不切分支、不 merge、不删 worktree、不删分支——收尾留给人工

### 收尾

报告里写明：worktree 路径、分支名、改动摘要、验证证据。

### 前提

`main/` 必须是 git 仓库（`main/.git` 存在）。不是 git 仓库时，不建 worktree，按普通目录原地改，并在报告里说明。
