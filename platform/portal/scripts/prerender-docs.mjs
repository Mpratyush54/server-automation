import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { JSDOM } from 'jsdom';
import { prepareDocsHtml } from '../src/app/pages/docs/docs-html.mjs';
import { sanitizeDocsHtml } from '../src/app/pages/docs/docs-sanitize.mjs';
import { docDescription, docHeading } from '../src/app/pages/docs/docs-meta.mjs';
import { applyHead, escapeHtml as escape, ORGANIZATION, origin, PUBLIC_PAGES } from './prerender-head.mjs';

export { docDescription, docHeading };

const portal = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Last-changed date (YYYY-MM-DD) of each docs page, keyed by sitemap URL. Taken
 * from the last commit that touched docs/<file>; where git history is missing
 * or shallow (the Docker build, CI checkouts), from the committed sitemap,
 * which `--sitemap-only` regenerates with full history.
 */
async function docDates(files) {
  const dates = new Map();
  try {
    if (execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'false') {
      const log = execFileSync('git', ['log', '--format=%x00%cs', '--name-only', '--', 'docs'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      const wanted = new Set(files.map(file => `docs/${file}`));
      for (const commit of log.split('\0').slice(1)) {
        const [date, ...names] = commit.trim().split('\n');
        for (const name of names) {
          const url = origin + pathFor(name.slice(5));
          if (wanted.has(name) && !dates.has(url)) dates.set(url, date);
        }
      }
      if (dates.size) return dates;
    }
  } catch { /* No git here: use the committed sitemap. */ }
  try {
    const committed = await readFile(join(portal, 'public/sitemap.xml'), 'utf8');
    for (const [, loc, date] of committed.matchAll(/<loc>([^<]+)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/g)) dates.set(loc, date);
  } catch { /* No sitemap yet. */ }
  return dates;
}

async function markdownFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await markdownFiles(join(directory, entry.name), `${path}/`));
    else if (entry.name.endsWith('.md')) files.push(path);
  }
  return files.sort();
}

const pathFor = file => file === 'index.md' ? '/docs' : `/docs/${file.slice(0, -3)}`;

export async function prerenderDocs({ docsDir = join(portal, 'public/docs'), outputDir = join(portal, 'dist/portal/browser'), sitemapOnly = false } = {}) {
  const files = await markdownFiles(docsDir);
  const pages = files.map(file => origin + pathFor(file));
  const dates = await docDates(files);
  if (!sitemapOnly) {
    const shell = await readFile(join(outputDir, 'index.html'), 'utf8');
    const { window } = new JSDOM('');
    const docs = [];
    for (const file of files) {
      const markdown = await readFile(join(docsDir, file), 'utf8');
      docs.push({ file, path: pathFor(file), markdown, heading: docHeading(markdown) });
    }
    const byPath = new Map(docs.map(doc => [doc.path, doc]));
    const headingCount = new Map();
    for (const doc of docs) headingCount.set(doc.heading, (headingCount.get(doc.heading) ?? 0) + 1);
    const seenDescriptions = new Set();
    for (const doc of docs) {
      // Titles and descriptions must be unique per page for search results.
      const section = doc.path.split('/').slice(2, -1).join(' / ');
      const name = headingCount.get(doc.heading) > 1 && section ? `${doc.heading} (${section})` : doc.heading;
      const title = `${name} | Cairn Docs`;
      let description = docDescription(doc.markdown) || `${name}, in the Cairn documentation.`;
      if (seenDescriptions.has(description)) description = `${name}: ${description}`;
      seenDescriptions.add(description);

      // Cairn > Documentation > each parent page that exists > this page.
      const trail = [{ name: 'Cairn', path: '/' }, { name: 'Documentation', path: '/docs' }];
      const segments = doc.path.split('/').slice(2);
      for (let index = 1; index < segments.length; index++) {
        const parent = byPath.get(`/docs/${segments.slice(0, index).join('/')}`);
        if (parent) trail.push({ name: parent.heading, path: parent.path });
      }
      if (doc.path !== '/docs') trail.push({ name: doc.heading, path: doc.path });
      const jsonLd = [
        {
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: trail.map((item, index) => ({ '@type': 'ListItem', position: index + 1, name: item.name, item: origin + item.path })),
        },
        {
          '@context': 'https://schema.org',
          '@type': 'TechArticle',
          headline: doc.heading,
          description,
          url: origin + doc.path,
          ...(dates.has(origin + doc.path) ? { dateModified: dates.get(origin + doc.path) } : {}),
          isPartOf: { '@type': 'WebSite', '@id': `${origin}/#website`, name: 'Cairn', url: `${origin}/` },
          author: { '@type': 'Organization', '@id': ORGANIZATION['@id'], name: ORGANIZATION.name, url: ORGANIZATION.url },
          publisher: ORGANIZATION,
        },
      ];

      // Same sanitizer as the SPA: this HTML is served before Angular boots.
      const article = sanitizeDocsHtml(prepareDocsHtml(await marked.parse(doc.markdown), `/docs/${doc.file}`, origin), window);
      const breadcrumbs = trail.slice(0, -1).map(item => `<a href="${escape(item.path)}">${escape(item.name)}</a>`).join(' / ');
      // This content is sent to every client. Angular replaces app-root with its
      // interactive view on startup; the document remains readable without JS.
      const content = `<style>
      .docs-static{max-width:72ch;margin:0 auto;padding:32px 16px;color:rgb(var(--fg));font-size:16px;line-height:1.65;overflow-wrap:anywhere}
      .docs-static a{color:rgb(var(--accent-text))}.docs-static h1{font-size:2rem;line-height:1.2}
      .docs-static h2{margin-top:2em;font-size:1.375rem}.docs-static h3{font-size:1.125rem}.docs-static pre{overflow:auto;padding:14px 16px;background:rgb(var(--surface));border:1px solid rgb(var(--line));border-radius:10px}
      .docs-static table{display:block;overflow:auto;border-collapse:collapse}.docs-static td,.docs-static th{padding:8px 12px;border-bottom:1px solid rgb(var(--line))}
      .docs-static img{max-width:100%}
    </style><main class="docs-static"><nav aria-label="Breadcrumb">${breadcrumbs}</nav><article>${article}</article></main>`;
      const document = applyHead(shell, { title, description, path: doc.path, type: 'article', jsonLd })
        .replace(/<app-root><\/app-root>/, () => `<app-root>${content}</app-root>`);
      const output = join(outputDir, 'prerender', doc.path, 'index.html');
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, document);
    }
  }
  // List the canonical HTML pages, omitting raw Markdown duplicates. Docs
  // pages carry the date their source last changed in git; no date is made up
  // for the others. Regenerate whenever the docs change.
  const entry = url => dates.has(url)
    ? `  <url><loc>${escape(url)}</loc><lastmod>${dates.get(url)}</lastmod></url>`
    : `  <url><loc>${escape(url)}</loc></url>`;
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...PUBLIC_PAGES.map(path => origin + path), ...pages].map(entry).join('\n')}\n</urlset>\n`;
  await writeFile(join(outputDir, 'sitemap.xml'), sitemap);
  return pages;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sitemapOnly = process.argv.includes('--sitemap-only');
  const pages = await prerenderDocs(sitemapOnly ? { sitemapOnly, outputDir: join(portal, 'public') } : {});
  console.log(`Generated ${pages.length} documentation ${sitemapOnly ? 'sitemap entries' : 'HTML pages and sitemap entries'}.`);
}
