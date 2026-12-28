#!/usr/bin/env bash
# Run from Core. Server dry-run unless explicitly applying during an API restart window.
set -euo pipefail
[[ $# == 0 || ( $# == 1 && "$1" == --apply ) ]] || exit 2
k(){ sudo -n k3s kubectl -n konektag-api "$@"; }
sources='[{"configMap":{"name":"ticket-simulator-trust","items":[{"key":"ca.crt","path":"ca.crt"}]}}]'
k get configmap ticket-simulator-trust -o json | jq -e '.data["ca.crt"] | startswith("-----BEGIN CERTIFICATE-----")' >/dev/null
for region in cg eu lb; do
  for suffix in bus express voyages; do
    id="demo-$region-$suffix"
    secret=ticket-$id
    k get secret "$secret" -o json |
      jq -e '.metadata.labels.app=="ticket-simulator" and (.data|has("api-key") and has("api-secret"))' >/dev/null
    sources=$(jq -c --arg name "$secret" --arg id "$id" '. + [{secret:{name:$name,items:[
      {key:"api-key",path:($id+"/api-key")},{key:"api-secret",path:($id+"/api-secret")}]}}]' <<<"$sources")
  done
done
k get deployment konektag-api -o json |jq -e '.spec.template.spec.containers|any(.name=="api")' >/dev/null
patch=$(jq -cn --argjson sources "$sources" '{spec:{template:{spec:{
 volumes:[{name:"ticket-suppliers",projected:{defaultMode:292,sources:$sources}}],
 containers:[{name:"api",volumeMounts:[{name:"ticket-suppliers",mountPath:"/run/ticket-suppliers",readOnly:true}]}]
}}}}')
k patch deploy konektag-api --type=strategic -p "$patch" --dry-run=server -o name
if [[ ${1:-} == --apply ]];then
  k patch deploy konektag-api --type=strategic -p "$patch"
  k rollout status deploy/konektag-api --timeout=180s
fi
