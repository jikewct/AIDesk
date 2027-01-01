# 合并并推送 AIDesk

在仓库根目录运行。发布范围包含 Desktop、Runtime 和 `remote-control/` 等全部受 Git 管理的源码。只需配置 AIDesk 的远端。

使用 Python 3.9+ 和 Git。脚本默认预览，不访问远端或修改工作区：

```bash
python3 scripts/publish.py -m "feat: separate device registration from account login"
```

检查预览中的文件后，实际提交、合并和推送：

```bash
python3 scripts/publish.py -m "feat: separate device registration from account login" --execute
```

脚本提交所有未被忽略的改动，包括已暂存、未暂存、新增和删除的文件。没有文件改动时也会处理已有的本地提交。

默认目标为 `origin/main`。脚本先 fetch，提交当前工作，切换至本地 `main`，合并远端 `main` 及原分支的提交，然后正常 push。原功能分支会保留。脚本不推送标签，也不强制推送。

指定其他目标分支或远端时使用以下形式。

```bash
python3 scripts/publish.py -m "发布说明" --branch develop --remote origin --execute
```

目标分支必须已存在于指定远端。脚本只合并当前检出的分支及目标分支，不会搜索或批量合并其他功能分支。

存在未完成的 merge/rebase、冲突、目标分支被其他 worktree 占用时，预检查会拒绝执行。
Git hook、认证、合并或推送失败时立即停止，不会跳过检查，也不会自动撤销已完成的操作。
脚本会输出切换分支前的“源提交”SHA。若原来是 detached HEAD，且合并远端分支时中断，
解决并提交冲突后还需执行 `git merge <源提交SHA>`，再重新运行脚本，确保包含原来的修改。

该脚本负责 Git 发布，不执行测试、部署或重启服务；应在验证通过后使用。

本地集成测试使用临时普通仓库和 bare 远端，不连接 GitHub：

```bash
python3 -m unittest discover -s tests/publishing -v
```
