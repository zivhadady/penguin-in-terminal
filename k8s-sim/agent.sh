#!/bin/sh
# Simulation glue that runs next to the kwok cluster (see Containerfile):
#   1. registers two fake worker nodes once the API server is up
#   2. gives every pod realistic `kubectl logs` output: for each container it picks
#      /etc/pit/logs/<app>-<tag><suffix>.log or <app><suffix>.log, where <app>/<tag> come
#      from the image and <suffix> is "-panic" or "-oom" when the simulated container crashed.
# Logs objects are owned by their pod, so Kubernetes garbage-collects them with the pod.
set -u
LOGDIR=/etc/pit/logs
KUBECTL=/opt/k8s/bin/kubectl
k() { "$KUBECTL" -s http://127.0.0.1:8080 "$@"; }

until [ -x "$KUBECTL" ] && k get --raw /readyz >/dev/null 2>&1; do sleep 0.5; done

for n in worker-1 worker-2; do
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Node
metadata:
  name: $n
  annotations: { node.alpha.kubernetes.io/ttl: "0", kwok.x-k8s.io/node: fake }
  labels: { type: kwok, kubernetes.io/hostname: $n, kubernetes.io/os: linux, kubernetes.io/arch: amd64 }
status:
  allocatable: { cpu: "4", memory: 8Gi, pods: "110" }
  capacity: { cpu: "4", memory: 8Gi, pods: "110" }
YAML
done

TEMPLATE='{{range .items}}{{if .status.containerStatuses}}{{.metadata.namespace}} {{.metadata.name}} {{.metadata.uid}}{{range .status.containerStatuses}} {{.name}}|{{.image}}|{{if .lastState.terminated}}{{.lastState.terminated.reason}}{{else}}ok{{end}}{{end}}{{"\n"}}{{end}}{{end}}'
mkdir -p /tmp/pit-logs-done
while :; do
  k get pods -A -o go-template="$TEMPLATE" 2>/dev/null | while read -r ns name uid containers; do
    [ -e "/tmp/pit-logs-done/$uid" ] && continue
    entries=""
    for c in $containers; do
      cname="${c%%|*}"; rest="${c#*|}"; image="${rest%|*}"; reason="${rest##*|}"
      ref="${image##*/}"; app="${ref%%:*}"; tag="${ref#*:}"; [ "$tag" = "$ref" ] && tag=latest
      case "$reason" in OOMKilled) suffix=-oom ;; ok) suffix= ;; *) suffix=-panic ;; esac
      file=""
      for f in "$LOGDIR/$app-$tag$suffix.log" "$LOGDIR/$app$suffix.log"; do
        [ -f "$f" ] && { file="$f"; break; }
      done
      [ -n "$file" ] || continue
      if [ -n "$suffix" ]; then
        entries="$entries
  - containers: [\"$cname\"]
    logsFile: $file
    previousLogsFile: $file"
      else
        entries="$entries
  - containers: [\"$cname\"]
    logsFile: $file
    follow: true"
      fi
    done
    if [ -n "$entries" ]; then
      k apply -f - >/dev/null 2>&1 <<YAML || continue
apiVersion: kwok.x-k8s.io/v1alpha1
kind: Logs
metadata:
  name: $name
  namespace: $ns
  ownerReferences: [{ apiVersion: v1, kind: Pod, name: $name, uid: $uid }]
spec:
  logs:$entries
YAML
    fi
    touch "/tmp/pit-logs-done/$uid"
  done
  find /tmp/pit-logs-done -mmin +180 -delete 2>/dev/null
  sleep 1
done
