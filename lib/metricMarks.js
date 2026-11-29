// Splits bullet text into plain and metric runs so the printed resume can bold
// numbers (85K+, 22%, $2M, 2x, 6 engineers) for a recruiter's eye. Pure; the
// renderer turns runs into text nodes, so model text never touches innerHTML.
// Bare years (2021) and durations ("10 years") are left plain.

const NUM = String.raw`\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:%|[KMBkmb]\+?|x|\+)?`;
const RE = new RegExp(String.raw`(?<![\w$.])(${NUM})(?![\w%$])(?!\.\d)(\s+(?:years?|yrs?|months?|mos?)\b)?`, 'g');

export function markMetrics(text) {
  const s = String(text ?? '');
  const runs = [];
  let last = 0;
  const push = (t, metric) => { if (t) runs.push({ text: t, metric }); };
  for (const m of s.matchAll(RE)) {
    const tok = m[1];
    const isYear = /^(19|20)\d{2}$/.test(tok);
    if (isYear || m[2]) continue; // date or duration
    push(s.slice(last, m.index), false);
    push(tok, true);
    last = m.index + tok.length;
  }
  push(s.slice(last), false);
  return runs;
}

// Appends the runs to `el` as text nodes and <strong class="rz-num"> elements.
export function appendMarked(el, text) {
  for (const r of markMetrics(text)) {
    if (!r.metric) { el.append(document.createTextNode(r.text)); continue; }
    const b = document.createElement('strong');
    b.className = 'rz-num';
    b.textContent = r.text;
    el.append(b);
  }
}
