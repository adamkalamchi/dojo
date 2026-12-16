#!/bin/bash
# On a fresh Amazon Linux 2023 (arm64) builder: build the hosted dojo image from AWS's attestable example plus one
# commit of this repo, register it, and print its release line. Run by the hosted workflow (image).
#   build.sh <commit> <tarball-url> <bucket> <tree>
# Every input is pinned so a release names exactly what went into it: the commit (and its tree, which the files must
# hash to or the build stops),
# the builder image (inputs.json builder_image, whose Amazon Linux release also fixes every dnf package, in the builder
# and in the image: Amazon Linux 2023 locks its repositories to the image's release), Node, Caddy and pgvector by digest.
# The release line records them all.
set -euxo pipefail
export AWS_REGION=us-east-1
COMMIT=$1 URL=$2 BUCKET=$3 WANT=$4 VERSION=${1:0:12}
[[ $COMMIT =~ ^[0-9a-f]{40}$ && $WANT =~ ^[0-9a-f]{40}$ ]] || { echo "a release is built from one commit and its tree (40 hex each)" >&2; exit 1; }
D=/build/desc R=/build/desc/root && rm -rf /build && mkdir -p /build/src
curl -fsS "$URL" | tar -xz -C /build/src && cp /build/src/infra/hosted/image/inputs.json /build/inputs.json
input() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' /build/inputs.json "$1"; }
RELEASEVER=$(rpm -q --qf '%{VERSION}' system-release)
dnf install -y kiwi-cli python3-kiwi kiwi-systemdeps-core python3-poetry-core qemu-img veritysetup erofs-utils git cargo \
  aws-nitro-tpm-tools kiwi-image-descriptions-examples postgresql16-server-devel gcc make python3.12
# The files are the commit's: their git tree must be the commit's tree, which anyone with the repo can check.
TREE=$(cd /build/src && git init -q && git add -A -f && git write-tree) && rm -rf /build/src/.git
[ "$TREE" = "$WANT" ] || { echo "the files hash to tree $TREE, not the commit's $WANT" >&2; exit 1; }
CARGO_BUILD_JOBS=2 cargo install --locked coldsnap --version "$(input coldsnap)" --root /usr/local # two jobs: the AWS SDK crates run a compiler out of memory
cp -r /usr/share/kiwi-image-descriptions-examples/al2023/attestable-image-example $D
# The image's packages come from the builder's own Amazon Linux release, never "latest".
sed -i "s|/latest/|/$RELEASEVER/|g" $D/appliance.kiwi && grep -n '<source path' $D/appliance.kiwi
mkdir -p $R/opt/dojo && mv /build/src $R/opt/dojo/current
echo "$VERSION" > $R/opt/dojo/current/VERSION # the release its health telemetry reports (src/hosted/telemetry.ts)
cp -r $R/opt/dojo/current/infra/hosted/image/root/. $R/ # this release's services and unseal

# dojo's own packages, a larger read-only root for node and dojo, and its services on at boot.
sed -i 's|<package name="pciutils"/>|<package name="pciutils"/><package name="postgresql16-server"/><package name="openssl"/><package name="xfsprogs"/><package name="python3"/><package name="python3.12"/><package name="libatomic"/>|' $D/appliance.kiwi
sed -i 's|overlayroot_readonly_partsize="2048"|overlayroot_readonly_partsize="6144"|; s|<size unit="G">4</size>|<size unit="G">9</size>|' $D/appliance.kiwi
cat >> $D/config.sh <<'CFG'
useradd --system --home /var/lib/dojo --shell /usr/sbin/nologin dojo
systemctl enable dojo-unseal.service dojo-postgres.service dojo.service dojo-caddy.service dojo-pin.service dojo-grow.timer
CFG

# Node, Caddy and pgvector, each by digest; dojo's packages from its lockfile; the people scorer's from its pins.
cd /tmp
NODE=$(input node) CADDY=$(input caddy)
curl -fsSLO "https://nodejs.org/dist/$NODE/node-$NODE-linux-arm64.tar.xz"
echo "$(input node_sha256)  node-$NODE-linux-arm64.tar.xz" | sha256sum -c -
mkdir -p $R/opt/node && tar -xJf "node-$NODE-linux-arm64.tar.xz" -C $R/opt/node --strip-components=1
(cd $R/opt/dojo/current && PATH=$R/opt/node/bin:$PATH npm ci --omit=dev --no-audit --no-fund --loglevel=error)
# The people scorer (er/score.py) and the embedding model (er/embed.py): pinned packages as wheels for Python 3.12.
python3.12 -m venv $R/opt/dojo/py && $R/opt/dojo/py/bin/pip install -q --only-binary=:all: -r $R/opt/dojo/current/er/requirements.txt
$R/opt/dojo/py/bin/python $R/opt/dojo/current/er/embed.py --fetch $R/opt/dojo/py/models # the open embedding model, in the image
git init -q pgvector && git -C pgvector fetch -q --depth 1 https://github.com/pgvector/pgvector.git "$(input pgvector)"
git -C pgvector checkout -q FETCH_HEAD && make -C pgvector && make -C pgvector install DESTDIR=$R
curl -fsSLo caddy.tgz "https://github.com/caddyserver/caddy/releases/download/v$CADDY/caddy_${CADDY}_linux_arm64.tar.gz"
echo "$(input caddy_sha512)  caddy.tgz" | sha512sum -c - && tar -xzf caddy.tgz -C $R/usr/local/bin caddy

kiwi-ng --loglevel 0 system build --description $D --target-dir /build/image
SNAP=$(coldsnap upload /build/image/*.raw)
coldsnap wait "$SNAP"
AMI=$(aws ec2 register-image --name "dojo-hosted-$VERSION" --virtualization-type hvm --boot-mode uefi --architecture arm64 \
  --root-device-name /dev/xvda --block-device-mappings "DeviceName=/dev/xvda,Ebs={SnapshotId=$SNAP}" --tpm-support v2.0 \
  --ena-support --query ImageId --output text)
# Every package in the image, with its version (kiwi's list), kept beside the release line.
PKG=$(ls /build/image/*.packages 2> /dev/null | head -1 || true)
PACKAGES=$([ -n "$PKG" ] && sha256sum "$PKG" | cut -c1-64 || echo none)
[ -z "$PKG" ] || aws s3 cp "$PKG" "s3://$BUCKET/images/$VERSION.packages"
python3 -c 'import json,sys; m=json.load(open("/build/image/pcr_measurements.json"))["Measurements"]; a=sys.argv
print(json.dumps({"version":a[1],"commit":a[2],"tree":a[3],"pcr4":m["PCR4"],"pcr12":m["PCR12"],
  "inputs":dict(json.load(open(a[4])),releasever=a[5],packages_sha256=a[6])}))' \
  "$VERSION" "$COMMIT" "$TREE" /build/inputs.json "$RELEASEVER" "$PACKAGES" | tee /build/release.json
aws s3 cp /build/release.json "s3://$BUCKET/images/$VERSION.json"
