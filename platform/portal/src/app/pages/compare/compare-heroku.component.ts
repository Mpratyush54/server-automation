import { Component } from '@angular/core';
import { RouterModule } from '@angular/router';
import { SiteHeaderComponent } from '../../shared/site/site-header.component';
import { SiteFooterComponent } from '../../shared/site/site-footer.component';

/**
 * Heroku prices shown on /compare/heroku: maximum price per month, as listed
 * on Heroku's own pages when last checked. Re-check every cell against these
 * sources and change HEROKU_PRICES_CHECKED when you update them; never guess.
 *   https://www.heroku.com/pricing
 *   https://devcenter.heroku.com/articles/usage-and-billing (last updated 9 September 2026)
 *   https://devcenter.heroku.com/articles/eco-dyno-hours (last updated 18 December 2026)
 *   https://elements.heroku.com/addons/heroku-postgresql
 */
export const HEROKU_PRICES_CHECKED = '19 December 2026';

export const HEROKU_DYNOS = [
  { plan: 'Eco', price: '$5', note: '1,000 dyno hours a month shared by all your Eco dynos; personal accounts only; sleeps after 30 minutes without traffic' },
  { plan: 'Basic', price: '$7', note: '0.5 GB RAM, always on' },
  { plan: 'Standard-1X', price: '$25', note: '0.5 GB RAM' },
  { plan: 'Standard-2X', price: '$50', note: '1 GB RAM' },
  { plan: 'Performance-M', price: '$250', note: '2.5 GB RAM' },
];

export const HEROKU_POSTGRES = [
  { plan: 'Essential-0', price: '$5', note: '1 GB storage' },
  { plan: 'Essential-1', price: '$9', note: '10 GB storage' },
  { plan: 'Essential-2', price: '$20', note: '32 GB storage' },
  { plan: 'Standard-0', price: '$50', note: '64 GB storage, 4 GB RAM' },
];

/**
 * Heroku and Cairn side by side. The failover, monitoring and AI rows repeat
 * the homepage comparison table (landing-content.ts COMPARISON); keep them in step.
 */
export const HEROKU_VS_CAIRN = [
  { label: 'Where your apps run', heroku: 'On Heroku’s servers', cairn: 'On your own Ubuntu servers' },
  { label: 'How you pay', heroku: 'Per dyno and per add-on, prorated to the second', cairn: 'Per server: free for personal use, Enterprise from $9 per server per month billed annually, plus the cost of your own servers' },
  { label: 'Servers and OS updates', heroku: 'Run by Heroku, with automatic OS patching', cairn: 'Yours to run; platformctl installs, joins, upgrades, backs up and restores them' },
  { label: 'Deploys', heroku: 'From Git or Docker', cairn: 'From Git: Kubernetes files plus an image your CI builds, or builds from a Dockerfile or Buildpacks once an administrator turns them on' },
  { label: 'Databases', heroku: 'Heroku Postgres, billed per database plan', cairn: 'PostgreSQL, MongoDB and Redis for each environment, on your servers' },
  { label: 'Database failover across servers', heroku: 'Paid plans', cairn: 'Yes, with three servers' },
  { label: 'Metrics, logs and traces built in', heroku: 'Partial', cairn: 'Yes' },
  { label: 'A person approves risky AI assistant actions', heroku: 'Not documented', cairn: 'Yes' },
];

/** Public comparison page: Cairn as a self-hosted Heroku alternative. */
@Component({
  selector: 'app-compare-heroku',
  standalone: true,
  imports: [RouterModule, SiteHeaderComponent, SiteFooterComponent],
  template: `
    <app-site-header current=""></app-site-header>
    <main class="sp cp" id="main">
      <section class="sp-hero">
        <div class="sp-frame">
          <p class="cp-kicker">Heroku alternative</p>
          <h1 class="sp-display">Cairn vs Heroku</h1>
          <p class="sp-lede">
            Heroku runs your apps on its servers and charges for each dyno and add-on.
            Cairn is software you install on your own Ubuntu servers: deploy from Git and get databases, monitoring,
            encrypted backups and failover, priced per server instead of per app.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-glance">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-glance">At a glance</h2>
          <div class="cp-table-wrap" role="region" aria-labelledby="cp-glance" tabindex="0">
            <table class="cp-table">
              <thead>
                <tr><td class="cp-corner"></td><th scope="col">Heroku</th><th scope="col" class="cp-on">Cairn</th></tr>
              </thead>
              <tbody>
                @for (r of rows; track r.label) {
                  <tr><th scope="row">{{ r.label }}</th><td>{{ r.heroku }}</td><td class="cp-on">{{ r.cairn }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="sp-muted cp-note">
            The failover, monitoring and AI rows match the <a routerLink="/" fragment="compare-title">comparison on our homepage</a>, based on public docs, December 2026.
            “Partial” means some of it, or only with extra setup. “Not documented” means Heroku’s MCP docs describe no step where a person approves a risky action before it runs.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-prices">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-prices">Heroku prices</h2>
          <p class="sp-text">
            Maximum price per month, as listed by Heroku on {{ checked }}. Heroku prorates usage to the second, so a dyno that runs part of the month costs less.
          </p>
          <div class="cp-prices">
            <table class="cp-table cp-price-table">
              <caption>Dynos</caption>
              <thead><tr><th scope="col">Plan</th><th scope="col">Per month</th><th scope="col">Notes</th></tr></thead>
              <tbody>
                @for (d of dynos; track d.plan) {
                  <tr><th scope="row">{{ d.plan }}</th><td>{{ d.price }}</td><td>{{ d.note }}</td></tr>
                }
              </tbody>
            </table>
            <table class="cp-table cp-price-table">
              <caption>Heroku Postgres</caption>
              <thead><tr><th scope="col">Plan</th><th scope="col">Per month</th><th scope="col">Notes</th></tr></thead>
              <tbody>
                @for (p of postgres; track p.plan) {
                  <tr><th scope="row">{{ p.plan }}</th><td>{{ p.price }}</td><td>{{ p.note }}</td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="sp-muted cp-note">
            Sources: <a href="https://www.heroku.com/pricing" target="_blank" rel="noopener">Heroku pricing</a>,
            <a href="https://devcenter.heroku.com/articles/usage-and-billing" target="_blank" rel="noopener">Usage and billing</a>,
            <a href="https://devcenter.heroku.com/articles/eco-dyno-hours" target="_blank" rel="noopener">Eco dyno hours</a> and
            <a href="https://elements.heroku.com/addons/heroku-postgresql" target="_blank" rel="noopener">Heroku Postgres plans</a>.
          </p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-example">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-example">Example: five small apps and two databases</h2>
          <p class="sp-text">One web dyno per app and two small Postgres databases, with no workers or other add-ons.</p>
          <ul class="cp-cases">
            <li class="cp-case">
              <h3>Heroku, Basic dynos</h3>
              <p class="cp-total">$45 a month</p>
              <p>5 × Basic at $7, plus 2 × Essential-0 Postgres at $5.</p>
            </li>
            <li class="cp-case">
              <h3>Heroku, Standard-1X dynos</h3>
              <p class="cp-total">$135 a month</p>
              <p>5 × Standard-1X at $25, plus 2 × Essential-0 Postgres at $5.</p>
            </li>
            <li class="cp-case cp-case-on">
              <h3>Cairn Personal, one server</h3>
              <p class="cp-total">Free</p>
              <p>For personal, non-commercial use, plus the cost of your own server: at least 4 GB of memory and 40 GB of disk.</p>
            </li>
            <li class="cp-case cp-case-on">
              <h3>Cairn Enterprise, three servers with failover</h3>
              <p class="cp-total">From $27 a month</p>
              <p>3 servers at $9 per server per month, billed annually (from $324 a year), plus the cost of your own servers.</p>
            </li>
          </ul>
          <p class="sp-muted cp-note">How many apps fit on one server depends on what they use; size your servers for your own apps.</p>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-deploys">
        <div class="sp-frame cp-split">
          <h2 class="cp-h2" id="cp-deploys">Before you move: how deploys work</h2>
          <div class="cp-prose">
            <p class="sp-text">
              By default, Cairn deploys the Kubernetes files in a <code>k8s/</code> folder of your repository, using an image you have already built,
              for example with GitHub Actions or GitLab CI. See <a routerLink="/docs/getting-started/deploy-your-app">Deploy your app</a>.
            </p>
            <p class="sp-text">
              Building from source on push, closer to Heroku, is an opt-in feature a server administrator turns on.
              Cairn then uses the Dockerfile at the root of your repository, or Cloud Native Buildpacks when there is none, and no Kubernetes files are needed.
              See <a routerLink="/docs/guides/builds">Build and deploy from Git</a>.
            </p>
            <p class="sp-text">Either way, your app listens on port 8080 and its image runs as a non-root user.</p>
          </div>
        </div>
      </section>

      <section class="sp-section" aria-labelledby="cp-choose">
        <div class="sp-frame">
          <h2 class="cp-h2" id="cp-choose">Which to choose</h2>
          <div class="cp-choose">
            <div class="cp-choice">
              <h3>Choose Heroku when</h3>
              <ul class="sp-list">
                <li>You do not want to run, patch or pay for servers of your own.</li>
                <li>You want to push code and have it built with nothing to set up on your side.</li>
                <li>You run one or two small apps and a few dynos cost less than the servers you would need.</li>
              </ul>
            </div>
            <div class="cp-choice cp-choice-on">
              <h3>Choose Cairn when</h3>
              <ul class="sp-list">
                <li>Your apps and data must stay on servers you control.</li>
                <li>You run many apps and would rather pay per server than per app.</li>
                <li>You want database failover, metrics, logs, traces and encrypted backups with restore tests in one install.</li>
                <li>You want AI assistants to request changes that a person approves before they run.</li>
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
              <summary>Is Cairn a self-hosted Heroku alternative?</summary>
              <p>Yes. Cairn installs on your own Ubuntu servers and gives your team Git deploys, PostgreSQL, MongoDB and Redis databases, monitoring, encrypted backups and failover in one place. Unlike Heroku, you run the servers.</p>
            </details>
            <details>
              <summary>Can Cairn build my app when I push, like Heroku?</summary>
              <p>Yes, once a server administrator turns on source builds. Cairn builds from the Dockerfile at the root of your repository, or with Cloud Native Buildpacks when there is none. Without builds, Cairn deploys Kubernetes files from your repository using an image your CI builds.</p>
            </details>
            <details>
              <summary>What does Cairn cost compared with Heroku?</summary>
              <p>Cairn is free for personal use. Enterprise is from $9 per server per month, billed annually. You also pay for your own servers. Heroku charges per dyno and add-on: for example $7 a month for a Basic dyno and $5 a month for an Essential-0 Postgres database, as listed on {{ checked }}.</p>
            </details>
            <details>
              <summary>What servers does Cairn need?</summary>
              <p>Ubuntu 22.04 or later with at least 4 GB of memory and 40 GB of free disk; 8 GB and 80 GB are better for real use. One server is a complete install. Failover needs three servers.</p>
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
          <p class="sp-text"><b>Try it on one server.</b> Free for personal use; companies can evaluate Cairn for 60 days.</p>
          <div class="sp-actions">
            <a class="btn btn-primary" routerLink="/docs/getting-started/installation">Install on Ubuntu</a>
            <a class="btn" routerLink="/pricing">Pricing</a>
            <a class="btn" routerLink="/docs/guides/builds">Builds guide</a>
          </div>
        </div>
      </section>
    </main>
    <app-site-footer></app-site-footer>
  `,
  styleUrls: ['../account/site-page.css', './compare-heroku.component.css'],
})
export class CompareHerokuComponent {
  checked = HEROKU_PRICES_CHECKED;
  rows = HEROKU_VS_CAIRN;
  dynos = HEROKU_DYNOS;
  postgres = HEROKU_POSTGRES;
}
