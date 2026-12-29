# Domains and DNS records

Every environment of a project is served at one address. Cairn checks DNS before it changes an address, shows the TLS certificate of each address, and lists every DNS record the install needs on one page.

Cairn never changes records at your DNS provider. It shows what to add and checks it.

## Where an environment's address comes from

From highest to lowest priority:

1. The environment's **custom domain**, for example `app.example.com` for production and `dev.example.com` for development.
2. `<namespace>.<project domain>`, for example `shop-prod-1a2b3c.example.com`.
3. `<namespace>.<server domain>`, or `<namespace>.sslip.io` when the server has no domain.

The address is used for the environment's route (Ingress), its TLS certificate and the check that no other environment uses the same address.

Preview environments get one address per branch and cannot have a custom domain.

A custom domain cannot be one of Cairn's own addresses: the server domain itself, the portal and API addresses, or `api.`, `argocd.`, `grafana.`, `portainer.`, `minio.` and `otel.` under the server domain. It also cannot be an address another environment already uses, in this project or any other. Saving anyway (after a DNS warning) does not skip these checks.

## Change the project domain

Open the project, then **Configuration > Repository and address**, and change **Domain**.

Before saving, Cairn works out the new address of each environment and asks public DNS (Cloudflare and Google, over HTTPS, with plain DNS to 1.1.1.1 and 8.8.8.8 as a fallback) where each one points. It compares the answer with the server's public address.

If an address has no record yet, or points somewhere else, Cairn does not save. It shows a table:

| Address | Should point to | Points to now | Status |
|---|---|---|---|
| `shop-prod-1a2b3c.new.dev` | `203.0.113.10` | Nothing | Missing |

Add the records, then select **Check again**. **Save anyway** saves without waiting for DNS; certificates stay pending until the records exist.

Environments with a custom domain keep it when the project domain changes.

## Give an environment its own domain

Open the project, then **Overview > Environments**, and open **Domain and certificate** under the environment.

1. Enter the domain, for example `app.example.com`.
2. Select **Save**. Cairn refuses a domain another environment already uses, and checks DNS the same way as above.
3. Add the record your DNS panel needs if the check says it is missing:
   - an `A` record to the server's public IP, or
   - a `CNAME` to the load balancer's host name, when the server sits behind one.

Leave the field empty and save to go back to `<namespace>.<project domain>`.

### Apps deployed with Argo CD

You do not need an Ingress file in your repository for the domain. On every deploy Cairn creates the environment's Ingress itself, pointing at the Service your manifests define, with a Let's Encrypt certificate. A custom domain changes that Ingress: saving the domain moves it to the new address at once, and every later deploy keeps it there.

If your repository also has its own Ingress for the same address, remove it, or the two clash and the deploy is refused.

## Certificate status

**Domain and certificate** lists each address with its certificate:

- **Ready**: valid, with the date it renews before.
- **Pending**: being issued. Cairn shows why it is waiting, for example *DNS points to 198.51.100.7, not to this server*, or the certificate authority's own message.
- **Failed**: the last attempt failed; the reason is shown.
- **None**: no certificate yet. It is requested on the next deploy with this address.

Certificates are issued by cert-manager with Let's Encrypt (HTTP-01). Let's Encrypt must reach the server on port 80 at the address, so DNS has to point to the server first.

## Records to add

**Settings > DNS records** (DevOps and admins) lists every record this install needs and checks each one through public DNS:

- **Apps**: every environment address and custom domain, pointing to the server.
- **Portal and API**: the portal's address, and the API or remote MCP address when they differ.
- **Email sending**, when email is set up: SPF, DKIM and DMARC for the sending domain. With Amazon SES, the SPF include is `include:amazonses.com`, DKIM is three CNAME records that SES shows (Cairn cannot read their values, so check those by hand), and MAIL FROM records when `SES_MAIL_FROM_DOMAIN` is set.
- **Backups**, when an off-site backup destination is set: **Backup destination reachable**, which writes, reads and deletes a test object.

A row turns green when public DNS returns the expected value. **Check again** re-runs every check; the page shows when it last ran. Each name and value has a **Copy** button.

## The server's public address

Cairn compares DNS answers with:

- `INGRESS_PUBLIC_IPS` and `INGRESS_PUBLIC_HOSTNAME` (comma-separated) in the API's settings, when set. Use them when the server is behind a load balancer or NAT;
- otherwise, the address the ingress controller publishes, plus whatever the portal's own domain resolves to publicly.

## Offline and air-gapped servers

When the server cannot reach public DNS, the checks are skipped with a note and changes are saved without asking. To turn the checks off on purpose, set `DNS_CHECKS=off` for the API.

## For developers: adding records from a feature

Features add their own rows with a provider in `platform/api/src/lib/dns-requirements.ts`:

```ts
import { registerDnsRequirementProvider } from './dns-requirements';

registerDnsRequirementProvider({
  id: 'email',            // replaces the built-in provider with the same id
  label: 'Email sending',
  order: 30,
  async records() {
    return [{ id: 'email-spf', label: 'SPF', name: 'example.com', type: 'TXT',
      value: 'v=spf1 include:amazonses.com ~all',
      match: { kind: 'txt-contains', value: 'include:amazonses.com' } }];
  },
});
```

`match` decides how the row is checked: `ingress`, `cname`, `txt-contains`, `txt-prefix`, `mx`, `custom` (any async check) or `manual` (shown only).

## API

- `PUT /api/projects/:id` with `domain` returns `409` with `code: dns_not_ready` and the DNS table; send `confirmDns: true` to save anyway.
- `POST /api/projects/:id/domain/check` with `{ domain }` checks without saving.
- `PUT /api/projects/:projectId/environments/:environmentId/domain` with `{ customDomain, confirmDns? }`.
- `GET /api/projects/:projectId/environments/:environmentId/certificates`.
- `GET /api/dns/records` and `POST /api/dns/records/check`.
