import { Component } from '@angular/core';
import { RouterModule } from '@angular/router';
import { SiteHeaderComponent } from '../../shared/site/site-header.component';
import { SiteFooterComponent } from '../../shared/site/site-footer.component';

/**
 * Coolify facts shown on /compare/coolify, as stated on Coolify's own pages
 * when last checked. Re-check every cell against these sources and change
 * COOLIFY_FACTS_CHECKED when you update them; never guess.
 *   https://coolify.io/ and https://coolify.io/pricing
 *   https://coolify.io/docs/get-started/installation (hardware and operating systems)
 *   https://coolify.io/docs/core/infrastructure/scaling/multi-server-deployments
 *   https://coolify.io/docs/core/infrastructure/scaling/docker-swarm
 *   https://coolify.io/docs/databases/backups
 *   https://coolify.io/docs/mcp/security
 */
export const COOLIFY_FACTS_CHECKED = '20 December 2026';

/** Coolify and Cairn side by side. Cairn cells come from this site's docs. */
export const COOLIFY_VS_CAIRN = [
  { label: 'License', coolify: 'Open source; self-hosting is free, with every feature', cairn: 'Source-available; running it needs a license key, free for personal use' },
  { label: 'Price for a company', coolify: 'Self-hosted: free. Cloud, where Coolify runs the dashboard for you: $5 a month for 2 servers plus $3 per extra server, 20% less billed annually', cairn: 'Enterprise from $9 per server per month, billed annually' },
  { label: 'Smallest server', coolify: '2 CPU cores, 2 GB memory, 10 GB disk', cairn: '4 GB memory, 40 GB disk; 8 GB and 80 GB for real use' },
  { label: 'Operating systems', coolify: 'Linux: Debian, Ubuntu, the Red Hat family and others', cairn: 'Ubuntu 22.04 or later' },
  { label: 'How apps run', coolify: 'Docker containers on servers Coolify reaches over SSH', cairn: 'Kubernetes (k3s) with Argo CD, installed and upgraded by platformctl' },
  { label: 'Builds', coolify: 'Builds every commit with Nixpacks, Railpack, a Dockerfile or Docker Compose, or deploys a prebuilt image', cairn: 'Kubernetes files plus an image your CI builds, or builds from a Dockerfile or Buildpacks once an administrator turns them on' },
  { label: 'Databases', coolify: 'PostgreSQL, MySQL, MariaDB, MongoDB, Redis, KeyDB, Dragonfly, ClickHouse', cairn: 'PostgreSQL, MongoDB and Redis for each environment' },
  { label: 'Several servers', coolify: 'Runs a copy of an app on each added server; you put a load balancer in front. Not for apps with persistent storage. Docker Swarm support is deprecated', cairn: 'Three or five servers form one cluster with database standbys; tested by powering a server off under load' },
  { label: 'Backups', coolify: 'Scheduled database dumps to S3, SFTP, FTPS or WebDAV storage; its docs say to test a restore yourself', cairn: 'Encrypted nightly archives of databases, files and cluster state, with a restore test into a scratch database' },
  { label: 'Monitoring', coolify: 'Server, deployment and disk checks with notifications; log drains to an outside service', cairn: 'Metrics, logs and traces built in, plus error tracking and session replay' },
  { label: 'AI assistants (MCP)', coolify: 'Scoped API tokens; the AI client sends confirm=true for destructive actions, and Coolify advises setting your client to ask you first', cairn: 'Risky commands wait in Cairn until a person approves them; destructive ones need someone other than the token’s owner' },
];

/** Public comparison page: Cairn as an alternative to Coolify. */
@Component({
  selector: 'app-compare-coolify',
  standalone: true,
  imports: [RouterModule, SiteHeaderComponent, SiteFooterComponent],
  template: `
    <app-site-header current=""></app-site-header>
    <main class="sp cp" id="main">
      <section class="sp-hero">
        <div class="sp-frame">
          <p class="cp-kicker">Coolify alternative</p>
          <h1 class="sp-display">Cairn vs Coolify</h1>
          <p class="sp-lede">
            Coolify and Cairn both run your apps on your own servers. Coolify is open source, free to self-host and deploys
            Docker containers to any server it reaches over SSH. Cairn runs on Kubernetes and adds three-server database failover,
            built-in traces, encrypted backups with restore tests and AI actions a person approves, priced per server for companies.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-glance">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-glance">At a glance</h2>
          <div class="cp-table-wrap" role="region" aria-labelledby="cp-glance" tabindex="0">
            <table class="cp-table">
              <thead>
                <tr><td class="cp-corner"></td><th scope="col">Coolify</th><th scope="col" class="cp-on">Cairn</th></tr>
              </thead>
              <tbody>
                @for (r of rows; track r.label) {
                  <tr><th scope="row">{{ r.label }}</th><td>{{ r.coolify }}</td><td class="cp-on">{{ r.cairn }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="sp-muted cp-note">
            Coolify cells as stated on Coolify’s own pages on {{ checked }}:
            <a href="https://coolify.io/pricing" target="_blank" rel="noopener">pricing</a>,
            <a href="https://coolify.io/docs/get-started/installation" target="_blank" rel="noopener">installation</a>,
            <a href="https://coolify.io/docs/core/infrastructure/scaling/multi-server-deployments" target="_blank" rel="noopener">multi-server deployments</a>,
            <a href="https://coolify.io/docs/databases/backups" target="_blank" rel="noopener">backups</a> and
            <a href="https://coolify.io/docs/mcp/security" target="_blank" rel="noopener">MCP security</a>.
            Cairn cells link to our docs below. <a href="https://github.com/Mpratyush54/server-automation/issues" target="_blank" rel="noopener">Tell us if something changed</a>.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-example">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-example">Example: a company on three servers</h2>
          <p class="sp-text">Software cost only. With either tool you also pay for your own servers.</p>
          <ul class="cp-cases">
            <li class="cp-case">
              <h3>Coolify, self-hosted</h3>
              <p class="cp-total">Free</p>
              <p>Every feature, with community support.</p>
            </li>
            <li class="cp-case">
              <h3>Coolify Cloud</h3>
              <p class="cp-total">$8 a month</p>
              <p>$5 for the first 2 servers plus $3 for the third, billed monthly; 20% less billed annually.</p>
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
          <p class="sp-muted cp-note">Coolify costs a company less. What Cairn charges for is the failover, monitoring, backup and approval rows in the table above.</p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-servers">
        <div class="sp-frame cp-split">
          <h2 class="cp-h2" id="cp-servers">When one server goes down</h2>
          <div class="cp-prose">
            <p class="sp-text">
              Coolify can deploy the same app to several servers, each running its own copy, and you add a load balancer in front.
              Its docs say it does not allow this for an app with persistent storage, and that Docker Swarm support is deprecated and will be removed in Coolify v5.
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
              <h3>Choose Coolify when</h3>
              <ul class="sp-list">
                <li>You want to self-host for free as a company, with no license key.</li>
                <li>One small server is enough, or you run Debian or a Red Hat family Linux.</li>
                <li>You need MySQL, MariaDB, ClickHouse or one of Coolify’s 360+ one-click services.</li>
                <li>You want every commit built with Nixpacks or Docker Compose without setting up builds.</li>
              </ul>
            </div>
            <div class="cp-choice cp-choice-on">
              <h3>Choose Cairn when</h3>
              <ul class="sp-list">
                <li>Your apps and databases must keep running when a server goes down.</li>
                <li>You want metrics, logs, traces, error tracking and encrypted backups with restore tests in one install.</li>
                <li>You want AI assistants to request risky changes that a person approves before they run.</li>
                <li>You are happy with Kubernetes underneath, installed and upgraded for you.</li>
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
              <summary>Is Cairn a Coolify alternative?</summary>
              <p>Yes. Both deploy apps and databases to your own servers from Git. Cairn runs on Kubernetes and adds three-server database failover, built-in traces, encrypted backups with restore tests and AI actions a person approves. Coolify is open source and free to self-host.</p>
            </details>
            <details>
              <summary>Is Coolify free for companies?</summary>
              <p>Yes. Coolify’s pricing page says self-hosting is free forever with no feature limits; Coolify Cloud is $5 a month for 2 servers plus $3 per extra server, as listed on {{ checked }}. Cairn is free for personal use, and companies pay from $9 per server per month, billed annually.</p>
            </details>
            <details>
              <summary>Can Coolify fail over between servers?</summary>
              <p>Coolify can run a copy of an app on each of several servers behind a load balancer you add, but not for apps with persistent storage, and its Docker Swarm support is deprecated. Cairn joins three or five servers into one cluster with database standbys.</p>
            </details>
            <details>
              <summary>Which needs a bigger server?</summary>
              <p>Cairn. Coolify asks for 2 CPU cores, 2 GB of memory and 10 GB of disk. Cairn needs at least 4 GB of memory and 40 GB of disk, and 8 GB and 80 GB are better for real use, because it also runs Kubernetes, the databases and the monitoring stack.</p>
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
          <p class="sp-text"><b>Try it on one server.</b> Free for personal use; companies can evaluate Cairn for 60 days. Also see <a routerLink="/compare/heroku">Cairn vs Heroku</a> and <a routerLink="/compare/dokku">Cairn vs Dokku</a>.</p>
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
export class CompareCoolifyComponent {
  checked = COOLIFY_FACTS_CHECKED;
  rows = COOLIFY_VS_CAIRN;
}
