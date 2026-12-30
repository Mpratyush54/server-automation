import { Component } from '@angular/core';
import { RouterModule } from '@angular/router';
import { SiteHeaderComponent } from '../../shared/site/site-header.component';
import { SiteFooterComponent } from '../../shared/site/site-footer.component';

/**
 * Dokploy facts shown on /compare/dokploy, as stated on Dokploy's own pages
 * when last checked. Re-check every cell against these sources and change
 * DOKPLOY_FACTS_CHECKED when you update them; never guess.
 *   https://dokploy.com/ and https://dokploy.com/pricing (all three tabs)
 *   https://docs.dokploy.com/docs/core/installation (memory, disk, operating systems)
 *   https://docs.dokploy.com/docs/core/cluster (Docker Swarm nodes, registry)
 *   https://docs.dokploy.com/docs/core/applications/high-availability
 *   https://docs.dokploy.com/docs/core/databases and /databases/backups
 *   https://docs.dokploy.com/docs/core/monitoring and /logs-and-metrics
 *   https://docs.dokploy.com/docs/core/mcp
 */
export const DOKPLOY_FACTS_CHECKED = '28 December 2026';

/** Dokploy and Cairn side by side. Cairn cells come from this site's docs. */
export const DOKPLOY_VS_CAIRN = [
  { label: 'License', dokploy: 'Open source (Apache 2.0); self-hosting is free, with unlimited servers and users', cairn: 'Source-available; running it needs a license key, free for personal use' },
  { label: 'Price for a company', dokploy: 'Self-hosted: free; Enterprise by quote, priced on users and instances. Dokploy Connect, where Dokploy runs the dashboard and you bring servers: $15 a month for 3 servers, then $4.50 per extra server, 20% less billed yearly. Dokploy Cloud, server included: from $19.99 a month', cairn: 'Enterprise from $9 per server per month, billed annually' },
  { label: 'Smallest server', dokploy: '2 GB memory and 30 GB disk to build and run a few apps; 1 GB with swap and 20 GB if it only runs prebuilt images; 4 GB and 50 GB or more for production', cairn: '4 GB memory, 40 GB disk; 8 GB and 80 GB for real use' },
  { label: 'Operating systems', dokploy: 'Linux where Docker’s install script works: Ubuntu LTS, Debian 12 or 13, Raspberry Pi OS, Fedora, CentOS Stream, RHEL, Rocky, AlmaLinux, Oracle Linux', cairn: 'Ubuntu 22.04 or later' },
  { label: 'How apps run', dokploy: 'Docker containers and Docker Swarm services, with Traefik in front', cairn: 'Kubernetes (k3s) with Argo CD, installed and upgraded by platformctl' },
  { label: 'Builds', dokploy: 'From Git with Nixpacks, Railpack, Buildpacks, a Dockerfile or as static files; Docker Compose and one-click templates', cairn: 'Kubernetes files plus an image your CI builds, or builds from a Dockerfile or Buildpacks once an administrator turns them on' },
  { label: 'Databases', dokploy: 'PostgreSQL, MySQL, MariaDB, MongoDB, Redis, libSQL', cairn: 'PostgreSQL, MongoDB and Redis for each environment' },
  { label: 'Several servers', dokploy: 'Add remote servers, or join servers into a Docker Swarm cluster (a Docker registry is required). High availability runs a stateless app as 2 or more replicas; it does not cover the manager node or a database on a single node', cairn: 'Three or five servers form one cluster with database standbys; tested by powering a server off under load' },
  { label: 'Backups', dokploy: 'Scheduled database backups to S3 for PostgreSQL, MySQL, MariaDB, MongoDB and libSQL (not Redis), encrypted when the destination has encryption on', cairn: 'Encrypted nightly archives of databases, files and cluster state, with a restore test into a scratch database' },
  { label: 'Monitoring', dokploy: 'CPU, memory, disk and network for servers and containers; logs and metrics can be shipped to Loki, Datadog and other providers', cairn: 'Metrics, logs and traces built in, plus error tracking and session replay' },
  { label: 'AI assistants (MCP)', dokploy: 'Built-in MCP server: the assistant acts with your permissions in one organization, cannot delete services or projects, and sees secret values redacted', cairn: 'Risky commands wait in Cairn until a person approves them; destructive ones need someone other than the token’s owner' },
];

/** Public comparison page: Cairn as an alternative to Dokploy. */
@Component({
  selector: 'app-compare-dokploy',
  standalone: true,
  imports: [RouterModule, SiteHeaderComponent, SiteFooterComponent],
  template: `
    <app-site-header current=""></app-site-header>
    <main class="sp cp" id="main">
      <section class="sp-hero">
        <div class="sp-frame">
          <p class="cp-kicker">Dokploy alternative</p>
          <h1 class="sp-display">Cairn vs Dokploy</h1>
          <p class="sp-lede">
            Dokploy and Cairn both run your apps on your own servers. Dokploy is open source and free to self-host, builds from Git
            on Docker and Docker Swarm, and also sells a hosted dashboard. Cairn runs on Kubernetes and adds three-server database
            failover, built-in traces, encrypted backups with restore tests and AI actions a person approves, priced per server for companies.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-glance">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-glance">At a glance</h2>
          <div class="cp-table-wrap" role="region" aria-labelledby="cp-glance" tabindex="0">
            <table class="cp-table">
              <thead>
                <tr><td class="cp-corner"></td><th scope="col">Dokploy</th><th scope="col" class="cp-on">Cairn</th></tr>
              </thead>
              <tbody>
                @for (r of rows; track r.label) {
                  <tr><th scope="row">{{ r.label }}</th><td>{{ r.dokploy }}</td><td class="cp-on">{{ r.cairn }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="sp-muted cp-note">
            Dokploy cells as stated on Dokploy’s own pages on {{ checked }}:
            <a href="https://dokploy.com/pricing" target="_blank" rel="noopener">pricing</a>,
            <a href="https://docs.dokploy.com/docs/core/installation" target="_blank" rel="noopener">installation</a>,
            <a href="https://docs.dokploy.com/docs/core/cluster" target="_blank" rel="noopener">cluster</a>,
            <a href="https://docs.dokploy.com/docs/core/applications/high-availability" target="_blank" rel="noopener">high availability</a>,
            <a href="https://docs.dokploy.com/docs/core/databases/backups" target="_blank" rel="noopener">database backups</a>,
            <a href="https://docs.dokploy.com/docs/core/monitoring" target="_blank" rel="noopener">monitoring</a> and
            <a href="https://docs.dokploy.com/docs/core/mcp" target="_blank" rel="noopener">MCP server</a>.
            Cairn cells link to our docs below. <a href="https://github.com/Mpratyush54/server-automation/issues" target="_blank" rel="noopener">Tell us if something changed</a>.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-example">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-example">Example: a company on three servers</h2>
          <p class="sp-text">Software cost only. With each option below you also pay for your own servers.</p>
          <ul class="cp-cases">
            <li class="cp-case">
              <h3>Dokploy self-hosted</h3>
              <p class="cp-total">Free</p>
              <p>Open source under the Apache 2.0 license, with unlimited servers and users and community support on Discord.</p>
            </li>
            <li class="cp-case">
              <h3>Dokploy Connect Startup</h3>
              <p class="cp-total">$15 a month</p>
              <p>Dokploy hosts and updates the dashboard; 3 servers included, then $4.50 per extra server. Email and chat support.</p>
            </li>
            <li class="cp-case cp-case-on">
              <h3>Cairn Personal</h3>
              <p class="cp-total">Free</p>
              <p>For personal, non-commercial use, up to 3 servers per install. Companies may evaluate it for 60 days.</p>
            </li>
            <li class="cp-case cp-case-on">
              <h3>Cairn Enterprise</h3>
              <p class="cp-total">From $27 a month</p>
              <p>3 servers at $9 per server per month, billed annually (from $324 a year), with support included.</p>
            </li>
          </ul>
          <p class="sp-muted cp-note">Dokploy costs a company less. What Cairn charges for is the failover, monitoring, backup and approval features described on this page.</p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-servers">
        <div class="sp-frame cp-split">
          <h2 class="cp-h2" id="cp-servers">When one server goes down</h2>
          <div class="cp-prose">
            <p class="sp-text">
              Dokploy’s high availability runs a stateless app as two or more replicas across a Docker Swarm cluster, so the app keeps
              answering when a container or a worker node fails. Its docs say it does not cover the manager node, where Traefik receives
              all traffic, and that it covers the app only: if the app’s database runs on a single node and that node goes down, requests to the database fail.
            </p>
            <p class="sp-text">
              Cairn joins three or five servers into one cluster. The portal, the API and your apps keep working when one server fails,
              and PostgreSQL, MongoDB and Redis keep standby copies on the other servers. We test it by powering a server off while requests keep coming.
              See <a routerLink="/docs/operations/ha">High availability</a>.
            </p>
          </div>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-choose">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-choose">Which to choose</h2>
          <div class="cp-choose">
            <div class="cp-choice">
              <h3>Choose Dokploy when</h3>
              <ul class="sp-list">
                <li>You want a free, open source tool for a company, with no license key and no server limit.</li>
                <li>You deploy Docker Compose files or want one-click templates for open source apps.</li>
                <li>You would rather have the dashboard hosted for you, or a server included.</li>
                <li>You need MySQL, MariaDB or libSQL, or want to start on a 2 GB server.</li>
              </ul>
            </div>
            <div class="cp-choice cp-choice-on">
              <h3>Choose Cairn when</h3>
              <ul class="sp-list">
                <li>Your databases, not only your apps, must keep running when a server goes down.</li>
                <li>You want metrics, logs, traces, error tracking and encrypted backups with restore tests in one install.</li>
                <li>You want AI assistants to request risky changes that a person approves before they run.</li>
                <li>You want Kubernetes underneath, installed and upgraded for you.</li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-faq">
        <div class="sp-frame cp-split">
          <h2 class="cp-h2" id="cp-faq">Questions</h2>
          <div class="cp-faq">
            <details>
              <summary>Is Cairn a Dokploy alternative?</summary>
              <p>Yes. Both deploy apps and databases to your own servers. Cairn runs on Kubernetes and adds three-server database failover, built-in traces, encrypted backups with restore tests and AI actions a person approves. Dokploy is open source and free to self-host.</p>
            </details>
            <details>
              <summary>Is Dokploy free for companies?</summary>
              <p>Yes, self-hosted. Dokploy is open source under the Apache 2.0 license, with unlimited servers and users. On {{ checked }} its hosted dashboard, Dokploy Connect, was $15 a month for 3 servers, and Enterprise was priced by quote. Cairn is free for personal use, and companies pay from $9 per server per month, billed annually.</p>
            </details>
            <details>
              <summary>Does Dokploy keep a database running when a server fails?</summary>
              <p>Dokploy’s high availability docs cover stateless apps only: they say a database on a single node stops answering when that node goes down, and the manager node is not covered. Cairn joins three or five servers into one cluster with standby copies of PostgreSQL, MongoDB and Redis.</p>
            </details>
            <details>
              <summary>Which needs a bigger server?</summary>
              <p>Cairn. Dokploy asks for 2 GB of memory and 30 GB of disk to build and run a few apps. Cairn needs at least 4 GB of memory and 40 GB of disk, and 8 GB and 80 GB are better for real use, because it also runs the databases and the monitoring stack.</p>
            </details>
            <details>
              <summary>Is Cairn open source?</summary>
              <p>No. Cairn is source-available: the source is public on GitHub, but running it needs a license key, which is free for personal use.</p>
            </details>
          </div>
        </div>
      </section>

      <section class="sp-section">
        <div class="sp-frame cp-end">
          <p class="sp-text"><b>Try it on one server.</b> Free for personal use; companies can evaluate Cairn for 60 days. Also see <a routerLink="/compare/coolify">Cairn vs Coolify</a>, <a routerLink="/compare/dokku">Cairn vs Dokku</a> and <a routerLink="/compare/heroku">Cairn vs Heroku</a>.</p>
          <div class="sp-actions">
            <a class="btn btn-primary" routerLink="/docs/getting-started/installation">Install on Ubuntu</a>
            <a class="btn" routerLink="/pricing">Pricing</a>
            <a class="btn" routerLink="/docs/operations/ha">High availability</a>
          </div>
        </div>
      </section>
    </main>
    <app-site-footer></app-site-footer>
  `,
  styleUrls: ['../account/site-page.css', './compare-heroku.component.css'],
})
export class CompareDokployComponent {
  checked = DOKPLOY_FACTS_CHECKED;
  rows = DOKPLOY_VS_CAIRN;
}
