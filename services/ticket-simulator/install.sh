#!/usr/bin/env bash
# Run on Core, from the reviewed simulator directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
k(){ sudo -n k3s kubectl -n konektag-api "$@"; }
app=ticket-simulator
host=$app.konektag-api.svc.cluster.local
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if ! k get secret "$app-tls" >/dev/null 2>&1; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$host" \
    -addext "subjectAltName=DNS:$host" -addext 'basicConstraints=critical,CA:FALSE' \
    -keyout "$tmp/key" -out "$tmp/crt" 2>/dev/null
  k create secret tls "$app-tls" --cert="$tmp/crt" --key="$tmp/key"
fi
k get secret "$app-tls" -o jsonpath='{.data.tls\.crt}' |base64 -d >"$tmp/crt"
openssl x509 -in "$tmp/crt" -noout -checkend 86400
k create configmap "$app-trust" --from-file=ca.crt="$tmp/crt" --dry-run=client -o yaml | k apply -f -
: >"$tmp/mounts"
for region in cg eu lb; do
  for suffix in bus express voyages; do
    id="demo-$region-$suffix"
    secret=ticket-$id
    if ! k get secret "$secret" >/dev/null 2>&1; then
      openssl rand -hex 24 >"$tmp/api-key"
      openssl rand -hex 32 >"$tmp/api-secret"
      k create secret generic "$secret" --from-file="$tmp/api-key" --from-file="$tmp/api-secret"
      k label secret "$secret" app="$app"
    fi
    test "$(k get secret "$secret" -o jsonpath='{.metadata.labels.app}')" = "$app"
    cat >>"$tmp/mounts" <<EOF
              - secret:
                  name: $secret
                  items:
                    - {key: api-key, path: $id/api-key}
                    - {key: api-secret, path: $id/api-secret}
EOF
  done
done
rev=$(sha256sum service.mjs providers.json | sha256sum |cut -c1-16)
k create configmap "$app-$rev" --from-file=service.mjs --from-file=providers.json --dry-run=client -o yaml | k apply -f -
cat <<EOF | k apply -f -
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: $app}
spec:
  podSelector: {matchLabels: {app: $app}}
  policyTypes: [Ingress, Egress]
  egress: []
  ingress:
    - from:
        - podSelector: {matchLabels: {app: konektag-api}}
      ports: [{protocol: TCP, port: 8443}]
---
apiVersion: v1
kind: Service
metadata: {name: $app}
spec:
  type: ClusterIP
  selector: {app: $app}
  ports: [{port: 443, targetPort: 8443}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: $app}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector: {matchLabels: {app: $app}}
  template:
    metadata: {labels: {app: $app}}
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: simulator
          image: docker.io/library/node@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
          command: [node, /sim/service.mjs]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: ["ALL"]}
          resources:
            requests: {cpu: 10m, memory: 48Mi}
            limits: {cpu: 300m, memory: 192Mi, ephemeral-storage: 200Mi}
          readinessProbe:
            httpGet: {scheme: HTTPS, path: /health, port: 8443}
            periodSeconds: 5
          volumeMounts:
            - {name: code, mountPath: /sim, readOnly: true}
            - {name: credentials, mountPath: /run/simulator, readOnly: true}
            - {name: state, mountPath: /data}
      volumes:
        - name: code
          configMap: {name: $app-$rev}
        - name: state
          emptyDir: {sizeLimit: 100Mi}
        - name: credentials
          projected:
            defaultMode: 0440
            sources:
              - secret: {name: $app-tls}
$(cat "$tmp/mounts")
EOF
k rollout status deployment/"$app" --timeout=150s
