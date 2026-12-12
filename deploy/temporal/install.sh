#!/usr/bin/env bash
# 军师 · 参谋运行时的 Temporal 服务端：首次安装 / 升级（在 A 机上以 root 跑；不跟着每次发布跑）。docs/ADVISOR_RUNTIME_DEPLOYMENT.md §3。
#
# 做的事（每一步失败即停，不回头改数据）：
#   1. 校验官方发布包的 sha256（版本和校验和写死在下面；包由操作人从官方 GitHub release 下载到 --tarball-dir，见 --print-urls）。
#   2. 解到不可变版本目录 /opt/junshi-temporal/releases/<版本>-<配置摘要>：temporal-server、temporal-sql-tool、temporal（CLI）+ 本仓库的 config.yaml。
#      目录已存在就核对内容一致，不覆盖。
#   3. 建表：--first-install 时对两个库 setup-schema -v 0.0；之后（含升级）一律 update-schema 到二进制内置的最新版本。
#      用库的属主 junshi_temporal 跑（不需要超级用户）；库和角色要事先由 RDS 管理账号建好（文档 §2）。
#   4. 升级只允许同版本或下一个小版本（Temporal 不支持跳小版本升级）；先更新表结构，再切 current、重启服务。
#   5. 等前端端口健康，namespace 不存在就按 --retention 建。
#
# 用法：
#   bash deploy/temporal/install.sh --print-urls
#   bash deploy/temporal/install.sh --tarball-dir /root/temporal-dl --first-install --namespace junshi-advisor --retention 168h
#   bash deploy/temporal/install.sh --tarball-dir /root/temporal-dl --namespace junshi-advisor --retention 168h       # 升级 / 重装
# 测试用（不碰 systemd、不建用户，在别的目录里走一遍 1-3、5）：--no-systemd --root <目录> --env-file <文件> --platform darwin_arm64
set -euo pipefail

VERSION=1.32.3
CLI_VERSION=1.10.2
# 官方 checksums.txt 里的 sha256（server 包里同时有 temporal-server 和 temporal-sql-tool）。
server_sha() { case "$1" in
  linux_amd64) echo f06e4b95eb5e8bb144e57a1b8cc1dfacf2d3cbf30cd66c9feaa385d73cdeadf6 ;;
  darwin_arm64) echo be602a827fe9457cc32e8e665347f598cfc04e4eebdc6f79ec6db4617bb91872 ;;
esac; }
cli_sha() { case "$1" in
  linux_amd64) echo 83393382bc386e64e6b18fd62e2f145662e38a130b075c9c71c4ff65eacf7894 ;;
  darwin_arm64) echo 517b60d811253a8e2b109896ae6fbbd2f261d67bd07f8da85ba78e331f2bc0dc ;;
esac; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT=/opt/junshi-temporal
ENV_FILE=/etc/junshi/junshi-temporal.env
PLATFORM=linux_amd64
TARBALLS=""
FIRST=0
SYSTEMD=1
NAMESPACE=""
RETENTION=""
UNIT=junshi-temporal

die() { echo "[temporal-install] $*" >&2; exit 1; }
say() { echo "[temporal-install] $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --print-urls) PRINT=1 ;;
    --tarball-dir) TARBALLS="$2"; shift ;;
    --first-install) FIRST=1 ;;
    --namespace) NAMESPACE="$2"; shift ;;
    --retention) RETENTION="$2"; shift ;;
    --no-systemd) SYSTEMD=0 ;;
    --root) ROOT="$2"; shift ;;
    --env-file) ENV_FILE="$2"; shift ;;
    --platform) PLATFORM="$2"; shift ;;
    *) die "不认识的参数：$1" ;;
  esac
  shift
done

SERVER_TGZ="temporal_${VERSION}_${PLATFORM}.tar.gz"
CLI_TGZ="temporal_cli_${CLI_VERSION}_${PLATFORM}.tar.gz"
[ -n "$(server_sha "$PLATFORM")" ] || die "没有 $PLATFORM 的校验和"
if [ "${PRINT:-0}" = 1 ]; then
  echo "https://github.com/temporalio/temporal/releases/download/v${VERSION}/${SERVER_TGZ}"
  echo "https://github.com/temporalio/cli/releases/download/v${CLI_VERSION}/${CLI_TGZ}"
  exit 0
fi
[ -n "$TARBALLS" ] || die "要 --tarball-dir（先 --print-urls 下载官方包）"
[ -n "$NAMESPACE" ] && [ -n "$RETENTION" ] || die "要明确给 --namespace 和 --retention（不写默认值）"
[[ "$RETENTION" =~ ^[0-9]+h$ ]] || die "--retention 写成小时，比如 168h"
if [ "$SYSTEMD" = 1 ]; then
  [ "$(id -u)" = 0 ] || die "要 root"
  [ "$PLATFORM" = linux_amd64 ] || die "线上只用 linux_amd64"
fi

# —— 环境文件：只给 root（和 junshi-temporal 组）读 ——
[ -f "$ENV_FILE" ] || die "缺 ${ENV_FILE}（照 deploy/temporal/junshi-temporal.env.example 写）"
mode=$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE")
case "$mode" in 600|640|400|440) ;; *) die "$ENV_FILE 权限是 ${mode}，要 0640 或更严" ;; esac
set -a; . "$ENV_FILE"; set +a
for v in TEMPORAL_DB_HOST TEMPORAL_DB_PORT TEMPORAL_DB_NAME TEMPORAL_VISIBILITY_DB_NAME TEMPORAL_DB_USER TEMPORAL_DB_PASSWORD TEMPORAL_BIND_IP; do
  [ -n "${!v:-}" ] || die "$ENV_FILE 缺 $v"
done
[ "$TEMPORAL_DB_NAME" != junshi_prod ] && [ "$TEMPORAL_VISIBILITY_DB_NAME" != junshi_prod ] || die "Temporal 不能用 junshi_prod"
[ "$TEMPORAL_DB_USER" != junshi_app ] || die "Temporal 要用自己的角色，不能用 junshi_app"

# —— 1. 校验官方包 ——
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
[ "$(sha "$TARBALLS/$SERVER_TGZ")" = "$(server_sha "$PLATFORM")" ] || die "$SERVER_TGZ 校验和不对"
[ "$(sha "$TARBALLS/$CLI_TGZ")" = "$(cli_sha "$PLATFORM")" ] || die "$CLI_TGZ 校验和不对"
say "官方包校验通过：server ${VERSION}、cli ${CLI_VERSION}（${PLATFORM}）"

# —— 2. 不可变版本目录 ——
CFG_SHA=$(sha "$HERE/config.yaml")
RELEASE="$ROOT/releases/${VERSION}-${CFG_SHA:0:8}"
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/temporal-stage.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
tar -xzf "$TARBALLS/$SERVER_TGZ" -C "$STAGE" temporal-server temporal-sql-tool
tar -xzf "$TARBALLS/$CLI_TGZ" -C "$STAGE" temporal
cp "$HERE/config.yaml" "$STAGE/config.yaml"
printf 'server=%s\ncli=%s\nplatform=%s\nconfig_sha256=%s\n' "$VERSION" "$CLI_VERSION" "$PLATFORM" "$CFG_SHA" > "$STAGE/VERSION"
if [ -d "$RELEASE" ]; then
  for f in temporal-server temporal-sql-tool temporal config.yaml VERSION; do
    [ "$(sha "$RELEASE/$f")" = "$(sha "$STAGE/$f")" ] || die "$RELEASE/$f 和这次的包不一致，拒绝覆盖不可变目录"
  done
  say "版本目录已存在且一致：$RELEASE"
else
  mkdir -p "$ROOT/releases"
  cp -R "$STAGE" "$RELEASE.tmp"
  chmod 0555 "$RELEASE.tmp"/temporal-server "$RELEASE.tmp"/temporal-sql-tool "$RELEASE.tmp"/temporal
  chmod 0444 "$RELEASE.tmp"/config.yaml "$RELEASE.tmp"/VERSION
  mv "$RELEASE.tmp" "$RELEASE"
  say "装好版本目录：$RELEASE"
fi

# —— 4. 升级只允许同版本或下一个小版本 ——
if [ -L "$ROOT/current" ]; then
  CUR=$(sed -n 's/^server=//p' "$ROOT/current/VERSION")
  IFS=. read -r cma cmi _ <<< "$CUR"; IFS=. read -r nma nmi _ <<< "$VERSION"
  if [ "$cma" != "$nma" ] || [ "$nmi" -lt "$cmi" ] || [ "$nmi" -gt $((cmi + 1)) ]; then
    die "现在是 ${CUR}，不能直接到 ${VERSION}（只能同版本或下一个小版本，逐级升）"
  fi
  [ "$FIRST" = 0 ] || die "已经装过（current → ${CUR}），不要再用 --first-install"
else
  [ "$FIRST" = 1 ] || die "还没装过，第一次要加 --first-install"
fi

# —— 3. 表结构（库的属主跑，不需要超级用户）——
SQL_TLS=()
if [ "${TEMPORAL_DB_TLS:-true}" = true ]; then
  SQL_TLS=(--tls --tls-ca-file "$TEMPORAL_DB_TLS_CA" --tls-server-name "$TEMPORAL_DB_HOST")
fi
sqltool() { # $1 库名，其余是子命令
  local db="$1"; shift
  SQL_PASSWORD="$TEMPORAL_DB_PASSWORD" "$RELEASE/temporal-sql-tool" --plugin postgres12 --ep "$TEMPORAL_DB_HOST" -p "$TEMPORAL_DB_PORT" \
    -u "$TEMPORAL_DB_USER" --db "$db" ${SQL_TLS[@]+"${SQL_TLS[@]}"} "$@"
}
if [ "$FIRST" = 1 ]; then
  sqltool "$TEMPORAL_DB_NAME" setup-schema -v 0.0
  sqltool "$TEMPORAL_VISIBILITY_DB_NAME" setup-schema -v 0.0
fi
sqltool "$TEMPORAL_DB_NAME" update-schema --schema-name postgresql/v12/temporal
sqltool "$TEMPORAL_VISIBILITY_DB_NAME" update-schema --schema-name postgresql/v12/visibility
say "表结构已是 $VERSION 内置的最新版本"

# —— 切 current、装单元、重启 ——
# 先建临时链接再原子改名（rename 覆盖旧链接本身，不跟进旧链接指向的目录）。GNU mv 用 -T，BSD/macOS mv 用 -h；按系统分开，不靠报错猜。
rm -f "$ROOT/current.tmp"
ln -s "$RELEASE" "$ROOT/current.tmp"
case "$(uname -s)" in
  Linux) mv -fT "$ROOT/current.tmp" "$ROOT/current" ;;
  Darwin) mv -fh "$ROOT/current.tmp" "$ROOT/current" ;;
  *) die "不支持的系统：$(uname -s)" ;;
esac
[ "$(readlink "$ROOT/current")" = "$RELEASE" ] || die "current 没切到 $RELEASE"
if [ "$SYSTEMD" = 1 ]; then
  id junshi-temporal >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin junshi-temporal
  chown root:junshi-temporal "$ENV_FILE"; chmod 0640 "$ENV_FILE"
  mkdir -p /var/log/junshi
  install -m 0644 "$HERE/junshi-temporal.service" /etc/systemd/system/$UNIT.service
  systemctl daemon-reload
  systemctl enable $UNIT >/dev/null
  systemctl restart $UNIT
  say "已重启 ${UNIT}（这几秒参谋团对话会回 503，消息已落库，恢复后 worker 补发）"
else
  say "--no-systemd：没装单元、没重启；自己用 $ROOT/current/temporal-server --config-file $ROOT/current/config.yaml --allow-no-auth start 起"
  exit 0
fi

# —— 5. 健康、namespace ——
ADDR="$TEMPORAL_BIND_IP:7233"
for _ in $(seq 1 60); do
  "$RELEASE/temporal" operator cluster health --address "$ADDR" 2>/dev/null | grep -q SERVING && break
  sleep 2
done
"$RELEASE/temporal" operator cluster health --address "$ADDR" | grep -q SERVING || die "$ADDR 没起来，看 /var/log/junshi/junshi-temporal.log"
if "$RELEASE/temporal" operator namespace describe --address "$ADDR" --namespace "$NAMESPACE" >/dev/null 2>&1; then
  say "namespace $NAMESPACE 已存在（保留期不在这里改；要改用 temporal operator namespace update --retention）"
else
  "$RELEASE/temporal" operator namespace create --address "$ADDR" --namespace "$NAMESPACE" --retention "$RETENTION"
  say "已建 namespace ${NAMESPACE}（保留期 ${RETENTION}）"
fi
"$RELEASE/temporal" operator namespace describe --address "$ADDR" --namespace "$NAMESPACE" | sed -n '1,12p'
say "完成：$UNIT → $RELEASE"
