// Page heading and meta description of a docs page, from its Markdown.
// Shared by the prerender (scripts/prerender-docs.mjs) and the SPA
// (docs.component.ts), so a page keeps the same description once Angular boots.

const plain = text => text
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<[^>]+>/g, '')
  .replace(/[*_`]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

export function docHeading(markdown) {
  return plain(markdown.match(/^#\s+(.+)$/m)?.[1] ?? '') || 'Documentation';
}

/** Words that leave a sentence unfinished when it ends in a colon. */
const DANGLING = /\b(with|as|to|by|for|from|in|of|at|on|is|are|was|were|be|returns?|says|shows|prints|reads|like|following|this|these|below|errors?)\s*:$/i;

/** Index just past each sentence end in `text`: ".", "!" or "?" before a space or the end, but not after "e.g." and the like. */
function sentenceEnds(text) {
  const ends = [];
  for (let index = 0; index < text.length; index++) {
    if (!'.!?'.includes(text[index])) continue;
    if (index === text.length - 1) { ends.push(index + 1); continue; }
    if (text[index + 1] !== ' ') continue;
    const word = text.slice(0, index).split(' ').at(-1);
    if (text[index] === '.' && (/^(e\.g|i\.e|etc|vs|approx|incl|cf|[A-Za-z])$/i.test(word) || /^[a-z]/.test(text[index + 2]) && /\./.test(word))) continue;
    ends.push(index + 1);
  }
  return ends;
}

/**
 * A meta description from the page's opening prose: its first plain
 * paragraphs, ending on a whole sentence under `limit` characters. Only when
 * the first sentence alone is too long is it cut at a word, with "…".
 */
export function docDescription(markdown, limit = 160) {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').replace(/```[\s\S]*?```/g, '\n\n');
  let text = '';
  for (const block of body.split(/\r?\n\s*\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed || /^(#|[-*+] |\d+\. |>|\||<|---|===)/.test(trimmed)) {
      if (text && trimmed.startsWith('#')) break;
      continue;
    }
    let paragraph = plain(trimmed);
    // The rest of a sentence interrupted by a code block ("or similar ...").
    if (/^(or|and|but|then|which)\b/.test(paragraph)) continue;
    // A sentence ending in ":" introduces a code block, quote or list; keep the
    // sentences before it. A lone sentence stands on its own with a full stop,
    // unless it ends mid-thought ("fails with:", "returns:"); then skip it and
    // use the next real paragraph.
    if (paragraph.endsWith(':')) {
      const ends = sentenceEnds(paragraph.slice(0, -1)).filter(end => end < paragraph.length - 1);
      if (ends.length) paragraph = paragraph.slice(0, ends.at(-1));
      else if (paragraph.length >= 60 && !DANGLING.test(paragraph)) paragraph = `${paragraph.slice(0, -1)}.`;
      else continue;
    }
    text = `${text} ${paragraph}`.trim();
    if (text.length >= 80) break;
  }
  const heading = docHeading(markdown);
  if (text && text.length < 60 && heading !== 'Documentation') text = `${heading}. ${text}`;
  if (text.length <= limit) return text;
  const fits = sentenceEnds(text).filter(end => end <= limit);
  if (fits.length) {
    const sentences = text.slice(0, fits.at(-1));
    const named = `${heading}. ${sentences}`;
    return sentences.length < 60 && heading !== 'Documentation' && named.length <= limit ? named : sentences;
  }
  const cut = text.slice(0, limit - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), limit / 2)).replace(/[\s,;:.—-]+$/, '')}…`;
}
