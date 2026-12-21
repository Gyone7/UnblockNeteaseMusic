#!/usr/bin/env python3
"""一键部署到 Docker 宿主机。

流程：备份源码与证书 -> 上传运行文件 -> 构建镜像 -> 切换容器 -> 健康检查 -> 清理旧镜像。

用法：
    # 通过环境变量提供连接信息（推荐，避免密码进入命令历史）
    UNM_HOST=127.0.0.1 UNM_USER=root UNM_PASSWORD=<密码> py scripts/deploy-vm.py
    # 或者使用 SSH 密钥 / ssh-agent（不传 --password 且未设置 UNM_PASSWORD 时自动尝试）
    py scripts/deploy-vm.py --no-prune --skip-build

依赖：paramiko（py -m pip install paramiko）。
说明：
- 证书备份写到仓库外的 <remote>/.cert-backups/，权限 600，只保留最近 5 份；
  certs/ 永远不会进入 Git。
- 先 build 再 up，避免“旧容器已停、新镜像还没构建”的空窗。
- 部署完成后自动清理 24 小时前的悬空镜像和 7 天前的构建缓存。
"""

import argparse
import io
import os
import posixpath
import sys
import tarfile
import time

try:
    import paramiko
except ImportError:
    sys.exit('缺少 paramiko，请先执行：py -m pip install paramiko')

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEEP_CERT_BACKUPS = 5

UPLOAD_FILES = [
    'app.js',
    'bridge.js',
    'package.json',
    'docker-compose.yml',
    'docker-entrypoint.sh',
]
UPLOAD_DIRS = ['src', 'scripts', 'certs']
SKIP_SUFFIX = ('.pyc', '.pyo', '.log', '.tar.gz')
SKIP_DIRS = {'node_modules', '.git', 'docs', 'test', 'sources', 'browser'}


def collect_files():
    files = []
    for name in UPLOAD_FILES:
        local = os.path.join(ROOT, name)
        if os.path.isfile(local):
            files.append((local, name))
    for directory in UPLOAD_DIRS:
        base = os.path.join(ROOT, directory)
        if not os.path.isdir(base):
            continue
        for current, dirs, names in os.walk(base):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for name in names:
                if name.endswith(SKIP_SUFFIX):
                    continue
                local = os.path.join(current, name)
                rel = os.path.relpath(local, ROOT).replace('\\', '/')
                # 只上传证书模板，私钥永远不出本机。
                if rel.startswith('certs/') and not rel.endswith('.cnf'):
                    continue
                files.append((local, rel))
    return files


def build_tar(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
        for local, rel in files:
            tar.add(local, arcname=rel)
    buffer.seek(0)
    return buffer


class Remote:
    def __init__(self, host, port, user, password):
        self.client = paramiko.SSHClient()
        self.client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        try:
            self.client.connect(host, port=port, username=user, password=password, timeout=20)
        except paramiko.AuthenticationException as exc:
            raise SystemExit(
                'SSH 认证失败：请设置环境变量 UNM_PASSWORD、传入 --password，或配置可用的 SSH 密钥。'
            ) from exc
        self.sftp = self.client.open_sftp()

    def run(self, command, timeout=600, check=True):
        stdin, stdout, stderr = self.client.exec_command(command, timeout=timeout)
        out = stdout.read().decode('utf-8', 'replace')
        err = stderr.read().decode('utf-8', 'replace')
        code = stdout.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip())
        if code != 0 and err.strip():
            print(err.rstrip(), file=sys.stderr)
        if check and code != 0:
            raise RuntimeError(f'远程命令失败（exit {code}）：{command}')
        return code, out, err

    def close(self):
        try:
            self.sftp.close()
        finally:
            self.client.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default=os.environ.get('UNM_HOST', '127.0.0.1'))
    parser.add_argument('--port', type=int, default=int(os.environ.get('UNM_PORT', '22')))
    parser.add_argument('--user', default=os.environ.get('UNM_USER', 'root'))
    parser.add_argument('--password', default=os.environ.get('UNM_PASSWORD') or None,
                        help='SSH 密码；不传则尝试本机 SSH 密钥 / ssh-agent')
    parser.add_argument('--path', default=os.environ.get('UNM_PATH', '/opt/unblockneteasemusic'))
    parser.add_argument('--skip-build', action='store_true')
    parser.add_argument('--pull', action='store_true', help='构建前拉取最新基础镜像（弱网时不要用）')
    parser.add_argument('--no-prune', action='store_true')
    args = parser.parse_args()

    files = collect_files()
    print(f'待上传文件：{len(files)} 个')
    stamp = time.strftime('%Y%m%d-%H%M%S')
    remote = Remote(args.host, args.port, args.user, args.password)
    try:
        # 1. 备份源码与 compose
        remote.run(
            f'mkdir -p {args.path}/.backup/{stamp} && '
            f'cp -a {args.path}/app.js {args.path}/bridge.js {args.path}/package.json '
            f'{args.path}/docker-compose.yml {args.path}/.backup/{stamp}/ 2>/dev/null || true; '
            f'cp -a {args.path}/src {args.path}/.backup/{stamp}/src 2>/dev/null || true'
        )

        # 2. 证书备份：写到仓库外、600 权限、只留最近 5 份
        remote.run(
            f'mkdir -p {args.path}/.cert-backups && '
            f'tar -czf {args.path}/.cert-backups/certs-{stamp}.tar.gz -C {args.path}/certs . && '
            f'chmod 600 {args.path}/.cert-backups/certs-{stamp}.tar.gz && '
            f'ls -1t {args.path}/.cert-backups/certs-*.tar.gz 2>/dev/null | tail -n +{KEEP_CERT_BACKUPS + 1} | xargs -r rm -f'
        )

        # 3. 上传
        archive = build_tar(files)
        remote_path = f'/tmp/unm-deploy-{stamp}.tar.gz'
        remote.sftp.putfo(archive, remote_path)
        remote.run(f'tar -xzf {remote_path} -C {args.path} && rm -f {remote_path}')
        print('上传完成')

        compose = 'docker compose'
        code, _, _ = remote.run('docker compose version >/dev/null 2>&1', check=False)
        if code != 0:
            compose = 'docker-compose'

        # 4. 先构建，再切换（避免旧容器已停、新镜像未就绪）
        if not args.skip_build:
            print('构建镜像…')
            # 默认不 --pull：镜像基础层通常已在本地，弱网/代理不可用时 --pull
            # 会让整个部署失败。需要更新基础镜像时显式加 --pull。
            pull = ' --pull' if args.pull else ''
            remote.run(f'cd {args.path} && {compose} build{pull}', timeout=1800)

        print('切换容器…')
        code, _, err = remote.run(
            f'cd {args.path} && {compose} up -d --wait --wait-timeout 90',
            timeout=300,
            check=False,
        )
        if code != 0:
            print('当前 compose 不支持 --wait，退回 up -d 后轮询健康检查')
            remote.run(f'cd {args.path} && {compose} up -d', timeout=300)

        # 5. 健康检查
        healthy = False
        for _ in range(40):
            code, out, _ = remote.run(
                "curl -fsS http://127.0.0.1:8088/health",
                timeout=10,
                check=False,
            )
            if code == 0 and '"ok":true' in out.replace(' ', ''):
                healthy = True
                print(out.strip())
                break
            time.sleep(2)
        if not healthy:
            raise RuntimeError('健康检查未通过，请查看 docker compose logs')

        # 6. 清理旧镜像与构建缓存
        if not args.no_prune:
            remote.run('docker image prune -f --filter "until=24h" || true', timeout=120, check=False)
            remote.run('docker builder prune -f --filter "until=168h" || true', timeout=300, check=False)

        remote.run(f'cd {args.path} && {compose} ps')
        print(f'\n部署完成：{stamp}')
        print(f'证书备份：{args.path}/.cert-backups/certs-{stamp}.tar.gz（仓库外，600，保留 {KEEP_CERT_BACKUPS} 份）')
    finally:
        remote.close()


if __name__ == '__main__':
    main()