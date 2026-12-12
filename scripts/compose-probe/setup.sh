#!/bin/sh
# Feasibility probe setup (root, in the probe directory). Synthetic keys and tokens only.
set -eu
cd "$(dirname "$0")"
IMG=lorehub-probe:dev
N="node --experimental-strip-types --no-warnings"

install -d -m 0700 -o 10004 -g 10004 data/lore
install -d -m 0700 -o 10001 -g 10001 data/lorehub secrets/api
install -d -m 0700 -o 10002 -g 10002 data/runner secrets/runner
install -d -m 0700 -o 10004 -g 10004 secrets/lore-tls
install -d -m 0700 secrets/issuer secrets/issuer/keys secrets/seed backup seedwork
chown 10001:10001 backup
install -d -m 0755 config/api config/runner config/lore

# Private CA and the Lore server certificate (SAN 127.0.0.1: LoreHub and host-side clients).
t=$(mktemp -d)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -keyout $t/ca.key -out $t/ca.pem \
  -subj "/CN=probe CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout $t/key.pem -out $t/csr -subj "/CN=lore" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n' > $t/ext
openssl x509 -req -in $t/csr -CA $t/ca.pem -CAkey $t/ca.key -CAcreateserial -days 30 -out $t/crt.pem -extfile $t/ext 2>/dev/null
cat $t/crt.pem $t/ca.pem > secrets/lore-tls/server-chain.pem
install -m 0600 -o 10004 -g 10004 $t/key.pem secrets/lore-tls/server-key.pem
chown 10004:10004 secrets/lore-tls/server-chain.pem
install -m 0644 $t/ca.pem config/api/lore-ca.pem
install -m 0644 $t/ca.pem config/runner/lore-ca.pem
install -m 0644 $t/ca.pem secrets/seed/ca.pem
rm -rf $t

# Issuer keys and tokens, minted inside the LoreHub image as root (lore-token.ts, unchanged).
docker run --rm -u 0 --network none -v "$PWD/secrets:/secrets" $IMG \
  $N scripts/ops/lore-token.ts keygen /secrets/issuer/keys --issuer http://127.0.0.1:41340
# Only the public half is mounted into the issuer service; the private key stays root-only.
cp -a secrets/issuer/keys/public secrets/issuer/public && chmod -R a+rX secrets/issuer/public
M="$N scripts/ops/lore-token.ts mint /secrets/issuer/keys/issuer-key.pem --issuer http://127.0.0.1:41340 --audience lore --days 2"
docker run --rm -u 0 --network none -v "$PWD/secrets:/secrets" $IMG sh -c "
  $M --subject lorehub --actions read --out /secrets/api/lore.token --owner 10001:10001 &&
  $M --subject lorehub-runner --actions read --out /secrets/runner/lore.token --owner 10002:10002 &&
  $M --subject probe-writer --actions read,write --out /secrets/seed/writer.token"

cat > config/lore/local.toml <<'EOF'
[server.quic.certificate]
cert_file = "/certs/server-chain.pem"
pkey_file = "/certs/server-key.pem"
[server.grpc.certificate]
cert_file = "/certs/server-chain.pem"
pkey_file = "/certs/server-key.pem"
[server.auth]
jwt_issuer = "http://127.0.0.1:41340"
jwt_audience = ["lore"]
permission_claim = "lore_actions"
implicit_actions = []
baseline_access = "reachable"
[server.auth.oidc]
client_id = "lore-cli"
[server.auth.jwk]
endpoint = "http://127.0.0.1:41340/jwks.json"
EOF

cat > config/api/lorehub.config.json <<'EOF'
{
  "listen": { "host": "127.0.0.1", "port": 4300 },
  "dataDir": "/var/lib/lorehub/data",
  "reportsDir": "/var/lib/lorehub/reports",
  "webDir": "/opt/lorehub/app/apps/web/dist",
  "servers": [{ "id": "main", "label": "Lore", "url": "lores://127.0.0.1:41337" }],
  "loreAccessTokenFile": "/run/secrets/lorehub/lore.token",
  "auth": { "mode": "development" },
  "processing": {
    "runner": { "port": 4301 },
    "admin": { "port": 4302 },
    "discovery": { "intervalSeconds": 5, "targets": [{ "server": "main", "repository": "probe", "branches": ["main"] }] }
  }
}
EOF

cat > config/runner/runner.config.json <<'EOF'
{
  "api": "http://127.0.0.1:4301",
  "tokenFile": "/run/secrets/runner/runner.token",
  "workRoot": "/var/lib/lorehub-runner/work",
  "servers": [{ "url": "lores://127.0.0.1:41337" }],
  "loreAccessTokenFile": "/run/secrets/runner/lore.token",
  "limits": { "maxHandledFiles": 500, "maxFileMiB": 64, "maxDownloadMiB": 2048, "heapMiB": 1024, "minFreeMiB": 2048 }
}
EOF
echo setup done
