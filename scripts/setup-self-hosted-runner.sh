#!/usr/bin/env bash
#
# VAIZ — セルフホストランナーのセットアップ（常時起動の Linux box 用）
#
# なぜ要るか:
#   GitHub-hosted の無料枠（private リポジトリで月 2,000 分）を使い切ると、
#   ジョブは «起動すらしない» 状態になる。ログは空のまま数秒で failure になり、
#   注記にだけ "The job was not started because recent account payments have
#   failed or your spending limit needs to be increased" と出る。
#   セルフホストランナーの分数は課金対象外なので、この状態でも動く。
#
# 使い方（box 側で root か sudo 権限のあるユーザーとして）:
#
#   1. 登録トークンを取る（1 時間で失効する）。どちらでもよい:
#        gh api -X POST repos/gentaron/VAIZ/actions/runners/registration-token --jq .token
#      または GitHub の
#        Settings → Actions → Runners → New self-hosted runner
#      に表示される ./config.sh --token AXXXX... の AXXXX... 部分。
#
#   2. このスクリプトを流す:
#        sudo bash scripts/setup-self-hosted-runner.sh --token <TOKEN>
#
#   3. 確認:
#        systemctl status actions.runner.gentaron-VAIZ.<name>.service
#      リポジトリの Settings → Actions → Runners に Idle で出ていれば完了。
#
# やること:
#   - ffmpeg / 日本語フォント / python3 / unzip など、パイプラインが使う物を入れる
#   - runner 専用の非 root ユーザーを作る（config.sh は root を拒否する）
#   - actions/runner の最新版を取ってきて登録し、systemd サービスとして常駐させる
#
# 冪等性: 既に登録済みなら登録はやり直さない。--force で作り直す。

set -euo pipefail

REPO="gentaron/VAIZ"
RUNNER_USER="${RUNNER_USER:-github-runner}"
RUNNER_HOME="${RUNNER_HOME:-/opt/actions-runner}"
RUNNER_NAME="${RUNNER_NAME:-$(hostname -s)-vaiz}"
RUNNER_LABELS="${RUNNER_LABELS:-self-hosted,linux,x64,vaiz}"
TOKEN="${VAIZ_RUNNER_TOKEN:-}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --name) RUNNER_NAME="${2:-}"; shift 2 ;;
    --labels) RUNNER_LABELS="${2:-}"; shift 2 ;;
    --user) RUNNER_USER="${2:-}"; shift 2 ;;
    --dir) RUNNER_HOME="${2:-}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,38p' "$0"; exit 0 ;;
    *) echo "不明な引数: $1" >&2; exit 2 ;;
  esac
done

log() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31mエラー: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "root で実行してください (sudo bash $0 ...)"
[ -n "$TOKEN" ] || die "--token <登録トークン> が要ります。取り方はこのファイルの先頭を参照。"

command -v systemctl >/dev/null || die "systemd が見当たりません。常駐させられないので、この box は常時起動ランナーには向きません。"

case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "未対応のアーキテクチャ: $(uname -m)" ;;
esac

# ── 1. パイプラインが使う物を入れる ──────────────────────────────
log "依存パッケージを入れる"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
  ffmpeg fonts-noto-cjk fontconfig \
  python3 python3-pip python3-venv \
  curl tar unzip git jq ca-certificates

# フォントが «入っている» ことと ffmpeg から «見える» ことは別。
# ここで確かめておかないと、豆腐だらけの動画が静かに出来上がる。
fc-cache -f >/dev/null 2>&1 || true
fc-list | grep -qi "Noto Sans CJK JP" \
  || die "fonts-noto-cjk を入れたのに Noto Sans CJK JP が見えません。fc-cache -fv を手で流して確認してください。"
command -v ffmpeg >/dev/null || die "ffmpeg が入りませんでした"
command -v ffprobe >/dev/null || die "ffprobe が入りませんでした"
echo "ffmpeg: $(ffmpeg -version | head -1)"

# ── 2. runner 用の非 root ユーザー ───────────────────────────────
# config.sh は root での実行を拒否する（RUNNER_ALLOW_RUNASROOT で回避できるが、
# ワークフローが任意のコマンドを流す場所なので root では走らせない）。
if id "$RUNNER_USER" >/dev/null 2>&1; then
  log "ユーザー $RUNNER_USER は既にある"
else
  log "ユーザー $RUNNER_USER を作る"
  useradd -m -s /bin/bash "$RUNNER_USER"
fi

# ワークフローの «ffmpeg が無ければ入れる» 分岐が sudo を使えるようにしておく。
# 普段は «既に入っている» で飛ばされるので、実際に走るのは box を作り直した
# ときだけ。apt-get だけに絞ってある。
if [ ! -f /etc/sudoers.d/github-runner-apt ]; then
  log "apt-get だけ sudo を許可する"
  printf '%s ALL=(root) NOPASSWD: /usr/bin/apt-get\n' "$RUNNER_USER" \
    > /etc/sudoers.d/github-runner-apt
  chmod 0440 /etc/sudoers.d/github-runner-apt
  visudo -cf /etc/sudoers.d/github-runner-apt >/dev/null \
    || die "sudoers の文法が通りませんでした"
fi

# ── 3. ランナー本体 ─────────────────────────────────────────────
if [ -f "$RUNNER_HOME/.runner" ] && [ "$FORCE" = 0 ]; then
  log "$RUNNER_HOME は既に登録済み。--force で作り直せます。設定だけ確認して終了。"
  systemctl is-active --quiet "actions.runner.$(echo "$REPO" | tr / -).$RUNNER_NAME.service" \
    && echo "サービスは稼働中。" \
    || echo "サービスが止まっています: systemctl start actions.runner.$(echo "$REPO" | tr / -).$RUNNER_NAME.service"
  exit 0
fi

log "actions/runner の最新版を調べる"
VERSION=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | jq -r .tag_name)
VERSION="${VERSION#v}"
[ -n "$VERSION" ] && [ "$VERSION" != "null" ] || die "ランナーのバージョンを取得できませんでした"
echo "v$VERSION ($ARCH)"

mkdir -p "$RUNNER_HOME"
cd "$RUNNER_HOME"

TARBALL="actions-runner-linux-${ARCH}-${VERSION}.tar.gz"
if [ ! -f "$TARBALL" ]; then
  log "ダウンロード"
  curl -fsSL -o "$TARBALL" \
    "https://github.com/actions/runner/releases/download/v${VERSION}/${TARBALL}"
fi
tar xzf "$TARBALL"
chown -R "$RUNNER_USER:$RUNNER_USER" "$RUNNER_HOME"

# 依存ライブラリ（libicu など）はランナー同梱のスクリプトに任せる。
if [ -x ./bin/installdependencies.sh ]; then
  log "ランナーの依存ライブラリを入れる"
  ./bin/installdependencies.sh
fi

log "リポジトリに登録する"
sudo -u "$RUNNER_USER" ./config.sh \
  --unattended \
  --replace \
  --url "https://github.com/${REPO}" \
  --token "$TOKEN" \
  --name "$RUNNER_NAME" \
  --labels "$RUNNER_LABELS" \
  --work _work

log "systemd サービスとして常駐させる"
./svc.sh install "$RUNNER_USER"
./svc.sh start

log "完了"
cat <<EOF

  ランナー名 : $RUNNER_NAME
  ラベル     : $RUNNER_LABELS
  作業ディレクトリ : $RUNNER_HOME/_work

  確認:
    ./svc.sh status            ($RUNNER_HOME で)
    GitHub → Settings → Actions → Runners  に Idle で出ていれば OK

  video-loop.yml の runs-on は vars.VAIZ_RUNNER（未設定なら self-hosted）。
  上のラベルから選びたい場合はリポジトリ変数 VAIZ_RUNNER に入れてください。

  ディスクは放っておくと _work と toolcache で増えます。月 1 回ほど
  du -sh $RUNNER_HOME/_work を見て、必要なら中身を消してください
  （次の実行で checkout が作り直します）。
EOF
