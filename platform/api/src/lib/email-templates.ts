/**
 * Plain-text + simple HTML e-mail templates. Every value is escaped in the HTML part; no
 * template ever includes a password, token or secret, only links to the portal.
 */

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** One line, no CR/LF (header injection), capped. */
export function subjectLine(s: string, max = 200): string {
  const one = String(s).replace(/[\r\n]+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function safeLink(url: string | null | undefined): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

interface Layout {
  title: string;
  intro: string;
  facts?: { label: string; value: string }[];
  detail?: string | null;
  link?: { url: string | null | undefined; label: string };
  footer?: string;
}

function render(subject: string, l: Layout): RenderedEmail {
  const link = l.link ? safeLink(l.link.url) : null;
  const facts = (l.facts || []).filter((f) => f.value);
  const footer = l.footer || 'Sent by Cairn. Change which e-mails you get in your profile.';

  const text = [
    l.title,
    '',
    l.intro,
    ...(facts.length ? ['', ...facts.map((f) => `${f.label}: ${f.value}`)] : []),
    ...(l.detail ? ['', l.detail] : []),
    ...(link ? ['', `${l.link!.label}: ${link}`] : []),
    '',
    '--',
    footer,
  ].join('\n');

  const rows = facts
    .map((f) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7280">${escapeHtml(f.label)}</td><td style="padding:4px 0">${escapeHtml(f.value)}</td></tr>`)
    .join('');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px">
<h1 style="font-size:18px;margin:0 0 12px">${escapeHtml(l.title)}</h1>
<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(l.intro)}</p>
${rows ? `<table style="border-collapse:collapse;font-size:14px;margin:0 0 16px">${rows}</table>` : ''}
${l.detail ? `<pre style="white-space:pre-wrap;background:#f3f4f6;border-radius:6px;padding:12px;font-size:13px;margin:0 0 16px">${escapeHtml(l.detail)}</pre>` : ''}
${link ? `<p style="margin:0 0 16px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#111827;color:#ffffff;padding:10px 16px;border-radius:6px;text-decoration:none">${escapeHtml(l.link!.label)}</a></p>` : ''}
<p style="margin:16px 0 0;font-size:12px;color:#6b7280">${escapeHtml(footer)}</p>
</div></body></html>`;

  return { subject: subjectLine(subject), text, html };
}

export function testEmail(p: { to: string; portalUrl?: string | null }): RenderedEmail {
  return render('Cairn test e-mail', {
    title: 'E-mail works',
    intro: `This is a test from Cairn to ${p.to}. Your mail settings can send e-mail.`,
    link: { url: p.portalUrl, label: 'Open Cairn' },
    footer: 'Sent from Settings > Email in Cairn.',
  });
}

export function inviteEmail(p: { name: string; invitedBy?: string | null; signInUrl: string; username?: string | null }): RenderedEmail {
  return render('You have a Cairn account', {
    title: `Hi ${p.name}`,
    intro: `${p.invitedBy ? `${p.invitedBy} added you` : 'You were added'} to Cairn. Sign in with your e-mail and the password you were given. Ask the person who invited you if you don't have it.`,
    facts: [{ label: 'Username', value: p.username || '' }],
    link: { url: p.signInUrl, label: 'Sign in' },
    footer: 'Sent by Cairn because an administrator created an account for you.',
  });
}

export function deployFailedEmail(p: {
  projectName: string; environment: string; version?: string | null; error?: string | null;
  deployedBy?: string | null; url?: string | null;
}): RenderedEmail {
  return render(`Deploy failed: ${p.projectName} (${p.environment})`, {
    title: 'Deploy failed',
    intro: `The deploy of ${p.projectName} to ${p.environment} failed.`,
    facts: [
      { label: 'Version', value: p.version || '' },
      { label: 'Started by', value: p.deployedBy || '' },
    ],
    detail: p.error ? String(p.error).slice(0, 2000) : null,
    link: { url: p.url, label: 'Open deployment' },
  });
}

export function deploySucceededEmail(p: {
  projectName: string; environment: string; version?: string | null; commitSha?: string | null; url?: string | null;
}): RenderedEmail {
  return render(`Deployed: ${p.projectName} (${p.environment})`, {
    title: 'Deploy finished',
    intro: `${p.projectName} is live on ${p.environment}.`,
    facts: [
      { label: 'Version', value: p.version || '' },
      { label: 'Commit', value: (p.commitSha || '').slice(0, 7) },
    ],
    link: { url: p.url, label: 'Open app' },
  });
}

export function alertEmail(p: {
  headline: string; body?: string | null; facts: { name: string; value: string }[]; url?: string | null;
}): RenderedEmail {
  return render(p.headline, {
    title: p.headline,
    intro: p.body || 'An alert changed state.',
    facts: p.facts.map((f) => ({ label: f.name, value: f.value })),
    link: { url: p.url, label: 'Open in Cairn' },
    footer: 'Sent by a Cairn alert channel. Change which e-mails you get in your profile.',
  });
}
