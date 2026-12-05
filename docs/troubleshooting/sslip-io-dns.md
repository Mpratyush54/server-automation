# `sslip.io` name won't resolve inside the cluster — `server misbehaving`

## Symptom

Anything trying to reach an `sslip.io` hostname from inside the cluster fails
with one of:

```
dial tcp: lookup argocd.YOUR_SERVER_IP.sslip.io on 10.43.0.10:53: server misbehaving
Get "https://.../.well-known/openid-configuration": lookup ... server misbehaving
```

Externally the hostname works fine — `nslookup argocd.YOUR_SERVER_IP.sslip.io`
from your laptop returns `YOUR_SERVER_IP`. The break is inside CoreDNS.

## Root Cause

Two things have to be right inside the cluster:

1. **The Cairn domain points at the ingress controller.** Internal services
   (Argo CD, Grafana, Portainer, oauth2-proxy) reach `https://DOMAIN` by name.
   The installer adds rewrite rules for the domain and its subdomains in the
   `kube-system/coredns-custom` ConfigMap (key `platform.override`), which the
   k3s CoreDNS imports.
2. **CoreDNS can reach an upstream resolver.** On Ubuntu, `/etc/resolv.conf`
   names only `127.0.0.53` (systemd-resolved's stub), which lives in the host's
   network namespace and is unreachable from the CoreDNS pod. The installer
   therefore gives k3s a resolver file pods can use (see
   [Pods cannot resolve names](pod-dns.md)).

Older guides told you to edit the `kube-system/coredns` ConfigMap directly.
Do not: k3s owns it and reverts edits on restart, and a hand-written Corefile
drops the `hosts /etc/coredns/NodeHosts` block (node names) and the
`import /etc/coredns/custom/*.override` line, which disables the rewrite above.

## Fix

Re-run the step that configures both:

```bash
sudo platformctl provision --auto
```

To check each part by hand:

```bash
# 1. The rewrite rules for your domain
sudo k3s kubectl -n kube-system get configmap coredns-custom -o jsonpath='{.data.platform\.override}'

# 2. The resolver file k3s hands to CoreDNS
grep resolv-conf /etc/rancher/k3s/config.yaml

# 3. The k3s-managed Corefile still imports coredns-custom and NodeHosts
sudo k3s kubectl -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}' | grep -E 'import|NodeHosts'
```

If the Corefile was edited by hand, restore it with `sudo systemctl restart k3s`.
If upstream lookups fail, set `PLATFORM_UPSTREAM_DNS` as described in
[Pods cannot resolve names](pod-dns.md).

## Verification

```bash
# From inside the cluster
kubectl -n platform run dns-test --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup argocd.YOUR_SERVER_IP.sslip.io

# Expected: resolves to the ingress-nginx-controller ClusterIP
```

You should also be able to hit any subdomain from inside the cluster:

```bash
kubectl -n platform run curl-test --rm -it --restart=Never --image=curlimages/curl -- \
  curl -sk -o /dev/null -w "%{http_code}\n" https://argocd.YOUR_SERVER_IP.sslip.io/
```

An HTTP status (301/302/200) means DNS + routing are healthy.
