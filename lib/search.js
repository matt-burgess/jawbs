// Small dependency-free fuzzy + full-text helpers for the archive.
// Optimized for a personal-scale corpus (hundreds of jobs, not millions).

export function normalize(s) {
  return (s || '').toString().toLowerCase().replace(/\s+/g, ' ').trim();
}

// Company-name fuzzy score: 1.0 = identical, tolerates suffixes like "Inc", "LLC",
// spacing variants like "OneTrust" vs "one trust", missing punctuation.
export function companyMatchScore(query, target) {
  const q = normalize(query).replace(/[.,]/g, '');
  const t = normalize(target).replace(/[.,]/g, '');
  if (!q || !t) return 0;

  const stripCorp = (s) => s.replace(/\b(inc|llc|ltd|co|corp|corporation|company|gmbh|plc)\.?\b/g, '').trim();
  const qs = stripCorp(q);
  const ts = stripCorp(t);

  if (qs === ts) return 1.0;
  const qCompact = qs.replace(/\s+/g, '');
  const tCompact = ts.replace(/\s+/g, '');
  if (qCompact === tCompact) return 0.95;
  if (tCompact.includes(qCompact) || qCompact.includes(tCompact)) return 0.85;

  // Token overlap
  const qTokens = new Set(qs.split(' ').filter(Boolean));
  const tTokens = new Set(ts.split(' ').filter(Boolean));
  const common = [...qTokens].filter((x) => tTokens.has(x)).length;
  const denom = Math.max(qTokens.size, tTokens.size);
  return denom ? common / denom * 0.7 : 0;
}

// Search jobs by free-text query. Returns [{ job, score, snippet }].
// Every word must match, and a word matches where a word BEGINS (so "go"
// finds "Go engineer" and "golang", not "mortgage" or "Google" inside prose).
// Title, company, location, notes and contacts count most; the posting text
// counts a little. The card scrape and the analyses are not searched: they
// carry sidebar clutter and field names, which is what made unrelated jobs
// come back.
const FIELD_WEIGHT = { title: 10, company: 8, location: 3, notes: 3, contacts: 2, description: 1 };

export function searchJobs(jobs, query) {
  const q = normalize(query);
  if (!q) return jobs.map((job) => ({ job, score: 0, snippet: '' }));

  const terms = q.split(' ').filter(Boolean).map((t) => ({ t, re: new RegExp(`(^|[^a-z0-9])${escapeRegex(t)}`, 'g') }));
  const results = [];

  for (const job of jobs) {
    const fields = {
      title: normalize(job.posting?.title),
      company: normalize(job.posting?.company),
      location: normalize([job.posting?.location, job.posting?.workplaceType].filter(Boolean).join(' ')),
      notes: normalize([job.userNotes, ...(job.tags || [])].filter(Boolean).join(' ')),
      contacts: normalize((job.panel || []).map((p) => `${p.name} ${p.role} ${p.notes}`).join(' ')),
      description: normalize(job.posting?.descriptionText),
    };

    let score = 0;
    let ok = true;
    for (const { re } of terms) {
      let termScore = 0;
      for (const [name, text] of Object.entries(fields)) {
        if (!text) continue;
        const hits = (text.match(re) || []).length;
        // A few mentions in a long posting is plenty; more is noise.
        if (hits) termScore += FIELD_WEIGHT[name] * Math.min(hits, 3);
      }
      if (!termScore) { ok = false; break; }
      score += termScore;
    }
    if (!ok) continue;

    // Company fuzzy bonus
    if (job.posting?.company) score += companyMatchScore(query, job.posting.company) * 5;

    const where = fields.title.includes(terms[0].t) ? fields.title : fields.company.includes(terms[0].t) ? fields.company : fields.description;
    results.push({ job, score, snippet: makeSnippet(where, terms[0].t) });
  }

  // Recency tiebreaker (updatedAt desc)
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.job.updatedAt || '').localeCompare(a.job.updatedAt || '');
  });
  return results;
}

function makeSnippet(haystack, term, window = 60) {
  const idx = haystack.indexOf(term);
  if (idx < 0) return '';
  const start = Math.max(0, idx - window);
  const end = Math.min(haystack.length, idx + term.length + window);
  return (start > 0 ? '…' : '') + haystack.slice(start, end) + (end < haystack.length ? '…' : '');
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
