# Pods cannot resolve names — the install's DNS check fails

## Symptom

`platformctl provision` stops right after k3s starts with one of:

```
pods cannot resolve ghcr.io: CoreDNS forwards external names to the servers in /run/systemd/resolve/resolv.conf and they do not answer from pods.
pods cannot resolve kubernetes.default.svc.cluster.local: CoreDNS is not answering in-cluster names
```

Or, on an older install, pods log `lookup <name> on 10.43.0.10:53: server misbehaving` or `i/o timeout` while the host itself resolves the same name.

## How pod DNS is set up

Pods ask CoreDNS (`10.43.0.10`). CoreDNS answers cluster names itself and forwards everything else to the servers in the file k3s passes to kubelet as `resolv-conf`. The installer picks that file:

1. `PLATFORM_UPSTREAM_DNS` when it is set: platformctl writes those servers to `/etc/rancher/k3s/resolv.conf`.
2. `/run/systemd/resolve/resolv.conf` when systemd-resolved is active and that file lists servers. On those hosts `/etc/resolv.conf` only names the `127.0.0.53` stub, which pods cannot reach.
3. `/etc/resolv.conf` when it lists servers and none of them is a loopback address.
4. Otherwise `/etc/rancher/k3s/resolv.conf` with the defaults `1.1.1.1` and `8.8.8.8`.

A file with any loopback server (`127.x.x.x`, `::1`, for example a local dnsmasq or unbound) is never used: CoreDNS would send part of its queries to itself.

The install prints the choice (`pod DNS upstream: <file> (<reason>)`) and `/etc/rancher/k3s/config.yaml` shows it on the `resolv-conf:` line.

After k3s starts, a short-lived pod (`kube-system/platformctl-dns-check`, using the busybox image k3s ships) looks up `kubernetes.default.svc.cluster.local` and `ghcr.io`. Offline installs (`--bundle`) only look up the cluster name.

## Fix: external names fail

The upstream servers do not answer from pods. Typical causes: the network only allows its own resolvers (outbound UDP/TCP 53 to public resolvers is blocked), or the host's resolvers only answer the host's own address.

1. Find resolvers the network allows. On the host: `resolvectl status` (systemd-resolved) or your provider's documentation. Cloud networks usually offer one inside the VPC, for example the network's `.2` address on AWS.
2. Test one from a pod:

   ```bash
   sudo k3s kubectl run dns-test --rm -it --restart=Never --image=busybox -- nslookup ghcr.io 10.0.0.2
   ```

3. Set it and re-run the install:

   ```bash
   echo 'PLATFORM_UPSTREAM_DNS=10.0.0.2' | sudo tee -a /etc/platform/.env
   sudo platformctl provision --auto
   ```

   Separate several servers with commas. The value is kept in `/etc/platform/.env`. Changing it restarts k3s and CoreDNS.

## Fix: cluster names fail

CoreDNS itself is not answering.

```bash
sudo k3s kubectl -n kube-system get pods -l k8s-app=kube-dns
sudo k3s kubectl -n kube-system logs deploy/coredns
```

- `Loop ... detected`: the resolver file has a loopback server. Set `PLATFORM_UPSTREAM_DNS` as above.
- Pods are `Pending` or crash: check `sudo k3s kubectl -n kube-system describe pod -l k8s-app=kube-dns` and the node status.
- A host firewall other than Cairn's drops pod traffic on `cni0` / `flannel.1`: allow it.

## NodeHosts or coredns-custom warnings

`CoreDNS has no NodeHosts entries` or `the CoreDNS Corefile does not import coredns-custom` means the k3s-managed `kube-system/coredns` ConfigMap was edited by hand. k3s owns that ConfigMap: put your own CoreDNS settings in `kube-system/coredns-custom` (keys ending in `.override` or `.server`) and run `sudo systemctl restart k3s` to restore the managed one.

## Skip the check

`PLATFORM_DNS_CHECK=false` skips the pod DNS check. `PLATFORM_DNS_CHECK_NAME=<name>` resolves another external name instead of `ghcr.io` (`none` checks cluster names only). A check that cannot run (no helper image, the pod never finishes) only prints a warning.

## Verification

```bash
sudo k3s kubectl run dns-test --rm -it --restart=Never --image=busybox -- \
  sh -c 'nslookup kubernetes.default.svc.cluster.local && nslookup ghcr.io'
```

Both names must resolve.
