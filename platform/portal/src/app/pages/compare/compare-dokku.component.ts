import { Component } from '@angular/core';
import { RouterModule } from '@angular/router';
import { SiteHeaderComponent } from '../../shared/site/site-header.component';
import { SiteFooterComponent } from '../../shared/site/site-footer.component';

/**
 * Dokku facts shown on /compare/dokku, as stated on Dokku's own pages
 * when last checked. Re-check every cell against these sources and change
 * DOKKU_FACTS_CHECKED when you update them; never guess.
 *   https://dokku.com/ and https://github.com/dokku/dokku (MIT License)
 *   https://pro.dokku.com/ (Dokku Pro price and license)
 *   https://dokku.com/docs/getting-started/installation/ (memory and operating systems)
 *   https://dokku.com/docs/deployment/builders/builder-management/
 *   https://dokku.com/docs/deployment/schedulers/k3s/ (several servers)
 *   https://dokku.com/docs/community/plugins/ (official datastore plugins)
 *   https://github.com/dokku/dokku-postgres (backups)
 */
export const DOKKU_FACTS_CHECKED = '21 December 2026';

/** Dokku and Cairn side by side. Cairn cells come from this site's docs. */
export const DOKKU_VS_CAIRN = [
  { label: 'License', dokku: 'Open source (MIT License); free, with an optional paid Dokku Pro add-on', cairn: 'Source-available; running it needs a license key, free for personal use' },
  { label: 'Price for a company', dokku: 'Free. Dokku Pro adds a web UI and a JSON API for $849 paid once (an early-bird price), covering one production and two pre-production servers', cairn: 'Enterprise from $9 per server per month, billed annually' },
  { label: 'Smallest server', dokku: '1 GB memory with the default Docker scheduler; 2 GB on every node with the k3s scheduler', cairn: '4 GB memory, 40 GB disk; 8 GB and 80 GB for real use' },
  { label: 'Operating systems', dokku: 'Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13, on AMD64 or arm64', cairn: 'Ubuntu 22.04 or later' },
  { label: 'How apps run', dokku: 'Docker containers on one host by default; a k3s (Kubernetes) scheduler can be chosen per app', cairn: 'Kubernetes (k3s) with Argo CD, installed and upgraded by platformctl' },
  { label: 'Builds', dokku: 'git push, built with Heroku buildpacks, Cloud Native Buildpacks or a Dockerfile, picked automatically', cairn: 'Kubernetes files plus an image your CI builds, or builds from a Dockerfile or Buildpacks once an administrator turns them on' },
  { label: 'Databases', dokku: 'Official plugins for PostgreSQL, MySQL, MariaDB, MongoDB, Redis, ClickHouse and more', cairn: 'PostgreSQL, MongoDB and Redis for each environment' },
  { label: 'Several servers', dokku: 'With the k3s scheduler you add worker nodes, and extra server nodes keep the cluster state redundant. It needs a Docker registry, and only the first server takes git pushes. The Postgres plugin docs describe no replication or failover', cairn: 'Three or five servers form one cluster with database standbys; tested by powering a server off under load' },
  { label: 'Backups', dokku: 'Postgres plugin: scheduled backups to S3, encrypted with a passphrase or GPG key; scheduled backups do not run on a host that only uses k3s', cairn: 'Encrypted nightly archives of databases, files and cluster state, with a restore test into a scratch database' },
];

/** Public comparison page: Cairn as an alternative to Dokku. */
@Component({
  selector: 'app-compare-dokku',
  standalone: true,
  imports: [RouterModule, SiteHeaderComponent, SiteFooterComponent],
  template: `
    <app-site-header current=""></app-site-header>
    <main class="sp cp" id="main">
      <section class="sp-hero">
        <div class="sp-frame">
          <p class="cp-kicker">Dokku alternative</p>
          <h1 class="sp-display">Cairn vs Dokku</h1>
          <p class="sp-lede">
            Dokku and Cairn both run your apps on your own servers. Dokku is open source and free, and turns one server into a
            small Heroku: you git push and it builds with buildpacks or a Dockerfile. Cairn runs on Kubernetes and adds three-server
            database failover, built-in traces, encrypted backups with restore tests and AI actions a person approves, priced per server for companies.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-glance">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-glance">At a glance</h2>
          <div class="cp-table-wrap" role="region" aria-labelledby="cp-glance" tabindex="0">
            <table class="cp-table">
              <thead>
                <tr><td class="cp-corner"></td><th scope="col">Dokku</th><th scope="col" class="cp-on">Cairn</th></tr>
              </thead>
              <tbody>
                @for (r of rows; track r.label) {
                  <tr><th scope="row">{{ r.label }}</th><td>{{ r.dokku }}</td><td class="cp-on">{{ r.cairn }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="sp-muted cp-note">
            Dokku cells as stated on Dokku’s own pages on {{ checked }}:
            <a href="https://pro.dokku.com/" target="_blank" rel="noopener">Dokku Pro</a>,
            <a href="https://dokku.com/docs/getting-started/installation/" target="_blank" rel="noopener">installation</a>,
            <a href="https://dokku.com/docs/deployment/builders/builder-management/" target="_blank" rel="noopener">builders</a>,
            <a href="https://dokku.com/docs/deployment/schedulers/k3s/" target="_blank" rel="noopener">k3s scheduler</a>,
            <a href="https://dokku.com/docs/community/plugins/" target="_blank" rel="noopener">plugins</a> and
            <a href="https://github.com/dokku/dokku-postgres" target="_blank" rel="noopener">Postgres plugin</a>.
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
              <h3>Dokku</h3>
              <p class="cp-total">Free</p>
              <p>Open source under the MIT License, managed from the command line.</p>
            </li>
            <li class="cp-case">
              <h3>Dokku Pro</h3>
              <p class="cp-total">$849 once</p>
              <p>Adds a web UI and JSON API. Covers one production and two pre-production servers, with free upgrades; more servers by quote.</p>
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
          <p class="sp-muted cp-note">Dokku costs a company less. What Cairn charges for is the failover, monitoring, backup and approval features described on this page.</p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-servers">
        <div class="sp-frame cp-split">
          <h2 class="cp-h2" id="cp-servers">When one server goes down</h2>
          <div class="cp-prose">
            <p class="sp-text">
              Dokku’s homepage describes it as your own single-host Heroku. For several servers, its k3s scheduler builds a Kubernetes cluster:
              worker nodes run apps, and extra server nodes keep the cluster state redundant. Its docs say the first server is the only git push target
              and must be backed up and restorable, or deployments stop working. The Postgres plugin docs do not describe replication or failover.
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
              <h3>Choose Dokku when</h3>
              <ul class="sp-list">
                <li>You want a free, open source tool for a company, with no license key.</li>
                <li>One small server is enough, or you run Debian or arm64.</li>
                <li>You want Heroku-style git push builds without setting anything up.</li>
                <li>You need MySQL, MariaDB, ClickHouse or another of Dokku’s official datastore plugins.</li>
              </ul>
            </div>
            <div class="cp-choice cp-choice-on">
              <h3>Choose Cairn when</h3>
              <ul class="sp-list">
                <li>Your apps and databases must keep running when a server goes down.</li>
                <li>You want metrics, logs, traces, error tracking and encrypted backups with restore tests in one install.</li>
                <li>You want AI assistants to request risky changes that a person approves before they run.</li>
                <li>You want a web portal for your team, with Kubernetes underneath installed and upgraded for you.</li>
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
              <summary>Is Cairn a Dokku alternative?</summary>
              <p>Yes. Both deploy apps and databases to your own servers. Cairn runs on Kubernetes and adds three-server database failover, built-in traces, encrypted backups with restore tests and AI actions a person approves. Dokku is open source and free.</p>
            </details>
            <details>
              <summary>Is Dokku free for companies?</summary>
              <p>Yes. Dokku is open source under the MIT License. Dokku Pro, an optional add-on with a web UI and JSON API, was $849 paid once on {{ checked }}. Cairn is free for personal use, and companies pay from $9 per server per month, billed annually.</p>
            </details>
            <details>
              <summary>Can Dokku run on several servers?</summary>
              <p>Yes, with its k3s scheduler, which adds worker and server nodes to a Kubernetes cluster. It needs a Docker registry, and only the first server takes git pushes. Dokku’s Postgres plugin docs describe no replication or failover. Cairn joins three or five servers into one cluster with database standbys.</p>
            </details>
            <details>
              <summary>Which needs a bigger server?</summary>
              <p>Cairn. Dokku asks for 1 GB of memory with its default Docker scheduler, or 2 GB per node with k3s. Cairn needs at least 4 GB of memory and 40 GB of disk, and 8 GB and 80 GB are better for real use, because it also runs the databases and the monitoring stack.</p>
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
          <p class="sp-text"><b>Try it on one server.</b> Free for personal use; companies can evaluate Cairn for 60 days. Also see <a routerLink="/compare/coolify">Cairn vs Coolify</a>, <a routerLink="/compare/dokploy">Cairn vs Dokploy</a> and <a routerLink="/compare/heroku">Cairn vs Heroku</a>.</p>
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
export class CompareDokkuComponent {
  checked = DOKKU_FACTS_CHECKED;
  rows = DOKKU_VS_CAIRN;
}
