# 部署入口

[aidesk-server](aidesk-server/) 包含 Server 和 MySQL 的 Compose 配置、Dockerfile、镜像源覆盖和启动脚本。

从仓库根目录执行 `./deploy/aidesk-server/up.sh`。升级已有部署前，请先核对原有密钥与数据库卷。详见[部署与验收指南](../docs/aidesk-server/deployment.md)。

[aidesk-desktop](aidesk-desktop/) 包含 macOS 和 Windows 双击启动脚本。详见[免安装部署](../docs/aidesk-desktop/deployment.md)。
