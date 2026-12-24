(async () => {
  const { SELECTORS, extractJobId } = await import(chrome.runtime.getURL('content/selectors.js'));

  // Auto-open the side panel on the FIRST user gesture on a LinkedIn jobs page.
  // (This script loads on all of linkedin.com so it's present after SPA
  // navigation into Jobs; the panel should still only open there.)
  // MV3 requires user activation for sidePanel.open(); a navigation/tab-
  // activation event does not qualify. Piggybacking on any pointerdown /
  // keydown DOES, and the click bubble through sendMessage → SW.open() is
  // treated as inside the gesture. Guarded to fire once per page load so
  // we don't spam open() on every scroll or click.
  let sidePanelOpenRequested = false;
  function requestSidePanelOpen() {
    if (sidePanelOpenRequested || !/^\/(jobs|jobs-tracker|my-items)(\/|$)/.test(location.pathname)) return;
    sidePanelOpenRequested = true;
    try { chrome.runtime.sendMessage({ type: 'open-side-panel' }); } catch {}
  }
  window.addEventListener('pointerdown', requestSidePanelOpen, { capture: true });
  window.addEventListener('keydown', requestSidePanelOpen, { capture: true });

  const BACKFILL_BUTTON_ID = 'jc-backfill-btn';
  const TOAST_ID = 'jc-toast';
  const DEBOUNCE_MS = 400;
  const DESC_MAX = 20000;
  const FALLBACK_DESC_WARN = 8000;

  let lastJobId = null;
  let lastSentSig = '';          // last job-detected payload, minus timestamps
  let lastTrackerFingerprint = '';
  let pendingTrackerFingerprint = '';   // seen once, waiting for a second matching pass
  let lastTrackerSent = null;           // { stage, ids:Set } of the last list reported
  let trackerRetick = null;
  // Auto-confirm-click state — set from the sidepanel's "Transition to
  // Applied on LinkedIn" button via chrome.storage.local. On the tracker
  // page, we walk the DOM until we find the specific jawb row and click
  // its "Yes" (Did you finish applying?) button. Cleared once clicked or
  // once the deadline lapses. Only inspected on /jobs-tracker/*.
  let pendingAutoConfirm = null; // { jobId: string, deadline: number }
  (async () => {
    // Only tracker tabs consume the signal. Otherwise a stale /jobs/view
    // or /jobs/search tab that happens to load around the same time could
    // eat the pending signal before the freshly-opened tracker tab reads it.
    if (!/\/jobs-tracker\//.test(location.pathname)) return;
    try {
      const r = await chrome.storage.local.get('ui.pendingConfirmClick');
      const p = r?.['ui.pendingConfirmClick'];
      // Clear immediately after read — the signal is single-shot so a
      // returning user opening the tracker manually later isn't retargeted.
      if (p) await chrome.storage.local.remove('ui.pendingConfirmClick');
      if (p?.jobId) {
        const age = Date.now() - (Number(p.createdAt) || 0);
        // 30s window is generous for cold LinkedIn tabs but tight enough
        // that a stale signal from a browser sitting idle overnight won't
        // fire unexpectedly on the user's next tracker visit.
        if (age < 30_000) {
          pendingAutoConfirm = { jobId: String(p.jobId), deadline: Date.now() + 15_000 };
        }
      }
    } catch { /* non-fatal — worst case user clicks Yes themselves */ }
  })();
  // Guards the search-detected message so the 500ms URL poller
  // doesn't fire duplicate reports on every tick of the same page.
  let lastReportedSearchUrl = null;
  let extractTimer = null;
  const firedThisSession = new Set();    // once-per-page-load keys like 'automatch:12345'
  let lastUrlChangeAt = 0;               // SPA nav timestamp — page state isn't trusted until it settles

  const isJobDetailUrl = (url) => /\/jobs\/(view|search|collections|search-results)/.test(url);
  const isTrackerUrl = (url) => /\/(jobs-tracker|my-items)/.test(url);
  // A "search results" page has query params like keywords/f_TPR — the
  // path is the same as /jobs/search/ which also serves the empty search
  // form. Requiring at least one meaningful filter avoids showing the
  // save pill on the blank landing page.
  const isSearchResultsUrl = (url) => {
    if (!/\/jobs\/search\/?(\?|$)/.test(url) && !/\/jobs\/search-results\/?(\?|$)/.test(url)) return false;
    try {
      const u = new URL(url);
      const hasFilter = ['keywords','f_TPR','f_WT','f_E','f_JT','f_JIYN','f_AL','geoId'].some((k) => u.searchParams.get(k));
      return hasFilter;
    } catch { return false; }
  };

  // ---------- Detail extraction ----------

  function firstMatch(selectors, root = document) {
    for (const s of selectors) {
      let el;
      try { el = root.querySelector(s); } catch { continue; }
      if (el) {
        const text = (el.innerText || el.textContent || '').trim();
        if (text) return { text, matchedBy: s, el };
      }
    }
    return null;
  }

  function extractJsonLdJobPosting() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
      try {
        const data = JSON.parse(s.textContent);
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (item && item['@type'] === 'JobPosting') return item;
        }
      } catch {}
    }
    return null;
  }

  function parseDocumentTitle(docTitle) {
    if (!docTitle) return null;
    const t = docTitle.replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
    const hiring = t.match(/^(.+?)\s+hiring\s+(.+?)(?:\s+in\s+(.+))?$/i);
    if (hiring) return { company: hiring[1].trim(), title: hiring[2].trim(), location: hiring[3]?.trim() || null };
    const pipe = t.split(/\s*\|\s*/);
    // 2 parts → the classic "Title | Company" LinkedIn header.
    // 3+ parts → the job title itself contained a pipe (e.g.
    // "Senior Engineer | Data Platform | BigCo"). The last segment is
    // still the company; everything before it joined by " | " is the
    // title. Falling through to the dash matcher used to silently drop
    // the extraction in this case.
    if (pipe.length >= 2 && pipe[0] && pipe[pipe.length - 1]) {
      const company = pipe[pipe.length - 1].trim();
      const title = pipe.slice(0, -1).map((s) => s.trim()).filter(Boolean).join(' | ');
      if (title && company) return { title, company, location: null };
    }
    const dash = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (dash) return { title: dash[1].trim(), company: dash[2].trim(), location: null };
    return null;
  }

  function metaContent(prop) {
    return document.querySelector(`meta[property="${prop}"]`)?.content
        || document.querySelector(`meta[name="${prop}"]`)?.content
        || null;
  }

  function htmlToText(html) {
    if (!html) return null;
    // DOMParser builds an inert document: no image loads or onerror
    // handlers fire from the posting's markup.
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return (doc.body?.textContent || '').trim();
  }

  function formatSalary(baseSalary) {
    if (!baseSalary) return null;
    const value = baseSalary.value || baseSalary;
    const unit = (value.unitText || 'YEAR').toLowerCase();
    const currency = baseSalary.currency || 'USD';
    if (value.minValue != null && value.maxValue != null) {
      return `${currency} ${Number(value.minValue).toLocaleString()}-${Number(value.maxValue).toLocaleString()} / ${unit}`;
    }
    if (value.value != null) return `${currency} ${Number(value.value).toLocaleString()} / ${unit}`;
    return null;
  }

  function formatJsonLdLocation(loc) {
    if (!loc) return null;
    const items = Array.isArray(loc) ? loc : [loc];
    const parts = items[0]?.address;
    if (!parts) return null;
    return [parts.addressLocality, parts.addressRegion, parts.addressCountry].filter(Boolean).join(', ');
  }

  function inferJobPane() {
    const h1 = document.querySelector('main h1, section h1, h1');
    if (!h1) return null;
    let node = h1.parentElement;
    let best = null;
    while (node && node.tagName !== 'BODY') {
      const text = node.innerText || '';
      const len = text.length;
      if (len > 800 && len < 15000) {
        // Reject candidates that read like a search-results listing.
        // Otherwise the fit/comp LLM gets fed a page of 50 unrelated
        // job cards and produces "this is not a real posting" style
        // findings instead of a real analysis.
        if (!looksLikeSearchListing(text)) {
          if (!best || len > best.len) best = { node, len };
        }
      }
      node = node.parentElement;
    }
    return best?.node || null;
  }

  // Heuristic: does this text look like a scraped search-results listing
  // (multiple job cards) rather than a single job's description?
  // A single posting mentions "applicants" 0-1 times and "hours/days ago"
  // 0-1 times. A listing page repeats those phrases per card, so a count
  // >= 3 is a strong bleedover signal. Also flags on repeated
  // "Easy Apply" / "Promoted" / "1st degree" markers which are job-card
  // decorations, not description prose.
  function looksLikeSearchListing(text) {
    if (!text || typeof text !== 'string') return false;
    const applicantHits = (text.match(/\bapplicants?\b/gi) || []).length;
    const agoHits = (text.match(/\b\d+\s*(?:hours?|days?|weeks?|months?)\s+ago\b/gi) || []).length;
    const easyApplyHits = (text.match(/Easy\s*Apply/gi) || []).length;
    const promotedHits = (text.match(/\bPromoted\b/g) || []).length;
    const degreeHits = (text.match(/\b(?:1st|2nd|3rd)\b/g) || []).length;
    // Any two markers hitting 3+ separately, or a single marker hitting
    // 6+, treat as listing bleed.
    const heavy = [applicantHits, agoHits, easyApplyHits, promotedHits, degreeHits]
      .filter((n) => n >= 3).length;
    if (heavy >= 2) return true;
    if (applicantHits >= 6 || agoHits >= 6 || easyApplyHits >= 6) return true;
    return false;
  }

  function extractDetail() {
    const jobId = extractJobId(location.href);
    if (!jobId) return null;

    const jsonLd = extractJsonLdJobPosting();
    const docParts = parseDocumentTitle(document.title);

    const dTitle = firstMatch(SELECTORS.title);
    const dCompany = firstMatch(SELECTORS.company);
    const dLocation = firstMatch(SELECTORS.location);
    const dWorkplace = firstMatch(SELECTORS.workplaceType);
    const dPosted = firstMatch(SELECTORS.postedDate);
    const dApplicants = firstMatch(SELECTORS.applicantCount);
    const dSalary = firstMatch(SELECTORS.salary);
    // Description — try the jobId-specific #JobDetails_AboutTheJob_<id>
    // container first. LinkedIn's search-results-with-detail-pane
    // rollout uses this id shape and drops the older #job-details /
    // .jobs-description__content classes entirely. Falling back to
    // SELECTORS.description handles other layouts (single-job view,
    // legacy rollouts) and picks up the generic id-prefix pattern.
    let dDescription = null;
    if (jobId) {
      const specific = document.getElementById(`JobDetails_AboutTheJob_${jobId}`);
      const txt = specific ? (specific.innerText || '').trim() : '';
      if (txt && txt.length > 200) {
        dDescription = { text: txt.slice(0, DESC_MAX), source: 'job-details-id' };
      }
    }
    if (!dDescription) dDescription = firstMatch(SELECTORS.description);
    const dRecruiter = firstMatch(SELECTORS.recruiter);

    const source = {};
    const pick = (field, candidates) => {
      for (const [name, value] of candidates) {
        if (value) { source[field] = name; return value; }
      }
      source[field] = null;
      return null;
    };

    const title = pick('title', [
      ['dom', dTitle?.text],
      ['jsonld', jsonLd?.title],
      ['docTitle', docParts?.title],
      ['og', metaContent('og:title')],
    ]);
    const company = pick('company', [
      ['dom', dCompany?.text],
      ['jsonld', jsonLd?.hiringOrganization?.name],
      ['docTitle', docParts?.company],
    ]);
    const jobLocation = pick('location', [
      ['dom', dLocation?.text],
      ['jsonld', formatJsonLdLocation(jsonLd?.jobLocation)],
      ['docTitle', docParts?.location],
    ]);
    const workplaceType = pick('workplaceType', [['dom', dWorkplace?.text]]);
    const postedDate = pick('postedDate', [
      ['dom', dPosted?.text],
      ['jsonld', jsonLd?.datePosted],
    ]);
    const applicantCount = pick('applicantCount', [['dom', dApplicants?.text]]);
    const salary = pick('salary', [
      ['dom', dSalary?.text],
      ['jsonld', formatSalary(jsonLd?.baseSalary)],
    ]);
    const recruiter = pick('recruiter', [['dom', dRecruiter?.text]]);

    let descriptionText = null;
    let descriptionSource = null;
    // Primary DOM selector — the ground truth when LinkedIn ships it.
    // Still validated against the listing-bleed detector because some
    // rollouts land `#job-details` on a wrapper that includes adjacent
    // search-results content in the detail column.
    if (dDescription?.text && !looksLikeSearchListing(dDescription.text)) {
      descriptionText = dDescription.text;
      descriptionSource = 'primary';
    } else if (jsonLd?.description) {
      // JSON-LD is per-focused-job by LinkedIn's own schema markup, so
      // it's safe from listing bleed. Prefer it over inferred DOM
      // scoping whenever the primary selector missed or looked polluted.
      descriptionText = htmlToText(jsonLd.description);
      descriptionSource = 'jsonld';
    } else {
      const inferred = inferJobPane();
      if (inferred) {
        const inferredText = (inferred.innerText || '').trim().slice(0, DESC_MAX);
        if (!looksLikeSearchListing(inferredText)) {
          descriptionText = inferredText;
          descriptionSource = 'h1-inferred';
        }
      }
      if (!descriptionText) {
        const container = firstMatch(SELECTORS.container);
        if (container?.text && !looksLikeSearchListing(container.text)) {
          descriptionText = container.text.slice(0, DESC_MAX);
          descriptionSource = 'container-fallback';
        }
      }
    }
    source.description = descriptionSource;

    const descLength = descriptionText?.length || 0;
    const fallbackNoise = (descriptionSource === 'container-fallback' && descLength > FALLBACK_DESC_WARN)
                       || (descriptionSource === 'h1-inferred' && descLength > 12000);

    const primaryHits = [title, company, descriptionText].filter(Boolean).length;
    let confidence;
    if (primaryHits === 3 && descriptionSource === 'primary') confidence = 'high';
    else if (primaryHits === 3 && !fallbackNoise) confidence = 'medium';
    else if (primaryHits >= 2) confidence = 'low';
    else confidence = 'none';

    const isReposted = detectReposted();
    const hiringTeam = scrapeHiringTeam();
    return {
      jobId,
      // Always canonical /jobs/view/{id}/ — never the search-results or
      // collections URL the user happened to be on when scraped. That URL
      // opens straight to the posting from any surface (archive, activity
      // log, mobile share) and is what the modal-walk tab matcher expects.
      url: `https://www.linkedin.com/jobs/view/${jobId}/`,
      capturedAt: new Date().toISOString(),
      posting: {
        title, company, location: jobLocation,
        workplaceType, postedDate, applicantCount,
        postedSalaryRange: salary,
        descriptionText, descriptionSource,
        recruiter,
        isReposted,
      },
      // Silent preview scrape — reads whatever LinkedIn shows above the fold
      // without opening any modals. Full named-contact extraction happens
      // separately when the user runs Analyze Fit (walkConnectionsModal).
      warmth: scrapeConnectionsPreview(),
      hiringTeam,
      confidence, sources: source, fallbackNoise,
    };
  }

  // Meet the hiring team — structured entries for every LinkedIn-listed
  // person representing the company on this posting. Distinct from
  // `warmth` (which is the user's own network overlap).
  //
  // LinkedIn structures the posting's people in two conceptually distinct
  // slots:
  //
  //   1. Job POSTER — the account that actually submitted the listing.
  //      Rendered near "Posted by <Name>" text or in a `.jobs-poster*`
  //      region. Usually a recruiter or coordinator, not the decision-maker.
  //
  //   2. HIRING TEAM — one or more people surfaced in "Meet the hiring
  //      team" section. LinkedIn tags each with a role pill (Recruiter /
  //      Hiring manager / Interviewer). Read that pill first — it's the
  //      answer LinkedIn is giving us. Fall back to headline heuristic
  //      only when no pill exists.
  //
  // Returns: [{ name, profileUrl, headline, role, source }]
  //   role   ∈ 'hiring-manager' | 'recruiter' | 'interviewer' | 'team' | 'job-poster'
  //   source ∈ 'hiring-team' | 'poster' — where in the DOM we found them
  function scrapeHiringTeam() {
    const out = [];
    const seen = new Map(); // profileUrl → index in out

    const addOrMerge = (person) => {
      if (!person.profileUrl) return;
      if (seen.has(person.profileUrl)) {
        // Merge — richer role wins (poster < team < interviewer < recruiter < hiring-manager).
        const existing = out[seen.get(person.profileUrl)];
        if (roleRank(person.role) > roleRank(existing.role)) {
          existing.role = person.role;
        }
        // Preserve source hints from both sightings.
        if (person.source && !existing.sources.includes(person.source)) {
          existing.sources.push(person.source);
        }
        if (person.headline && !existing.headline) existing.headline = person.headline;
      } else {
        seen.set(person.profileUrl, out.length);
        out.push({
          name: person.name,
          profileUrl: person.profileUrl,
          headline: person.headline || null,
          role: person.role,
          sources: [person.source || 'hiring-team'],
        });
      }
    };

    // ---- Slot 1: dedicated hiring-team roots ----
    const hiringTeamRoots = [];
    for (const sel of [
      '.job-details-people-who-can-help__section',
      '.jobs-details-top-card__hiring-team',
      '[class*="job-details-people"]',
    ]) {
      try { hiringTeamRoots.push(...document.querySelectorAll(sel)); } catch {}
    }
    for (const root of hiringTeamRoots) {
      for (const p of extractPeopleFromRoot(root, 'hiring-team')) addOrMerge(p);
    }

    // ---- Slot 2: poster-specific roots ----
    const posterRoots = [];
    for (const sel of [
      '.jobs-poster-card',
      '.hirer-card__hirer-information',
      '[class*="hirer-card"]',
      '[class*="jobs-poster"]',
    ]) {
      try { posterRoots.push(...document.querySelectorAll(sel)); } catch {}
    }
    for (const root of posterRoots) {
      for (const p of extractPeopleFromRoot(root, 'poster')) {
        // Anyone found in a poster region is the poster unless we've
        // already found them elsewhere with a stronger role.
        if (!seen.has(p.profileUrl) || out[seen.get(p.profileUrl)].role === 'team') {
          p.role = 'job-poster';
        }
        addOrMerge(p);
      }
    }

    return out;
  }

  // Pull structured person entries out of a hiring-team / poster root.
  // Uses LinkedIn's own role pills (aria-label / tag text) first — falls
  // back to headline keyword matching only when no pill is present.
  function extractPeopleFromRoot(root, sourceLabel) {
    const results = [];
    const links = root.querySelectorAll('a[href*="/in/"]');
    for (const link of links) {
      const name = (link.innerText || link.textContent || '').trim();
      if (!name || name.length < 2 || name.length > 80) continue;
      if (/^(show|see|view|more|connect|message|follow)/i.test(name)) continue;
      const profileUrl = normalizeProfileUrl(link.getAttribute('href'));
      if (!profileUrl) continue;

      const container = link.closest('li, article, [class*="card"], [class*="entity"], [class*="hirer"], [class*="poster"]') || link.parentElement;
      const cText = (container?.innerText || container?.textContent || '');

      // Headline: text following the name, before Message/Connect/Follow.
      let headline = null;
      const idx = cText.indexOf(name);
      if (idx >= 0) {
        const after = cText.slice(idx + name.length).trim();
        const lines = after.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const hl = [];
        for (const line of lines) {
          if (/^(Message|Connect|Follow|View profile|Send InMail)$/i.test(line)) break;
          if (/^(show all|see all|view all)/i.test(line)) break;
          if (line === name) continue;
          hl.push(line);
          if (hl.length >= 2) break;
        }
        headline = hl.join(' ').trim() || null;
      }

      // Role: prefer LinkedIn's own pill. LinkedIn tags hiring-team
      // members with a small badge — text like "Recruiter", "Hiring
      // manager", "Interviewer", "Talent partner". Search the container
      // for these before falling back to headline keywords.
      const role = detectPersonRole(container, headline);
      results.push({ name, profileUrl, headline, role, source: sourceLabel });
    }
    return results;
  }

  // LinkedIn role pill detection. Looks for badge/tag/aria-label patterns
  // that match one of LinkedIn's canonical roles. Falls back to headline
  // keyword heuristic only when no explicit pill is present.
  function detectPersonRole(container, headline) {
    if (!container) return 'team';
    // Search for small text badges near the person entry — usually a
    // <span> or <div> with class containing "pill", "badge", "tag",
    // "chip", or LinkedIn's role-specific classes.
    const badgeEls = container.querySelectorAll(
      '[class*="pill"], [class*="badge"], [class*="tag"], [class*="chip"], [class*="role"], [aria-label*="role" i]'
    );
    for (const b of badgeEls) {
      const t = (b.innerText || b.textContent || '').trim().toLowerCase();
      if (!t || t.length > 40) continue;
      const role = normalizeRoleText(t);
      if (role) return role;
    }
    // Full container text scan as fallback — LinkedIn sometimes prints
    // the role inline in the entry without a distinct badge element.
    const cText = (container.innerText || container.textContent || '').toLowerCase();
    if (/\bhiring manager\b/.test(cText)) return 'hiring-manager';
    if (/\binterviewer\b/.test(cText)) return 'interviewer';
    if (/\b(recruiter|talent (acquisition|partner)|sourc(er|ing))\b/.test(cText)) return 'recruiter';
    // Headline-based inference — treat director/VP/manager as likely
    // hiring manager when they're in the hiring-team section AND we
    // saw no explicit label. Weaker signal, worth marking as such.
    const hText = (headline || '').toLowerCase();
    if (/\b(manager|director|head of|vp|vice president|chief|founder|lead)\b/.test(hText)) {
      return 'hiring-manager';
    }
    return 'team';
  }

  function normalizeRoleText(t) {
    if (/^hiring manager$/i.test(t)) return 'hiring-manager';
    if (/^interviewer$/i.test(t)) return 'interviewer';
    if (/^(recruiter|talent partner|sourcer)$/i.test(t)) return 'recruiter';
    if (/^(team member|team)$/i.test(t)) return 'team';
    return null;
  }

  function roleRank(role) {
    return {
      'hiring-manager': 5,
      'recruiter': 4,
      'interviewer': 3,
      'team': 2,
      'job-poster': 1,
    }[role] ?? 0;
  }

  // ---------- Reposted detection ----------
  // LinkedIn stamps recycled listings with "Reposted N ago". Recycled
  // roles are often long-open positions with weak signal for the
  // candidate. Text-scan the visible top-of-page — the label appears
  // near the posted-date meta line.
  function detectReposted() {
    const scope = document.querySelector(
      'main, [role="main"], .jobs-unified-top-card, .job-details-jobs-unified-top-card__container--two-pane, body'
    );
    if (!scope) return false;
    // Confine to the first ~1500 chars to avoid matching the word
    // "reposted" that might appear inside the full job description.
    const text = (scope.innerText || scope.textContent || '').slice(0, 1500);
    return /\breposted\b/i.test(text);
  }

  // ---------- Connections at company ----------
  // LinkedIn shows a "People you can reach out to" section on job-view pages
  // when the user has any network overlap with the company. The section
  // includes a "Show all" link that opens a modal with three sub-sections:
  //   1. Connections who work at [Company]              (1st degree)
  //   2. Company alumni who work at [Company]           (usually 2nd)
  //   3. School alumni who work at [Company]            (2nd/3rd)
  //
  // We do two-tier extraction:
  //   - Silent preview (this function) runs on every job-view scrape
  //   - Full modal walk runs on demand (see walkConnectionsModal below)

  // Returns the "People you can reach out to" heading element (h2/h3/etc),
  // NOT a wrapper container. All connections-related queries are then
  // scoped to the heading + its subsequent sibling range via the helpers
  // below. Previous "find heading, walk up to a container with profile
  // links" approach kept over-scoping because LinkedIn puts sibling sections
  // (AI features, skills insights) inside shared parents that also contain
  // profile links (recruiter, team members, etc.) — those unrelated links
  // made every walk-up match too wide.
  function findConnectionsSection() {
    const HEADING_RE = /^people you can reach out to$/i;
    for (const h of document.querySelectorAll('h1, h2, h3, h4, [role="heading"]')) {
      if (HEADING_RE.test((h.textContent || '').trim())) return h;
    }
    return null;
  }

  // Given the heading, return the sibling elements that come AFTER it under
  // the same parent, stopping at the next heading (indicates the start of
  // a different section). This is the natural DOM boundary for "everything
  // that belongs to this section, and nothing else."
  function getConnectionsSiblings(heading) {
    const parent = heading?.parentElement;
    if (!parent) return [];
    const kids = Array.from(parent.children);
    const idx = kids.indexOf(heading);
    if (idx < 0) return [];
    const NEXT_HEADING = /^H[1-6]$/;
    const siblings = [];
    for (let i = idx + 1; i < kids.length; i++) {
      const sib = kids[i];
      if (NEXT_HEADING.test(sib.tagName)) break;
      if (sib.getAttribute && sib.getAttribute('role') === 'heading') break;
      siblings.push(sib);
    }
    return siblings;
  }

  function findShowAllForHeading(heading) {
    for (const sib of getConnectionsSiblings(heading)) {
      const inner = Array.from(sib.querySelectorAll('a, button'));
      if (['A', 'BUTTON'].includes(sib.tagName)) inner.push(sib);
      const btn = inner.find((el) => /^(show all|see all|view all)$/i.test((el.textContent || '').trim()));
      if (btn) return btn;
    }
    return null;
  }

  function findProfileLinksForHeading(heading) {
    const links = [];
    for (const sib of getConnectionsSiblings(heading)) {
      if (sib.tagName === 'A' && sib.getAttribute('href')?.includes('/in/')) links.push(sib);
      for (const link of sib.querySelectorAll('a[href*="/in/"]')) links.push(link);
    }
    return links;
  }

  // Normalize a LinkedIn profile URL to its canonical /in/<handle>/ form.
  // Handles both relative and absolute hrefs; strips tracking params and
  // trailing subpaths (overlay/, recent-activity/, etc.). Returns null if
  // the URL doesn't look like a profile link.
  function normalizeProfileUrl(href) {
    if (!href) return null;
    let u;
    try { u = new URL(href, 'https://www.linkedin.com'); }
    catch { return null; }
    const m = u.pathname.match(/^\/in\/([^/]+)/);
    if (!m) return null;
    return `https://www.linkedin.com/in/${m[1]}/`;
  }

  // Concatenated innerText of the heading and its section siblings only.
  // Never includes unrelated sibling sections above or below.
  function getConnectionsSectionText(heading) {
    const parts = [(heading?.innerText || '').trim()];
    for (const sib of getConnectionsSiblings(heading)) {
      parts.push((sib.innerText || '').trim());
    }
    return parts.filter(Boolean).join('\n');
  }

  // Nudge LinkedIn to hydrate the connections section, which usually lives
  // below the fold. Without this, Analyze Fit clicked before the user
  // scrolls returns an empty section. Scrolls in stages, watching for the
  // section to gain profile links; restores the user's original scroll
  // position when done so the UI doesn't jump.
  async function ensureConnectionsSectionLoaded() {
    // "Loaded" means: heading exists AND its sibling range has at least one
    // profile link. Scroll in stages until both conditions hold.
    const hydrated = (h) => h && findProfileLinksForHeading(h).length > 0;
    if (hydrated(findConnectionsSection())) return;
    const originalY = window.scrollY;
    const steps = [0.25, 0.5, 0.75, 1.0];
    for (const frac of steps) {
      window.scrollTo({ top: document.documentElement.scrollHeight * frac, behavior: 'auto' });
      await new Promise((r) => setTimeout(r, 500));
      if (hydrated(findConnectionsSection())) break;
    }
    window.scrollTo({ top: originalY, behavior: 'auto' });
    await new Promise((r) => setTimeout(r, 200));
  }

  function scrapeConnectionsPreview() {
    const heading = findConnectionsSection();
    if (!heading) return { tier: 'cold', preview: null, updatedAt: new Date().toISOString(), detail: null };
    const text = getConnectionsSectionText(heading).replace(/\s+/g, ' ').trim();
    // Strip the heading text so the "preview" is just the connection line.
    const preview = text
      .replace(/people you can reach out to/i, '')
      .replace(/show all.*$/i, '')
      .trim() || null;
    // Preview alone doesn't tell us degree — we assume any presence means at
    // least weak; the modal walker will upgrade to `warm` if it finds any 1st.
    return { tier: 'weak', preview, updatedAt: new Date().toISOString(), detail: null };
  }

  async function walkConnectionsModal(timeoutMs = 8000) {
    // Force lazy-load: the "People you can reach out to" section usually
    // sits below the fold, and if the user hits Analyze Fit before scrolling
    // there, the section DOM doesn't exist yet.
    await ensureConnectionsSectionLoaded();
    const heading = findConnectionsSection();
    if (!heading) {
      return {
        tier: 'cold', preview: null, updatedAt: new Date().toISOString(),
        detail: { firstDegree: [], alumniShared: [], schoolAlumni: [], _diagnostic: 'section not found after lazy-load scroll' },
      };
    }
    // Preview text scoped to this section only (no sibling AI-features etc.)
    const sectionText = getConnectionsSectionText(heading).replace(/\s+/g, ' ').trim();

    // First: parse whatever's already visible in the section. LinkedIn often
    // lists 1–3 connections inline (with names + degree pills) and only
    // shows a "Show all" modal when there are more. Without this pass, jobs
    // with 1–2 connections come back as tier=weak, 1st=0.
    const detail = { firstDegree: [], alumniShared: [], schoolAlumni: [] };
    parseInlineConnections(heading, detail);
    // Stashed for the diagnostic — tells us whether the inline pass ever
    // saw first-degree names or if the section preview is empty of them.
    detail._preInlineFirst = detail.firstDegree.length;

    // Then: if a "Show all" button exists, open the modal and merge in the
    // richer results. Missing button just means we already have everything.
    // Scoped to heading siblings only — no more picking up unrelated
    // "Show all requirements" or "Show all skills" buttons.
    const showAll = findShowAllForHeading(heading);

    let showAllStatus = showAll ? 'found' : 'absent';
    let btnInfo = '';
    if (showAll) {
      btnInfo = `<${showAll.tagName.toLowerCase()}${showAll.href ? ` href="${showAll.href.slice(0, 40)}"` : ''}${showAll.disabled ? ' disabled' : ''}>`;
      forcefulClick(showAll);
      const modal = await waitForModal(timeoutMs);
      if (modal) {
        showAllStatus = 'opened';
        const modalDetail = extractFromConnectionsModal(modal);
        mergeConnectionDetails(detail, modalDetail);
        const closeBtn = modal.querySelector('button[aria-label*="Dismiss" i], button[aria-label*="Close" i], .artdeco-modal__dismiss');
        if (closeBtn) forcefulClick(closeBtn);
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } else {
        showAllStatus = 'modal-timeout';
      }
    }
    // Stash for outer diagnostic — tells us what button we clicked.
    if (btnInfo) detail._btnInfo = btnInfo;

    // Section exists → never downgrade to `cold` regardless of extraction outcome.
    const tier = detail.firstDegree.length ? 'warm' : 'weak';
    // Attach diagnostic whenever 1st-degree extraction returned zero. Merges
    // the outer context (what the section preview looked like, whether the
    // modal opened, whether inline parse found anything before the walk)
    // with the inner _diagnostic extractFromConnectionsModal produced. This
    // single note tells us which of the three strategies fell short and why.
    if (!detail.firstDegree.length) {
      const btn = detail._btnInfo ? ` btn=${detail._btnInfo}` : '';
      const outerContext = `showAll=${showAllStatus} inline1st=${(detail._preInlineFirst ?? 0)}${btn} sectionPreview="${sectionText.slice(0, 120)}"`;
      detail._diagnostic = detail._diagnostic
        ? `${outerContext} · ${detail._diagnostic}`
        : outerContext;
    }
    delete detail._preInlineFirst;
    delete detail._btnInfo;
    return { tier, preview: sectionText || null, updatedAt: new Date().toISOString(), detail };
  }

  // Parse connection entries that LinkedIn renders directly in the section
  // (not inside the modal). Two paths run in sequence:
  //   1. Profile-link based — the common case when LinkedIn renders the
  //      person's name as `<a href="/in/username/">Name</a>`.
  //   2. Text-based fallback — some previews show the person as plain text
  //      (name, degree, headline) with NO profile link, OR the section has
  //      /in/ links that don't correspond to the actual connections (avatar
  //      thumbnails, recruiter links, mutual-connection stubs). Whenever
  //      the link path yields zero real entries, fall back to text parsing.
  function parseInlineConnections(heading, detail) {
    const countBefore = detail.firstDegree.length + detail.alumniShared.length + detail.schoolAlumni.length;
    const profileLinks = findProfileLinksForHeading(heading);
    for (const link of profileLinks) {
      const name = (link.innerText || link.textContent || '').trim();
      if (!name || name.length < 2 || name.length > 80) continue;
      // Skip generic UI text that could sneak in as link content.
      if (/^(show all|see all|view all|and others|connect|message|follow|see more)$/i.test(name)) continue;

      // Look at the entry container for degree + headline.
      const container = link.closest('li, [class*="person"], [class*="entity"], [class*="member"]') || link.parentElement;
      const containerText = (container?.innerText || container?.textContent || '');

      const degMatch = containerText.match(/[•·]\s*(1st|2nd|3rd\+?)/i);
      let degree;
      if (degMatch) {
        const d = degMatch[1].toLowerCase();
        degree = d.startsWith('1') ? 1 : d.startsWith('2') ? 2 : 3;
      } else {
        // The "People you can reach out to" section on LinkedIn only lists
        // 1st-degree connections inline (2nd/3rd only show in the modal),
        // so assume 1st when no explicit degree marker is present.
        degree = 1;
      }

      // Headline: text after the name in the container. LinkedIn renders
      // this variously as "Name\n• 1st\nHeadline" (line-separated) or as
      // "Name • 1st Headline" (all one line). Strip any leading degree
      // marker first, then take up to 2 headline lines. Skip section-footer
      // strings that are not part of the entry itself.
      let headline = null;
      const idx = containerText.indexOf(name);
      if (idx >= 0) {
        // Strip a leading "• 1st" / "•1st" / "1st" prefix (with or without bullet).
        const after = containerText.slice(idx + name.length)
          .replace(/^[\s•·]*(1st|2nd|3rd\+?)\s*/i, '')
          .trim();
        const lines = after.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const headlineLines = [];
        for (const line of lines) {
          if (/^(Message|Connect|Follow)$/i.test(line)) break;
          // Section footers that aren't part of the person's entry:
          if (/^(people in your network|show all|see all|view all)/i.test(line)) break;
          // A subsequent entry's degree indicator — don't grab their headline.
          if (/^[•·]\s*(1st|2nd|3rd)/i.test(line)) continue;
          if (line === name) continue;
          headlineLines.push(line);
          if (headlineLines.length >= 2) break;
        }
        headline = headlineLines.join(' ').trim() || null;
      }

      const bucket = degree === 1 ? detail.firstDegree : detail.alumniShared;
      if (!bucket.some((e) => e.name === name)) {
        const entry = { name, degree, headline };
        const profileUrl = normalizeProfileUrl(link.getAttribute('href'));
        if (profileUrl) entry.profileUrl = profileUrl;
        if (degree === 1 && /message/i.test(containerText)) entry.messagable = true;
        bucket.push(entry);
      }
    }
    // If the link path yielded no entries, the profile links we found were
    // unrelated stubs (avatars, mutual-connections, recruiter links) and the
    // actual named connection lives in the section text. Fall back.
    const countAfter = detail.firstDegree.length + detail.alumniShared.length + detail.schoolAlumni.length;
    if (countAfter === countBefore) {
      parseInlineTextFallback(heading, detail);
    }
  }

  // Text-based fallback for the inline preview case: LinkedIn sometimes shows
  // a named connection with degree marker + headline but WITHOUT a profile
  // link (e.g. when there's only one visible connection and no "Show all").
  // Uses the same text-parse logic as the modal path, then routes by degree.
  function parseInlineTextFallback(heading, detail) {
    const rawText = getConnectionsSectionText(heading);
    if (!rawText) return;
    // Strip the section heading so the first entry's beforeText starts with a name.
    const contentText = rawText.replace(/^people you can reach out to\s*/i, '').trim();
    if (!contentText) return;
    const tempBucket = [];
    parseEntriesFromText(contentText, tempBucket);
    for (const entry of tempBucket) {
      const target = entry.degree === 1 ? detail.firstDegree : detail.alumniShared;
      if (!target.some((e) => e.name === entry.name)) target.push(entry);
    }
  }

  function mergeConnectionDetails(base, incoming) {
    for (const bucket of ['firstDegree', 'alumniShared', 'schoolAlumni']) {
      for (const entry of incoming[bucket] || []) {
        if (!entry?.name) continue;
        if (!base[bucket].some((e) => e.name === entry.name)) base[bucket].push(entry);
      }
    }
    // Preserve diagnostic breadcrumbs — extractFromConnectionsModal populates
    // this field when firstDegree extraction returns zero; without this
    // propagation the diagnostic gets dropped and we lose visibility.
    if (incoming._diagnostic && !base._diagnostic) base._diagnostic = incoming._diagnostic;
  }

  // Try to open the target element in the most React-friendly way possible.
  // Some LinkedIn buttons don't respond to plain el.click() because their
  // handlers are attached via synthetic-event delegation on pointer events.
  // Fires the full pointer→mouse→click sequence.
  function forcefulClick(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('click', opts)); } catch {}
    // Belt-and-suspenders — DOM click() sometimes triggers different
    // handlers than the synthetic sequence above.
    try { el.click?.(); } catch {}
  }

  function detectModalCandidate() {
    const candidates = document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], div.artdeco-modal, .artdeco-modal-overlay, [class*="Modal"]'
    );
    for (const c of candidates) {
      // Skip hidden/detached candidates.
      if (c.offsetParent === null && c.getClientRects().length === 0) continue;
      const hasProfileLinks = c.querySelector('a[href*="/in/"]');
      const text = (c.innerText || '').trim();
      const hasDegreeText = /[•·]\s*(1st|2nd|3rd)/i.test(text);
      const hasEnoughText = text.length > 80;
      if (hasProfileLinks || hasDegreeText || hasEnoughText) return c;
    }
    return null;
  }

  // MutationObserver-based wait: catches the modal the instant its DOM node
  // is added, no polling latency. Timer handles the timeout case.
  function waitForModal(timeoutMs) {
    return new Promise((resolve) => {
      const existing = detectModalCandidate();
      if (existing) return resolve(existing);
      let done = false;
      const observer = new MutationObserver(() => {
        if (done) return;
        const m = detectModalCandidate();
        if (m) {
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(m);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        observer.disconnect();
        resolve(null);
      }, timeoutMs);
    });
  }

  function extractFromConnectionsModal(modal) {
    const detail = { firstDegree: [], alumniShared: [], schoolAlumni: [] };
    const text = (modal.innerText || modal.textContent || '').replace(/\r/g, '').trim();
    if (!text) return detail;

    // Strategy A: DOM-order walk — track "current bucket" as we encounter
    // heading text in document order; every profile link goes into whatever
    // bucket is active. Most resilient to LinkedIn using <div> instead of <h>
    // for headings, and handles the case where 1st-degree entries come
    // BEFORE any heading (they land in firstDegree by default).
    strategyDomOrderWalk(modal, detail);

    // Strategy B: Text-based heading slicing (previous approach). Add any
    // entries this strategy finds that aren't already in the detail buckets.
    const detailB = { firstDegree: [], alumniShared: [], schoolAlumni: [] };
    strategyTextHeadingSlice(text, detailB);
    mergeConnectionDetails(detail, detailB);

    // Strategy C: fallback — every profile link in the modal becomes a
    // 1st-degree entry if it isn't already captured. Prevents total misses
    // when both A and B fail due to unexpected DOM structure.
    if (!detail.firstDegree.length && !detail.alumniShared.length && !detail.schoolAlumni.length) {
      const detailC = { firstDegree: [], alumniShared: [], schoolAlumni: [] };
      strategyAllProfileLinks(modal, detailC);
      mergeConnectionDetails(detail, detailC);
    }

    // Cross-bucket dedup: firstDegree wins.
    const inFirst = new Set(detail.firstDegree.map((e) => e.name));
    detail.alumniShared = detail.alumniShared.filter((e) => !inFirst.has(e.name));
    detail.schoolAlumni = detail.schoolAlumni.filter((e) => !inFirst.has(e.name));

    // Rich diagnostic — fires whenever 1st-degree is zero. Captures enough
    // to distinguish "no 1st-degree exists" from "1st-degree exists but my
    // parser can't extract" and pinpoint which stage is failing.
    if (!detail.firstDegree.length) {
      const linksInModal = modal.querySelectorAll('a[href*="/in/"]').length;
      const firstMarkers = (text.match(/[•·]\s*1st/gi) || []).length;
      const secondMarkers = (text.match(/[•·]\s*2nd/gi) || []).length;
      const thirdMarkers = (text.match(/[•·]\s*3rd/gi) || []).length;
      const headingsFound = [
        /connections who work at/i.test(text) ? 'CW' : '',
        /company alumni/i.test(text) ? 'CA' : '',
        /school alumni/i.test(text) ? 'SA' : '',
      ].filter(Boolean).join(',') || 'none';
      const htmlHead = (modal.innerHTML || '').replace(/\s+/g, ' ').slice(0, 250);
      detail._diagnostic = `links=${linksInModal} deg1=${firstMarkers} deg2=${secondMarkers} deg3=${thirdMarkers} headings=[${headingsFound}] textHead="${text.slice(0, 200)}" htmlHead="${htmlHead}"`;
    }
    return detail;
  }

  // Strategy A: walk the modal in document order, tracking the current
  // bucket via heading transitions. Uses direct-text-content check for
  // heading detection so nested elements' aggregate text doesn't false-match.
  function strategyDomOrderWalk(modal, detail) {
    let currentBucket = 'firstDegree'; // default until a heading switches it
    const walker = document.createTreeWalker(modal, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      // Read this element's direct text (its own text nodes, not descendants).
      let directText = '';
      for (const child of node.childNodes) {
        if (child.nodeType === 3) directText += child.textContent;
      }
      directText = directText.trim();
      if (directText) {
        if (/^connections who work at/i.test(directText)) { currentBucket = 'firstDegree'; continue; }
        if (/^company alumni who work at/i.test(directText)) { currentBucket = 'alumniShared'; continue; }
        if (/^school alumni who work at/i.test(directText)) { currentBucket = 'schoolAlumni'; continue; }
      }
      // Profile link → an entry in the current bucket.
      if (node.tagName === 'A' && node.getAttribute('href')?.includes('/in/')) {
        const name = (node.innerText || node.textContent || '').trim();
        if (!name || name.length < 2 || name.length > 80) continue;
        if (/^(show all|see all|view all|and others|connect|message|follow|see more)$/i.test(name)) continue;

        const container = node.closest('li, [role="listitem"], [class*="person"], [class*="entity"], [class*="member"]') || node.parentElement;
        const cText = (container?.innerText || container?.textContent || '');

        // Degree from container text. If the pill isn't parseable, infer
        // from bucket context — the "Connections who work at" section is
        // 1st-degree by definition; alumni buckets typically mix 2nd/3rd
        // but LinkedIn doesn't always print pills so we leave those null
        // rather than guess wrong.
        const degMatch = cText.match(/[•·]\s*(1st|2nd|3rd\+?)/i);
        let degree = null;
        if (degMatch) {
          const d = degMatch[1].toLowerCase();
          degree = d.startsWith('1') ? 1 : d.startsWith('2') ? 2 : 3;
        } else if (currentBucket === 'firstDegree') {
          degree = 1;
        }
        // Headline: strip leading degree marker, take up to 2 lines before
        // Message/Connect/Follow or a next-entry degree marker.
        const idx = cText.indexOf(name);
        let headline = null;
        if (idx >= 0) {
          const after = cText.slice(idx + name.length)
            .replace(/^[\s•·]*(1st|2nd|3rd\+?)\s*/i, '')
            .trim();
          const lines = after.split(/\n+/).map((s) => s.trim()).filter(Boolean);
          const hl = [];
          for (const line of lines) {
            if (/^(Message|Connect|Follow)$/i.test(line)) break;
            if (/^(people in your network|show all|see all|view all)/i.test(line)) break;
            if (/^[•·]\s*(1st|2nd|3rd)/i.test(line)) continue;
            if (line === name) continue;
            hl.push(line);
            if (hl.length >= 2) break;
          }
          headline = hl.join(' ').trim() || null;
        }

        const bucket = detail[currentBucket];
        if (!bucket.some((e) => e.name === name)) {
          const entry = { name, degree, headline };
          const profileUrl = normalizeProfileUrl(node.getAttribute('href'));
          if (profileUrl) entry.profileUrl = profileUrl;
          if (currentBucket === 'firstDegree' && /message/i.test(cText)) entry.messagable = true;
          bucket.push(entry);
        }
      }
    }
  }

  // Strategy B: text-based heading slicing (previous logic). Kept as a
  // secondary strategy because it's more forgiving of DOM structures where
  // heading text is nested deep or split across elements.
  function strategyTextHeadingSlice(text, detail) {
    const HEADINGS = [
      { re: /Connections who work at[^\n]*/i, bucket: 'firstDegree' },
      { re: /Company alumni who work at[^\n]*/i, bucket: 'alumniShared' },
      { re: /School alumni who work at[^\n]*/i, bucket: 'schoolAlumni' },
    ];
    const sections = [];
    for (const h of HEADINGS) {
      const m = text.match(h.re);
      if (m) sections.push({ bucket: h.bucket, headingStart: m.index, contentStart: m.index + m[0].length });
    }
    sections.sort((a, b) => a.headingStart - b.headingStart);
    if (sections.length === 0) {
      parseEntriesFromText(text, detail.firstDegree);
    } else {
      const preText = text.slice(0, sections[0].headingStart);
      if (preText.trim()) parseEntriesFromText(preText, detail.firstDegree);
      for (let i = 0; i < sections.length; i++) {
        const start = sections[i].contentStart;
        const end = i + 1 < sections.length ? sections[i + 1].headingStart : text.length;
        parseEntriesFromText(text.slice(start, end), detail[sections[i].bucket]);
      }
    }
  }

  // Strategy C: last-resort — treat every profile link as a 1st-degree entry.
  // Ugly, but a partial answer beats an empty one.
  function strategyAllProfileLinks(modal, detail) {
    const links = modal.querySelectorAll('a[href*="/in/"]');
    for (const link of links) {
      const name = (link.innerText || link.textContent || '').trim();
      if (!name || name.length < 2 || name.length > 80) continue;
      if (/^(show all|see all|view all|and others|connect|message|follow|see more)$/i.test(name)) continue;
      if (!detail.firstDegree.some((e) => e.name === name)) {
        detail.firstDegree.push({ name, degree: 1, headline: null });
      }
    }
  }

  // Parse individual entries from a section of modal text. Each entry looks like:
  //   Name\n\n• 1st\n\nHeadline text…\n\nMessage
  // Some sections are preceded by context lines: "Used to work at X" or "Attended Y".
  function parseEntriesFromText(sectionText, bucket) {
    if (!sectionText) return;
    const DEGREE_RE = /[•·]\s*(1st|2nd|3rd\+?)/gi;
    const matches = [...sectionText.matchAll(DEGREE_RE)];
    if (!matches.length) return;

    let currentContext = null;
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const degreeStr = m[1].toLowerCase();
      const degree = degreeStr.startsWith('1') ? 1 : degreeStr.startsWith('2') ? 2 : 3;

      const prevEnd = i > 0 ? matches[i - 1].index + matches[i - 1][0].length : 0;
      const beforeText = sectionText.slice(prevEnd, m.index).trim();
      const nextStart = i + 1 < matches.length ? matches[i + 1].index : sectionText.length;
      const afterText = sectionText.slice(m.index + m[0].length, nextStart).trim();

      // Any "Used to work at X" / "Attended Y" line applies as sharedContext
      // for subsequent entries until overwritten.
      const contextMatch = beforeText.match(/(Used to work at|Attended)\s+([^\n]+)/i);
      if (contextMatch) currentContext = contextMatch[2].trim();

      // Name is the last non-empty, non-context line before the degree marker.
      const beforeLines = beforeText.split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((l) => !/^(Used to work at|Attended)/i.test(l));
      const name = beforeLines.pop() || null;
      if (!name) continue;

      // Headline: everything up to the first Message/Connect/Follow button.
      const afterLines = afterText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      const messagable = afterLines.some((l) => /^Message$/i.test(l));
      const headlineLines = [];
      for (const line of afterLines) {
        if (/^(Message|Connect|Follow)$/i.test(line)) break;
        headlineLines.push(line);
      }
      const headline = headlineLines.join(' ').trim() || null;

      if (bucket.some((e) => e.name === name)) continue;
      const entry = { name, headline, degree };
      if (currentContext) entry.sharedContext = currentContext;
      if (messagable) entry.messagable = true;
      bucket.push(entry);
    }
  }

  // ---------- Tracker list extraction ----------
  // Robust across LinkedIn redesigns by walking hrefs, not class names.

  // Strip our own injected elements from a card clone before we extract text.
  // Otherwise "↗ Careers site", "↗ Open in Jawbs", "Sync N jobs …", etc.
  // land in card.innerText and can win the shortest-title heuristic.
  const INJECTED_SELECTOR = [
    '.jc-careers-btn', '.jc-fill-btn', '.jc-decorate-badge',
    '#jc-launch-btn', '#jc-backfill-btn', '#jc-toast',
  ].join(', ');
  function stripInjections(card) {
    const clone = card.cloneNode(true);
    clone.querySelectorAll(INJECTED_SELECTOR).forEach((el) => el.remove());
    return clone;
  }

  // Remove every pill/button this content script has added anywhere on the
  // page. Used at the start of a full LinkedIn sync so the walker sees the
  // vanilla LinkedIn UI, not our decorated version.
  function removeAllInjections() {
    document.querySelectorAll(INJECTED_SELECTOR).forEach((el) => el.remove());
  }

  function scrapeTrackerList() {
    // Collect jobId anchors from multiple LinkedIn surface conventions.
    // Historically the tracker rendered plain `<a href="/jobs/view/NNN">`
    // wrappers, but later layouts use `data-job-id` on the card element
    // itself or embed the ID in an `entity-urn` string. Merging these
    // catches every layout LinkedIn has shipped so a UI refresh doesn't
    // silently break the scraper.
    const byId = new Map();
    const anchors = new Map(); // jobId -> anchor element to use for card lookup

    const noteAnchor = (jobId, el) => {
      if (!jobId || !/^\d+$/.test(jobId)) return;
      // Recommendation rails and page chrome aren't part of the stage
      // list — a job linked from there must not inherit the tab's status.
      if (el.closest('aside, header, footer, nav')) return;
      if (!anchors.has(jobId)) anchors.set(jobId, el);
    };

    // 1. Raw job view links (the classic path).
    for (const link of document.querySelectorAll('a[href*="/jobs/view/"]')) {
      const m = link.href.match(/\/jobs\/view\/(\d+)/);
      if (m) noteAnchor(m[1], link);
    }
    // 2. Elements with data-job-id (new tracker layout).
    for (const el of document.querySelectorAll('[data-job-id]')) {
      noteAnchor(el.getAttribute('data-job-id'), el);
    }
    // 3. Entity-URN attributes (e.g. "urn:li:fsd_jobPosting:1234567890").
    for (const el of document.querySelectorAll('[data-entity-urn*="jobPosting"], [data-urn*="jobPosting"]')) {
      const raw = el.getAttribute('data-entity-urn') || el.getAttribute('data-urn') || '';
      const m = raw.match(/jobPosting[:\-](\d+)/i);
      if (m) noteAnchor(m[1], el);
    }
    // 4. Fallback: links to /jobs/collections/*?currentJobId=NNN (used
    // by LinkedIn's tracker for internal navigation between cards).
    for (const link of document.querySelectorAll('a[href*="currentJobId"]')) {
      const m = link.href.match(/currentJobId=(\d+)/);
      if (m) noteAnchor(m[1], link);
    }

    for (const [jobId, link] of anchors) {

      const rawCard = link.closest('li, article, [role="listitem"], [componentkey]') || link.parentElement;
      if (!rawCard) continue;
      const card = stripInjections(rawCard);

      // Title extraction, most-specific → most-generic. cleanFirstLine strips
      // trailing `· location · reposted` chatter. We try several DOM sources
      // in priority order and pick the shortest reasonable result — the
      // shortest wins because a wrapper anchor's aggregated innerText will
      // always be longer than the actual title element's text.
      const titleCandidates = [];
      const push = (t) => {
        const cleaned = cleanFirstLine(t);
        if (cleaned && cleaned.length >= 4 && cleaned.length <= 140) titleCandidates.push(cleaned);
      };
      const heading = card.querySelector('h3, h2, h1, strong, [class*="title"], [class*="Title"]');
      if (heading) push(heading.innerText || heading.textContent);
      const ariaTitle = link.getAttribute('aria-label');
      if (ariaTitle) push(ariaTitle.replace(/,?\s+(save this job|apply now|easy apply|view job).*$/i, ''));
      for (const child of link.children) {
        push(child.innerText || child.textContent);
      }
      push(link.innerText || link.textContent);
      // Last resort: first card line
      const cardLines = (card.innerText || '').split(/\n+/).map(cleanFirstLine).filter(Boolean);
      if (cardLines[0]) push(cardLines[0]);
      // Prefer candidates that look like clean titles: no `· ago`, no
      // "Applied"/"Reposted" markers. Then pick the shortest.
      const clean = titleCandidates.filter((t) =>
        !/\b(ago|applied|saved|easy apply|reposted|promoted)\b/i.test(t)
        && !/^↗\s/.test(t)             // any of our injected arrow-prefixed pill labels
        && !/^(Sync|Import|Open in Jawbs|Careers site|Fill my LinkedIn)/i.test(t)
      );
      const pool = clean.length ? clean : titleCandidates;
      let title = pool.sort((a, b) => a.length - b.length)[0] || null;

      // Company extraction, priority order:
      //   1. Explicit /company/ link inside the card (most reliable).
      //   2. A card line that neither IS the title nor STARTS with the title.
      //   3. If a line starts with the title (LinkedIn's tracker jams title +
      //      company + location on one physical line), take what comes AFTER
      //      the title as the company.
      const companyLink = card.querySelector('a[href*="/company/"]');
      let company = cleanFirstLine(companyLink?.innerText || companyLink?.textContent);

      if (!company) {
        const cardLines = (card.innerText || '').split(/\n+/).map(cleanFirstLine).filter(Boolean);
        const isJunk = (l) => !l
          || /^\d/.test(l)
          || /\bago\b/i.test(l)
          || /^(applied|saved|easy apply|reposted|promoted)/i.test(l);

        // Try a distinct line that isn't the title and doesn't start with it.
        company = cardLines.find((l) =>
          l && l !== title && !(title && l.startsWith(title))
          && l.length < 80 && !isJunk(l)
        ) || null;

        // Fall back to the suffix of a title-prefixed line ("Title Company")
        if (!company && title) {
          const titleLine = cardLines.find((l) => l && l.startsWith(title) && l.length > title.length);
          if (titleLine) {
            const suffix = titleLine.slice(title.length).replace(/^[\s·,-]+/, '').trim();
            if (suffix && suffix.length < 80 && !isJunk(suffix)) company = suffix;
          }
        }
      }

      // Prefer the entry with a title *and* a company; otherwise keep the
      // first non-empty pick. Never let an earlier empty-title link block
      // a later link that resolved cleanly.
      const existing = byId.get(jobId);
      const scoreOf = (t, c) => (t ? 2 : 0) + (c ? 1 : 0);
      if (!existing || scoreOf(title, company) > scoreOf(existing.titleGuess, existing.companyGuess)) {
        byId.set(jobId, {
          jobId,
          url: `https://www.linkedin.com/jobs/view/${jobId}/`,
          titleGuess: title,
          companyGuess: company,
          cardText: (card.innerText || '').trim().slice(0, 600),
        });
      }
    }

    return Array.from(byId.values());
  }

  function detectTrackerStage() {
    try {
      const u = new URL(location.href);
      // /jobs-tracker/ uses ?stage=, the older /my-items/saved-jobs/ uses
      // ?cardType=SAVED|IN_PROGRESS|APPLIED|ARCHIVED (default SAVED).
      const stage = u.searchParams.get('stage') || u.searchParams.get('cardType');
      if (stage) return stage;
      if (/^\/my-items\/saved-jobs\/?$/.test(u.pathname)) return 'saved';
      // LinkedIn's /jobs-tracker/ root URL (no query param) shows the
      // Saved list by default. Treat it the same as ?stage=saved so syncs
      // from the root land jobs in the correct status.
      if (/^\/jobs-tracker\/?$/.test(u.pathname)) return 'saved';
      return 'unknown';
    } catch { return 'unknown'; }
  }

  // Per-card "Careers →" button that opens a Google search for
  // `[company] [title] careers`. Injected on jobs-tracker and my-items pages
  // so the user can jump directly to the company's own careers site to check for
  // duplicate/live postings.
  function cleanFirstLine(text) {
    // Take only the first line and strip common LinkedIn suffixes like
    // " · Verified", " · Follow", "·1st", etc.
    return (text || '')
      .split('\n')[0]
      .split(' · ')[0]
      .replace(/\s+/g, ' ')
      .trim();
  }

  function injectCareersButtons() {
    const links = document.querySelectorAll('a[href*="/jobs/view/"]');
    let processed = 0, injected = 0, skippedNoCard = 0, skippedNoText = 0, skippedDupe = 0;
    for (const link of links) {
      const m = link.href.match(/\/jobs\/view\/(\d+)/);
      if (!m) continue;
      processed++;
      const jobId = m[1];

      // Dedupe: skip only if an existing button is actually visible (>0×0).
      // If a stale one exists but is hidden (a prior version buried it in an
      // invisible container), drop it and re-inject fresh.
      const existing = document.querySelector(`.jc-careers-btn[data-jobid="${jobId}"]`);
      if (existing) {
        const r = existing.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { skippedDupe++; continue; }
        existing.remove();
      }

      const card = link.closest('li, article, [role="listitem"], [componentkey]') || link.parentElement;
      if (!card) { skippedNoCard++; continue; }

      let title = cleanFirstLine(link.innerText || link.textContent);
      if (!title) {
        const heading = card.querySelector('h3, h2, h1, [class*="title"], [class*="Title"]');
        title = cleanFirstLine(heading?.innerText || heading?.textContent);
      }
      if (!title) {
        const cardFirstLine = (card.innerText || '').split(/\n+/).map(cleanFirstLine).find(Boolean);
        title = cardFirstLine || '';
      }

      const companyLink = card.querySelector('a[href*="/company/"]');
      let company = cleanFirstLine(companyLink?.innerText || companyLink?.textContent);
      if (!company) {
        const lines = (card.innerText || '')
          .split(/\n+/)
          .map((s) => cleanFirstLine(s))
          .filter(Boolean);
        company = lines.find((l) => l && l !== title && l.length < 80 && !/^\d/.test(l)) || '';
      }
      if (!title && !company) { skippedNoText++; continue; }

      // Query contains only: [company] [title] Careers — nothing else.
      const q = encodeURIComponent(`${company} ${title} Careers`.replace(/\s+/g, ' ').trim());
      const btn = document.createElement('a');
      btn.className = 'jc-careers-btn';
      btn.dataset.jobid = jobId;
      btn.href = `https://www.google.com/search?q=${q}`;
      btn.target = '_blank';
      btn.rel = 'noopener noreferrer';
      btn.textContent = '↗ Careers site';
      btn.title = `Google: ${company} ${title} Careers`;
      // Absolute-position in the card's top-right corner so it's always
      // visible regardless of what nested containers LinkedIn wraps around
      // its own content. Force the card to be a positioned ancestor.
      if (getComputedStyle(card).position === 'static') {
        card.style.position = 'relative';
      }
      btn.style.cssText = [
        'position: absolute',
        'top: 8px',
        'right: 8px',
        'display: inline-flex',
        'align-items: center',
        'padding: 5px 10px',
        'background: #161E2A',
        'color: #22CCEE',
        'font: 600 12px/1 system-ui, -apple-system, sans-serif',
        'border: 1px solid #3B4B61',
        'border-radius: 3px',
        'text-decoration: none',
        'cursor: pointer',
        'pointer-events: auto',
        'z-index: 500',
        'box-shadow: 0 2px 6px rgba(0,0,0,0.15)',
        'white-space: nowrap',
      ].join(';');
      btn.onclick = (ev) => { ev.stopPropagation(); };

      card.appendChild(btn);
      injected++;
    }
    if (processed > 0) {
      console.info(
        '[Jawbs] injectCareersButtons:',
        `${processed} links processed, ${injected} buttons injected,`,
        `${skippedDupe} dupes, ${skippedNoCard} no-card, ${skippedNoText} no-text`
      );
    }
  }

  // ---------- Button injection ----------
  // (Legacy backfill/sync pill and its makePill/ensurePulseKeyframes
  // helpers deleted — the Jawboard's "Thresh" button is the sole entry
  // point for tracker syncs now. Stale-DOM cleanup for old pills lives
  // in the URL dispatcher below.)

  // ---------- Save / Apply auto-capture ----------
  //
  // Spec: "Watch for the button state change rather than intercepting the click,
  // so nothing breaks if their handler changes." We locate the Save and Apply
  // buttons in LinkedIn's top card, attach a MutationObserver watching aria-*
  // attributes, and fire once when the state transitions to saved/applied.
  // Toast confirms non-blockingly.

  function findSaveButton() {
    // Common patterns on the redesigned top card. Filter to visible buttons in
    // the main content area (avoid the same button on similar-jobs cards).
    const candidates = document.querySelectorAll('button[aria-label]');
    for (const b of candidates) {
      if (!b.offsetParent) continue; // not visible
      const label = (b.getAttribute('aria-label') || '').toLowerCase();
      if (!/\b(save|saved|unsave)\b/.test(label)) continue;
      // Reject buttons that look like they're inside a list card (aria-label
      // usually then references a job title). Prefer generic Save-like labels.
      // Accepted phrasings observed across LinkedIn rollouts:
      //   "Save" / "Saved" / "Unsave"
      //   "Save this job" / "Save the job" / "Unsave the job" / "Saved job"
      if (/^(save|saved|unsave)(\s+(this|the)\s+job|\s+job)?$/i.test(label)) return b;
      // Otherwise accept if it's inside the top card region (h1 sibling area)
      const h1 = document.querySelector('main h1, h1');
      if (h1 && b.closest('*')?.contains(h1) === false) {
        // Button is not in the h1's ancestry tree; check inverse
        const container = h1.closest('[componentkey], [id]') || h1.parentElement?.parentElement;
        if (container && container.contains(b)) return b;
      }
    }
    return null;
  }

  function findApplyButton() {
    const candidates = document.querySelectorAll('button, a[role="button"]');
    for (const b of candidates) {
      if (!b.offsetParent) continue;
      if (looksLikeApplyButton(b)) return b;
    }
    return null;
  }

  // Predicate mirroring looksLikeSaveButton — used both by findApplyButton
  // (for the MutationObserver / retroactive path) and the global click
  // delegator below. Deliberately strict enough to skip "Apply filters",
  // "Apply date", "Apply promo code", etc. by requiring either an exact
  // text match or an aria-label that references the job.
  function looksLikeApplyButton(el) {
    if (!el) return false;
    // Accept <button>, role=button divs, AND plain <a> tags — LinkedIn's
    // newer rollouts render "Apply on company website" as a link that
    // opens the corp site in a new tab, not a button.
    const tag = el.tagName;
    const roleButton = el.getAttribute('role') === 'button';
    if (tag !== 'BUTTON' && tag !== 'A' && !roleButton) return false;
    const label = (el.getAttribute('aria-label') || '').trim();
    // Exact common phrasings across LinkedIn rollouts:
    //   "Apply" / "Easy Apply"
    //   "Apply to the job" / "Apply to this job" / "Apply to <company>'s job"
    //   "Easy Apply to the job" / "Easy Apply to this job"
    //   "Apply on company site" / "Apply on Company Website"
    if (/^(easy\s+)?apply$/i.test(label)) return true;
    if (/^(easy\s+)?apply\s+(to|on|for)\b/i.test(label) && /\b(job|role|company|position|website|site)\b/i.test(label)) return true;
    // Visible text — exact "Apply" or "Easy Apply" (rejects "Apply filters", etc.).
    const text = (el.innerText || el.textContent || '').trim();
    if (/^(easy\s+)?apply$/i.test(text)) return true;
    return false;
  }

  function isSaved(btn) {
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    const label = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (/^unsave/.test(label) || /\bsaved\b/.test(label)) return true;
    const text = (btn.innerText || '').trim().toLowerCase();
    if (text === 'saved' || text === 'unsave') return true;
    return false;
  }

  // Predicate for the global click delegator. Recognizes a Save/Unsave
  // button by its visible text OR its aria-label OR its SVG icon id.
  // Deliberately strict — a plain "Save" text label wins, but "Save
  // search" / "Save profile" / "Save preferences" do not match. This is
  // what carries us through LinkedIn's periodic DOM overhauls that
  // strip aria-label but keep the visible label inside nested spans.
  function looksLikeSaveButton(el) {
    if (!el) return false;
    if (el.tagName !== 'BUTTON' && el.getAttribute('role') !== 'button') return false;
    const label = (el.getAttribute('aria-label') || '').trim();
    // Accepted phrasings across LinkedIn rollouts:
    //   "Save" / "Saved" / "Unsave"
    //   "Save this job" / "Save the job" / "Unsave the job" / "Saved job"
    if (/^(save|saved|unsave)( (this|the) job| job)?$/i.test(label)) return true;
    // Some aria-labels take the form "Save Senior Engineer at Acme, job"
    // — accept when the label opens with save/unsave AND references
    // a job-role token, so we don't false-match "Save search".
    if (/^(save|unsave)\b/i.test(label) && /\b(job|role|position)\b/i.test(label)) return true;
    const text = (el.innerText || el.textContent || '').trim();
    if (/^(save|saved|unsave)$/i.test(text)) return true;
    // SVG icon fallback for icon-only buttons — LinkedIn's bookmark glyph
    // ships as an inline svg with id like "ribbon-*" / "bookmark-*".
    const svg = el.querySelector('svg[id]');
    if (svg && /^(ribbon|bookmark|save)-/i.test(svg.id)) return true;
    return false;
  }

  function isApplied() {
    // "Applied" indicator in the top-card area. LinkedIn's phrasings observed:
    //   "Applied · 5 minutes ago" / "Applied 2w ago" / "Applied on Jan 5"
    //   "You applied to this job" / "Application submitted"
    //   Standalone "Applied" pill
    // Matched per line, skipping the title line itself, so "Applied
    // Scientist" or "Applied Materials" never reads as an application.
    const h1 = document.querySelector('main h1, h1');
    if (!h1) return false;
    const topContainer = h1.closest('[componentkey], section, div');
    if (!topContainer) return false;
    const scoped = topContainer.innerText || '';
    if (scoped.length > 5000) return false;
    const title = (h1.innerText || '').trim().toLowerCase();
    return scoped.split(/\n+/).map((l) => l.trim().toLowerCase()).some((l) =>
      l && l !== title && l.length < 80 && (
        /^(✓\s*)?applied$/.test(l)
        || /^applied\s*(·|\||—|-)?\s*(on\s+\w+\s+\d|\d+\s*\w+\s+ago|just now|today|yesterday|\d+\s*(m|h|d|w|mo|yr)\b)/.test(l)
        || /\byou applied\b/.test(l)
        || /^application (was )?(submitted|sent|received)/.test(l)
      ));
  }

  // Confirmation toast, modelled on LinkedIn's own ("Thanks for the update.
  // Moved to Archived"): plain sentence, the new status as a link to the
  // job, bottom-left. Sits above where LinkedIn shows its own toast so the
  // two can appear together. Jawbs colours, not orange.
  //   showToast('text')                                   plain message
  //   showToast('Jawbs noted it. Moved to', { jobId, linkText: 'Scar' })
  //   showToast('…', { jobId, linkText, undo: true })     + an Undo button
  function showToast(text, { jobId, linkText, undo } = {}) {
    document.getElementById(TOAST_ID)?.remove();
    const t = document.createElement('div');
    t.id = TOAST_ID;
    t.setAttribute('role', 'status');
    t.style.cssText = [
      'position: fixed', 'left: 24px', 'bottom: 96px', 'z-index: 2147483647',
      'display: flex', 'align-items: center', 'gap: 10px', 'max-width: 380px',
      'padding: 12px 14px', 'background: #161E2A', 'color: #E6EDF5',
      'border: 1px solid #3B4B61', 'border-left: 4px solid #E8303A', 'border-radius: 6px',
      'font: 500 14px/1.4 system-ui, -apple-system, sans-serif',
      'box-shadow: 0 6px 20px rgba(0,0,0,0.25)',
      'opacity: 0', 'transition: opacity 200ms ease-out',
    ].join(';');
    const msg = document.createElement('span');
    msg.textContent = linkText ? `${text} ` : text;
    if (linkText && jobId) {
      const link = document.createElement('button');
      link.type = 'button';
      link.textContent = linkText;
      link.title = 'Open this job in Jawbs';
      link.style.cssText = 'all: unset; cursor: pointer; font-weight: 700; color: #22CCEE; text-decoration: underline';
      link.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'open-job-details', jobId }).catch(() => {}));
      msg.append(link);
    } else if (linkText) {
      msg.append(linkText);
    }
    // Undo the status change this toast reports. Offered for the toast's
    // life (about six seconds), then gone.
    let undoBtn = null;
    if (undo && jobId) {
      undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.textContent = 'Undo';
      undoBtn.style.cssText = 'all: unset; cursor: pointer; font-weight: 700; color: #22CCEE; padding: 0 4px';
      undoBtn.addEventListener('click', async () => {
        undoBtn.remove();
        const r = await chrome.runtime.sendMessage({ type: 'undo-status', jobId }).catch(() => null);
        showToast(r?.ok ? `Undone. Back to ${r.label}.` : "Jawbs couldn't undo that.");
      });
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Dismiss');
    close.style.cssText = 'all: unset; cursor: pointer; font-size: 18px; line-height: 1; color: #B3C0CF; padding: 0 2px';
    close.addEventListener('click', () => t.remove());
    t.append(...[msg, undoBtn, close].filter(Boolean));
    document.body.appendChild(t);
    requestAnimationFrame(() => { t.style.opacity = '1'; });
    // Stays while the pointer is on it, so the link can be reached.
    let timer;
    const arm = () => { timer = setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 250); }, 6000); };
    t.addEventListener('mouseenter', () => clearTimeout(timer));
    t.addEventListener('mouseleave', arm);
    arm();
  }

  // ---------- Status signals → service worker ----------
  //
  // Everything status-relevant becomes one 'linkedin-signal' message; the
  // service worker (lib/statuses.js#resolveTransition) decides what it
  // means. `explicit` = the user just clicked; otherwise it's state we
  // noticed on the page, which is weaker evidence.

  const recentExplicit = new Map(); // `${kind}:${jobId}` → ts
  let lastApplyClick = null;        // { jobId, at } — attributes a later confirmation

  function sendSignal(kind, jobId, { explicit = true, stage, data, method } = {}) {
    if (!jobId) return;
    const key = `${kind}:${explicit}:${jobId}`;
    if (explicit && kind !== 'apply-confirmed') {
      // Collapse double-fires (click + keyboard, nested buttons) but let a
      // real save → unsave → save sequence through.
      if (Date.now() - (recentExplicit.get(key) || 0) < 3000) return;
      recentExplicit.set(key, Date.now());
    } else {
      if (firedThisSession.has(key)) return;
      firedThisSession.add(key);
    }
    chrome.runtime.sendMessage({ type: 'linkedin-signal', kind, jobId, explicit, stage, data, method })
      .then((r) => {
        console.info('[Jawbs] signal', kind, jobId, explicit ? '' : '(observed)', stage || '', '→', r);
        // Confirm everything Jawbs recognised that the user just did, the
        // way LinkedIn confirms its own updates — including "no change",
        // so a recognised click is never indistinguishable from a missed one.
        if (r?.changed) showToast('Jawbs noted it. Moved to', { jobId, linkText: r.label, undo: true });
        else if (!explicit) return;
        else if (r?.skipped === 'not-in-archive') showToast("Jawbs noted it, but this job isn't in your Jawboard, so there's no status to change.");
        else if (r?.status) showToast('Jawbs noted it. Still', { jobId, linkText: r.label });
        else showToast(`Jawbs couldn't record that (${r?.skipped || r?.error || 'no response'}).`);
      })
      .catch((e) => console.warn('[Jawbs] signal send failed:', kind, jobId, e));
  }

  // A status-looking click we couldn't act on. Goes to the activity log
  // (Options → Activity) so a LinkedIn wording change is findable.
  const reportedUnmatched = new Set();
  function reportUnmatched(why, el) {
    const text = (el?.getAttribute?.('aria-label') || el?.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const note = `${why} · "${text}" · ${location.pathname}${location.search.slice(0, 60)}`;
    if (reportedUnmatched.has(note)) return;
    reportedUnmatched.add(note);
    console.info('[Jawbs] unmatched status click:', note, el?.outerHTML?.slice(0, 500));
    chrome.runtime.sendMessage({ type: 'linkedin-signal-unmatched', note }).catch(() => {});
  }

  function jobIdsIn(el) {
    const ids = new Set();
    const add = (v) => { if (v && /^\d+$/.test(v)) ids.add(v); };
    // Same conventions scrapeTrackerList reads: job links, data-job-id,
    // and entity URNs ("urn:li:fsd_jobPosting:123"), which some tracker
    // rows carry instead of a link.
    const nodes = [el, ...el.querySelectorAll('[data-job-id], [data-occludable-job-id], a[href*="/jobs/view/"], a[href*="currentJobId="], [data-entity-urn*="jobPosting"], [data-urn*="jobPosting"]')];
    for (const n of nodes) {
      add(n.getAttribute('data-job-id'));
      add(n.getAttribute('data-occludable-job-id'));
      add((n.getAttribute('data-entity-urn') || n.getAttribute('data-urn') || '').match(/jobPosting[:-](\d+)/i)?.[1]);
      const href = n.getAttribute('href') || '';
      add(href.match(/\/jobs\/view\/(\d+)/)?.[1]);
      add(href.match(/currentJobId=(\d+)/)?.[1]);
    }
    return ids;
  }

  // Which job does this control belong to? The nearest ancestor that
  // names exactly one job is its card (list row, tracker row, similar-job
  // tile). If we reach the detail pane's heading or a container holding
  // several jobs first, it belongs to the job open in the detail pane.
  function jobForElement(el) {
    const h1 = document.querySelector('main h1, h1');
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const ids = jobIdsIn(n);
      if (ids.size === 1) return { jobId: [...ids][0], card: n };
      if (ids.size > 1 || (h1 && n.contains(h1))) break;
    }
    return { jobId: extractJobId(location.href), card: null };
  }

  // Payload for a signal that may create an archive record: the full
  // scrape when it's the open job, otherwise a title guess from the card.
  function signalData(jobId, card) {
    if (jobId === extractJobId(location.href)) {
      const d = extractDetail();
      if (d) return d;
    }
    const link = card?.querySelector('a[href*="/jobs/view/"], a[href*="currentJobId="]');
    const title = cleanFirstLine(link?.getAttribute('aria-label') || link?.innerText || '');
    return { url: `https://www.linkedin.com/jobs/view/${jobId}/`, guess: title ? { title } : undefined };
  }

  // State visible on the open job's page, as opposed to something the
  // user just did. Skipped right after SPA navigation: LinkedIn reuses
  // the previous job's buttons for a beat, and reading them then would
  // credit job A's saved/applied state to job B.
  function checkObservedState(data) {
    if (Date.now() - lastUrlChangeAt < 1500) return;
    const jobId = data.jobId;
    if (isSaved(findSaveButton())) sendSignal('save', jobId, { explicit: false, data });

    // Easy Apply's "Your application was sent" dialog — the user just
    // finished applying, so this one counts as explicit.
    const sent = [...document.querySelectorAll('[role="dialog"]')]
      .some((d) => /\b(your )?application (was )?(sent|submitted)\b/i.test(d.innerText || ''));
    if (sent) {
      const fresh = lastApplyClick && Date.now() - lastApplyClick.at < 30 * 60_000;
      sendSignal('apply-confirmed', fresh ? lastApplyClick.jobId : jobId, { data: fresh && lastApplyClick.jobId !== jobId ? undefined : data });
    } else if (isApplied() || isApplyButtonInAppliedState(findApplyButton())) {
      sendSignal('apply-confirmed', jobId, { explicit: false, data });
    }
  }

  // ---------- LinkedIn Premium "high match" auto-trigger ----------
  //
  // When Premium shows phrasing like "Job match is high" in the top card, the
  // signal is strong enough that Jawbs runs fit analysis
  // automatically. Detection is text-based (LinkedIn's classnames are hashed)
  // but strictly scoped to the h1-inferred pane so it doesn't pick up match
  // language from other jobs on the page. Only "high" — never medium/low.

  const HIGH_MATCH_PATTERNS = [
    /job match is high/i,
    /\bhigh match\b/i,
    /\btop match\b/i,
    /you.{0,3}d be a top applicant/i,
    /excellent match/i,
    /strong match/i,
  ];

  function detectPremiumHighMatch() {
    const scope = inferJobPane();
    if (!scope) return false;
    const text = scope.innerText || '';
    if (text.length > 15000) return false; // scope too broad, probably includes sidebar
    return HIGH_MATCH_PATTERNS.some((re) => re.test(text));
  }

  function fireAutoAnalyze() {
    const data = extractDetail();
    if (!data) return;
    const key = `automatch:${data.jobId}`;
    if (firedThisSession.has(key)) return;
    firedThisSession.add(key);
    chrome.runtime
      .sendMessage({ type: 'auto-analyze-fit', data })
      .then((response) => {
        if (response?.analyzed) showToast('✓ Auto-analyzed · LinkedIn high match');
        else if (response?.skipped === 'already-analyzed') { /* silent */ }
        else if (response?.skipped === 'disabled') { /* silent */ }
        else if (response?.error) showToast(`Auto-analysis failed: ${response.error}`);
      })
      .catch(() => {});
    // Show interim toast so the user knows something is happening — the API
    // call can take a few seconds, and silence would be confusing.
    showToast('Analyzing · LinkedIn flagged this as a high match');
  }

  function isApplyButtonInAppliedState(btn) {
    if (!btn) return false;
    // Not `btn.disabled` — closed postings disable the button too.
    const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
    const text = (btn.innerText || '').trim().toLowerCase();
    return /^applied\b/.test(label) || /^applied$/.test(text);
  }

  // Fin-swim nudge lives in content/fin.js — it runs on every
  // linkedin.com page so counting isn't limited to /jobs/*. Clean up
  // any leftover pill DOM from earlier extension versions.
  const stalePill = document.getElementById('jt-jawbar-pill');
  if (stalePill) stalePill.remove();

  // ---------- LinkedIn profile-page follow-state detection ----------
  //
  // When the user visits linkedin.com/in/<handle>, sniff the profile's
  // Follow button state and report it to the SW. The SW maintains a
  // profileUrl → { following, mode } map that the Recall / Jawboard
  // people lists cross-reference at render time.
  //
  // LinkedIn shows two follow modes: "Most relevant" (default) and
  // "All" (opt-in for high signal-to-noise contacts). We try to detect
  // which one by inspecting the follow dropdown when it's rendered on
  // the page.

  async function detectAndReportFollowState() {
    if (!/\/in\/[^/]+/.test(location.pathname)) return;
    const profileUrl = normalizeProfileUrl(location.href);
    if (!profileUrl) return;

    // Follow-vs-Following state — the follow button lives in the top-card
    // action bar. We look for exact aria-label / text matches.
    let following = null; // null = couldn't determine; leave stale value alone
    let mode = null;

    const followBtn = document.querySelector(
      'button[aria-label^="Follow"], button[aria-label^="Following"], button[aria-label*="Unfollow"]'
    );
    if (followBtn) {
      const label = (followBtn.getAttribute('aria-label') || '').trim();
      const text = (followBtn.innerText || followBtn.textContent || '').trim();
      if (/^unfollow\b/i.test(label) || /^following\b/i.test(label) || /^following\b/i.test(text)) {
        following = true;
      } else if (/^follow\b/i.test(label) || /^follow\b/i.test(text)) {
        following = false;
      }
    }

    // Mode detection: LinkedIn shows the current mode in the follow
    // settings popover — usually "Most relevant" or "All". If the user
    // has opened the popover we can read it; otherwise scan for common
    // label-carrying elements. This is best-effort.
    if (following === true) {
      const modeText = Array.from(
        document.querySelectorAll(
          '[role="menuitem"][aria-checked="true"], [aria-pressed="true"], .artdeco-dropdown__item--is-selected'
        )
      )
        .map((el) => (el.innerText || el.textContent || '').trim())
        .find((t) => /^(most relevant|all)$/i.test(t));
      if (modeText) mode = /^most relevant$/i.test(modeText) ? 'most-relevant' : 'all';
    }

    if (following == null) return;
    try {
      await chrome.runtime.sendMessage({
        type: 'update-follow-state',
        profileUrl,
        following,
        mode,
      });
    } catch { /* SW asleep — will retry on next mutation */ }
  }

  if (/linkedin\.com$/.test(location.hostname) || /linkedin\.com$/.test(location.hostname.replace(/^www\./, ''))) {
    // Initial detection + a couple of re-checks to catch the follow button
    // once LinkedIn's React tree finishes rendering.
    setTimeout(() => detectAndReportFollowState().catch(() => {}), 1500);
    setTimeout(() => detectAndReportFollowState().catch(() => {}), 4000);
    // Re-check whenever the URL changes (SPA navigation between profiles).
    let lastProfileUrl = location.href;
    setInterval(() => {
      if (location.href !== lastProfileUrl) {
        lastProfileUrl = location.href;
        setTimeout(() => detectAndReportFollowState().catch(() => {}), 1200);
      }
    }, 800);
  }

  // ---------- Negative-keyword filter (dim matching job cards) ----------

  // Cache the keyword list per page load — refreshed on every scrape tick
  // if the storage changed. Keeps the SW roundtrip off the hot path.
  let cachedNegativeKeywords = null;
  let cachedDimPromotedApplied = false;
  let cachedNegativeKeywordsAt = 0;
  const NEG_KEYWORD_CACHE_MS = 30_000;

  async function getCachedNegativeKeywords() {
    if (cachedNegativeKeywords && Date.now() - cachedNegativeKeywordsAt < NEG_KEYWORD_CACHE_MS) {
      return cachedNegativeKeywords;
    }
    try {
      const r = await chrome.runtime.sendMessage({ type: 'get-negative-keywords' });
      cachedNegativeKeywords = Array.isArray(r?.data) ? r.data : [];
      cachedDimPromotedApplied = !!r?.dimPromotedApplied;
    } catch {
      cachedNegativeKeywords = [];
    }
    cachedNegativeKeywordsAt = Date.now();
    return cachedNegativeKeywords;
  }

  // Storage listener — bust the cache immediately when the user saves a
  // new keyword list, so the filter reacts without waiting for the TTL.
  chrome.storage?.onChanged?.addListener?.((changes, area) => {
    if (area === 'local' && (changes['settings.negativeKeywords'] || changes['settings.dimPromotedApplied'])) {
      cachedNegativeKeywords = null;
    }
  });

  const FILTER_MARK = 'data-jt-filtered';

  // LinkedIn's card container has changed shape several times; try the
  // stable data attribute first, then fall back to observed class patterns.
  function findJobCards() {
    const seen = new Set();
    const selectors = [
      '[data-job-id]',
      'div[data-view-name="job-search-job-card"]',
      'div.job-card-list__entity-lockup',
      'li.jobs-search-results__list-item',
      'div.scaffold-layout__list-item',
    ];
    for (const s of selectors) {
      let list;
      try { list = document.querySelectorAll(s); } catch { continue; }
      for (const el of list) {
        // Prefer the outermost list-item wrapper — that's what should get
        // dimmed. If we already saw an ancestor for this element, skip.
        const li = el.closest('li') || el;
        if (!seen.has(li)) seen.add(li);
      }
    }
    return [...seen];
  }

  async function applyNegativeKeywordFilter() {
    const keywords = await getCachedNegativeKeywords();
    // Empty list → unfilter everything from a prior run.
    if (!keywords.length && !cachedDimPromotedApplied) {
      for (const el of document.querySelectorAll(`[${FILTER_MARK}]`)) {
        clearFilterMark(el);
      }
      return;
    }
    const lowered = keywords.map((k) => k.toLowerCase());
    const cards = findJobCards();
    for (const card of cards) {
      const text = (card.innerText || card.textContent || '').toLowerCase();
      if (!text) continue;
      const hit = lowered.find((k) => text.includes(k)) || (cachedDimPromotedApplied && cardMarker(text));
      const already = card.getAttribute(FILTER_MARK);
      if (hit && !already) markFiltered(card, hit);
      else if (!hit && already) clearFilterMark(card);
    }
  }

  // LinkedIn's own "Promoted" / "Applied" lines on a card. Whole lines
  // only, so "Applied Scientist" or "Applied Materials" never match.
  function cardMarker(text) {
    for (const l of text.split(/\n+/)) {
      const t = l.trim();
      if (t === 'promoted') return 'Promoted';
      if (/^(✓\s*)?applied(\s*(·|on\b|\d|just now|today|yesterday).*)?$/.test(t)) return 'Applied';
    }
    return null;
  }

  function markFiltered(card, keyword) {
    card.setAttribute(FILTER_MARK, keyword);
    // Direct styles rather than injected CSS — cheaper and immune to
    // LinkedIn's own overrides.
    card.style.opacity = '0.35';
    card.style.filter = 'grayscale(0.7)';
    card.style.transition = 'opacity 150ms ease';
    card.title = `Hidden by Jawbs · matched "${keyword}"`;
  }
  function clearFilterMark(card) {
    card.removeAttribute(FILTER_MARK);
    card.style.opacity = '';
    card.style.filter = '';
    card.style.transition = '';
    card.title = '';
  }

  // ---------- Snapshot helper (unchanged shape) ----------

  function captureDomSnapshot() {
    const metas = {};
    document.querySelectorAll('meta[property], meta[name]').forEach((m) => {
      const k = m.getAttribute('property') || m.getAttribute('name');
      if (k && (k.startsWith('og:') || k.startsWith('twitter:') || k === 'description')) metas[k] = m.content;
    });
    const jsonLdShapes = [];
    document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
      try {
        const data = JSON.parse(s.textContent);
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          jsonLdShapes.push({ type: item?.['@type'] || '(none)', keys: item && typeof item === 'object' ? Object.keys(item) : [] });
        }
      } catch { jsonLdShapes.push({ error: 'parse failed' }); }
    });
    const componentKeys = [...new Set(
      [...document.querySelectorAll('[componentkey]')].map((e) => e.getAttribute('componentkey')).filter(Boolean)
    )].slice(0, 60);
    const withAncestry = (el) => ({
      text: (el.innerText || el.textContent || '').slice(0, 120).trim(),
      tag: el.tagName,
      classes: (el.className || '').slice(0, 100),
      componentKey: el.closest('[componentkey]')?.getAttribute('componentkey') || null,
      nearestId: el.closest('[id]')?.id || null,
    });
    return {
      url: location.href,
      docTitle: document.title,
      metas, jsonLdShapes, componentKeys,
      h1s: [...document.querySelectorAll('h1')].slice(0, 5).map(withAncestry),
      companyLinks: [...document.querySelectorAll('a[href*="/company/"]')].slice(0, 5).map(withAncestry),
      viewLinks: [...document.querySelectorAll('a[href*="/jobs/view/"]')].slice(0, 5).map((a) => ({
        href: a.href.slice(0, 200), text: (a.innerText || '').slice(0, 100),
      })),
    };
  }

  // ---------- Dispatcher ----------

  // ---------- Listing decorations ----------
  //
  // For every LinkedIn job card that we already have data on in the
  // Jawboard, inject a compact pill in the card's bottom-left corner
  // showing: status · fit · comp range · strength. Purely informational;
  // helps the user scan a results page without opening each card. Runs
  // on every scrape tick so late-loading and virtualized rows get
  // decorated. Deduped by data-jobid on the badge element so mutation
  // observers don't spam duplicates.
  const STATUS_COLORS = {
    // Jawbs status palette on the badge's dark plate: tinted chip, hue text.
    saved:                  { bg: '#2E2A47', fg: '#B9A4FF' },
    inProgressDraft:        { bg: '#3A3020', fg: '#FFB547' },
    inProgressClickedApply: { bg: '#3A3020', fg: '#FFB547' },
    applied:                { bg: '#1F2E47', fg: '#7FB0FF' },
    interviewing:           { bg: '#1C3A2D', fg: '#5EDB8A' },
    archived:               { bg: '#3D2328', fg: '#FF7373' },
    notMovingForward:       { bg: '#3D2328', fg: '#FF7373' },
    analyzed:               { bg: '#2A3442', fg: '#B3C0CF' },
  };
  // Weak / fair / strong band palette — same tokens the Jawbar meta
  // strip uses, so the mini gauges in LinkedIn cards read identically
  // to the ones in the sidepanel.
  const BAND_PALETTE = {
    weak:   { stroke: '#FF7373', track: '#4A2A33', text: '#FF9A9A' },
    fair:   { stroke: '#FFB547', track: '#4A3A24', text: '#FFC874' },
    strong: { stroke: '#5EDB8A', track: '#20473A', text: '#8AE8AB' },
  };
  const scoreBand = (score) => {
    const n = Number.isFinite(score) ? score : 0;
    if (n >= 70) return 'strong';
    if (n >= 40) return 'fair';
    return 'weak';
  };
  // Circumference for r=7: 2·π·7 ≈ 43.98. Kept as a constant so the
  // dasharray math stays consistent across gauge sizes.
  const MINI_GAUGE_CIRC = 43.98;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function miniGauge(score, tooltip) {
    if (score == null) return null;
    const n = Math.max(0, Math.min(100, Number(score) || 0));
    const dash = (n / 100) * MINI_GAUGE_CIRC;
    const band = scoreBand(n);
    const palette = BAND_PALETTE[band];
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('viewBox', '0 0 22 22');
    svg.setAttribute('role', 'img');
    if (tooltip) {
      svg.setAttribute('aria-label', tooltip);
      const t = document.createElementNS(SVG_NS, 'title');
      t.textContent = tooltip;
      svg.appendChild(t);
    }
    svg.style.cssText = 'flex-shrink: 0; display: block';
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '11'); track.setAttribute('cy', '11'); track.setAttribute('r', '7');
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke', palette.track);
    track.setAttribute('stroke-width', '3');
    svg.appendChild(track);
    const fill = document.createElementNS(SVG_NS, 'circle');
    fill.setAttribute('cx', '11'); fill.setAttribute('cy', '11'); fill.setAttribute('r', '7');
    fill.setAttribute('fill', 'none');
    fill.setAttribute('stroke', palette.stroke);
    fill.setAttribute('stroke-width', '3');
    fill.setAttribute('stroke-linecap', 'round');
    fill.setAttribute('transform', 'rotate(-90 11 11)');
    fill.setAttribute('stroke-dasharray', `${dash.toFixed(2)} ${MINI_GAUGE_CIRC}`);
    svg.appendChild(fill);
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', '11'); text.setAttribute('y', '14');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('fill', palette.text);
    text.setAttribute('font-family', 'system-ui, -apple-system, sans-serif');
    text.setAttribute('font-size', '9');
    text.setAttribute('font-weight', '600');
    // Display the RAW score (uncapped) — the arc still fills to the
    // clamped `n`, but the number in the middle tells the user the
    // true value even when it exceeds 100 (comp above target case).
    text.textContent = String(Math.round(Number(score) || 0));
    svg.appendChild(text);
    return svg;
  }

  function buildDecorationBadge(jobId, data) {
    const wrap = document.createElement('div');
    wrap.className = 'jc-decorate-badge';
    wrap.dataset.jobid = jobId;
    wrap.style.cssText = [
      'position: absolute',
      // Positioned into the empty space to the right of the company
      // logo — clear of the title, company · location line, and the
      // "Posted Xh ago" line stacked under it.
      'bottom: -14px',
      'left: 826px',
      'display: inline-flex',
      'gap: 5px',
      'align-items: center',
      'padding: 3px 6px',
      'background: #161E2A',
      'border: 1px solid #3B4B61',
      'border-radius: 4px',
      'z-index: 500',
      'font: 600 11px/1 system-ui, -apple-system, sans-serif',
      'box-shadow: 0 1px 4px rgba(0,0,0,0.25)',
      'pointer-events: auto',
    ].join(';');
    // Clicks on the badge itself shouldn't propagate to the card (which
    // would open LinkedIn's job drawer).
    wrap.onclick = (ev) => ev.stopPropagation();

    const chip = (text, bg, fg, title) => {
      const el = document.createElement('span');
      el.textContent = text;
      el.style.cssText = [
        'padding: 3px 6px',
        `background: ${bg}`,
        `color: ${fg}`,
        'border-radius: 3px',
        'letter-spacing: 0.02em',
        'white-space: nowrap',
      ].join(';');
      if (title) el.title = title;
      return el;
    };

    // Left cluster — big strength number followed by the raw shark
    // portrait. The tier-tinted halo used to sit behind the shark;
    // it was hiding most shark art (red bg on red shark, green on
    // green) so it's gone. The big score now carries the tier signal
    // via its text color; the shark reads as itself. Both are hidden
    // when the record has no strength yet, since the number is the
    // whole point.
    const STRENGTH_TIER_FG = {
      'pygmy':       '#FF7373',
      'nurse':       '#FFB547',
      'mako':        '#FFB547',
      'bull':        '#5EDB8A',
      'tiger':       '#5EDB8A',
      'great-white': '#FFB020',
    };
    if (data.strengthScore != null) {
      const strengthNum = document.createElement('span');
      strengthNum.textContent = String(Math.round(data.strengthScore));
      strengthNum.style.cssText = [
        'font: 800 18px/1 system-ui, -apple-system, sans-serif',
        `color: ${STRENGTH_TIER_FG[data.strengthTier] || '#E6EDF5'}`,
        'font-variant-numeric: tabular-nums',
        'padding: 0 2px 0 0',
      ].join(';');
      strengthNum.title = `Strength: ${data.strengthScore}/100 (${data.strengthTierLabel || data.strengthTier || 'tier'})`;
      wrap.appendChild(strengthNum);

      const sharkPath = data.strengthTierImage || 'assets/icon-48.png';
      const logo = document.createElement('img');
      logo.src = chrome.runtime.getURL(sharkPath);
      logo.alt = data.strengthTierLabel ? `${data.strengthTierLabel} shark` : '';
      logo.style.cssText = [
        'width: 22px',
        'height: 22px',
        'display: block',
        'object-fit: contain',
        'flex-shrink: 0',
      ].join(';');
      if (data.strengthTierLabel) logo.title = `${data.strengthTierLabel} shark`;
      wrap.appendChild(logo);
    }

    // Fit / Connections / Comp mini gauges — same weak/fair/strong
    // band palette + arc geometry as the Jawbar's meta strip. The
    // strength composite has been promoted to the big number on the
    // left, so it drops out of the gauge trio; connections takes its
    // slot to expose the third strength component visually.
    const fitG = miniGauge(data.fitScore, data.fitScore != null ? `Fit: ${data.fitScore}/100` : null);
    if (fitG) wrap.appendChild(fitG);
    const connG = miniGauge(
      data.connectionsScore,
      data.connectionsScore != null ? `Connections: ${data.connectionsScore}/100` : null,
    );
    if (connG) wrap.appendChild(connG);
    const compG = miniGauge(data.compScore, data.compScore != null ? `Comp vs target: ${data.compScore}/100` : null);
    if (compG) wrap.appendChild(compG);

    // Status pill. Skip when the record is only 'analyzed' — that state
    // means we glanced at it but no LinkedIn action; nothing worth
    // shouting about. `data.status` is the raw internal code; the
    // service worker also sends `statusLabel` for display.
    if (data.status && data.status !== 'analyzed') {
      const c = STATUS_COLORS[data.status] || STATUS_COLORS.analyzed;
      wrap.appendChild(chip(
        (data.statusLabel || data.status).toUpperCase(),
        c.bg, c.fg,
        `Status: ${data.statusLabel || data.status}`,
      ));
    }

    // If only the logo was appended (no data chips at all), drop the
    // badge — a lone icon with nothing else doesn't help the user.
    return wrap.children.length > 1 ? wrap : null;
  }
  // Best-effort card-container lookup. LinkedIn uses different
  // wrappers on tracker (`li`), my-items (`article`), search results
  // (`div[data-occludable-job-id]` and other div-based containers),
  // and collections. The generic `.closest()` list catches all of
  // those; the div selectors handle current search-results markup;
  // last-resort we walk up until we find any block-level ancestor
  // that isn't the anchor itself.
  function findCardContainer(el) {
    return el.closest(
      'li, article, [role="listitem"], [componentkey],'
      + ' div[data-occludable-job-id],'
      + ' div[data-job-id],'
      + ' div.job-card-container,'
      + ' div[class*="job-card"],'
      + ' div[class*="jobs-search-results__list-item"]'
    ) || el.closest('div');
  }
  // Jobs not in the archive get no badge, so without this every observer
  // tick asked the worker about them again.
  // ponytail: fixed 30s retry, so a job archived elsewhere badges up to 30s late.
  const undecoratedAt = new Map();
  const UNDECORATED_RETRY_MS = 30_000;
  async function injectListingDecorations() {
    // Collect EVERY (container, jobId) pair on the page. LinkedIn's
    // tracker renders each job in two DOM containers (an expanded card
    // view and a table-row view), and both are often visible at once —
    // decorating every container yielded two badges per row. Below we
    // collect all candidates, then pick ONE visible container per jobId
    // (first with non-zero layout box wins).
    const pairs = []; // [container, jobId] pairs, deduped by container
    const seenContainers = new WeakSet();
    const noteCard = (jobId, card) => {
      if (!jobId || !/^\d+$/.test(jobId)) return;
      if (!card) return;
      if (seenContainers.has(card)) return;
      seenContainers.add(card);
      pairs.push([card, jobId]);
    };
    for (const anchor of document.querySelectorAll('a[href*="/jobs/view/"]')) {
      const m = anchor.href.match(/\/jobs\/view\/(\d+)/);
      if (!m) continue;
      noteCard(m[1], findCardContainer(anchor));
    }
    for (const el of document.querySelectorAll('[data-job-id]')) {
      const id = el.getAttribute('data-job-id');
      noteCard(id, findCardContainer(el) || el);
    }
    for (const el of document.querySelectorAll('[data-occludable-job-id]')) {
      const id = el.getAttribute('data-occludable-job-id');
      noteCard(id, findCardContainer(el) || el);
    }
    for (const el of document.querySelectorAll('[data-entity-urn*="jobPosting"], [data-urn*="jobPosting"]')) {
      const raw = el.getAttribute('data-entity-urn') || el.getAttribute('data-urn') || '';
      const m = raw.match(/jobPosting[:\-](\d+)/i);
      if (!m) continue;
      noteCard(m[1], findCardContainer(el) || el);
    }
    if (!pairs.length) return;

    // Pick a single container per jobId. Prefer the first candidate
    // whose bounding box is non-zero (i.e. actually laid out); fall
    // back to the first candidate otherwise so virtualized-but-known
    // rows still get a badge queued for when they scroll into view.
    const chosen = new Map(); // jobId → container
    const isLaidOut = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const [card, jobId] of pairs) {
      if (chosen.has(jobId)) {
        const cur = chosen.get(jobId);
        if (!isLaidOut(cur) && isLaidOut(card)) chosen.set(jobId, card);
        continue;
      }
      chosen.set(jobId, card);
    }
    const jobIds = new Set(chosen.keys());

    // Filter to containers that don't already have a badge for that
    // jobId. Also strip any stray sibling badges for the same jobId
    // that live on the OTHER container (the one we didn't pick) so we
    // never end up with two badges per row.
    const needs = [];
    for (const [jobId, card] of chosen) {
      // Remove badges anywhere else in the document that carry this
      // jobId — leftover from an earlier tick that decorated both
      // containers before this dedup pass existed.
      for (const stray of document.querySelectorAll(`.jc-decorate-badge[data-jobid="${jobId}"]`)) {
        if (!card.contains(stray)) stray.remove();
      }
      const existing = card.querySelector(`.jc-decorate-badge[data-jobid="${jobId}"]`);
      if (!existing) {
        if (Date.now() - (undecoratedAt.get(jobId) || 0) > UNDECORATED_RETRY_MS) needs.push([card, jobId]);
        continue;
      }
      // Guard against LinkedIn virtualization moving DOM out from under
      // an existing badge — re-inject fresh if it's detached.
      if (existing.parentElement === card || card.contains(existing)) continue;
      existing.remove();
      needs.push([card, jobId]);
    }
    if (!needs.length) return;

    let payload;
    try {
      payload = await chrome.runtime.sendMessage({
        type: 'get-listing-decorations',
        jobIds: Array.from(jobIds),
      });
    } catch (e) {
      console.warn('[Jawbs decorate] SW call failed:', e.message);
      return;
    }
    const decorations = payload?.decorations || {};
    let injected = 0;
    for (const [card, jobId] of needs) {
      const data = decorations[jobId];
      if (!data) { undecoratedAt.set(jobId, Date.now()); continue; }
      const badge = buildDecorationBadge(jobId, data);
      if (!badge) continue;
      if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
      card.appendChild(badge);
      injected++;
    }
    console.info('[Jawbs decorate]', {
      containersSeen: pairs.length,
      chosenContainers: chosen.size,
      uniqueJobIds: jobIds.size,
      knownInArchive: Object.keys(decorations).length,
      injected,
    });
  }

  function runNow() {
    const url = location.href;
    // During a full LinkedIn sync we still want the scrape to run (so the
    // walker gets fresh job lists) but we DO want to skip DOM injections —
    // pills flying in mid-walk are visual noise for the user watching the
    // tab, and they can interfere with pagination. `window.__JT_SYNCING__`
    // is set by the walk-tracker-full handler below.
    const suppressInjections = !!window.__JT_SYNCING__;
    // (Fin-swim nudge moved to content/fin.js — runs on every
    // linkedin.com URL, not just /jobs/*.)

    // Apply negative-keyword filter on search-results pages. Runs every
    // scrape tick so late-loading cards get evaluated too. Skipped on
    // non-search URLs so we don't touch feed / profile / etc.
    if (!suppressInjections && isSearchResultsUrl(url)) {
      applyNegativeKeywordFilter().catch(() => {});
      // Report the search to the SW for the recent-searches list —
      // guarded per-URL by lastReportedSearchUrl so the 500ms poller
      // doesn't spam duplicates on the same page.
      if (lastReportedSearchUrl !== url) {
        lastReportedSearchUrl = url;
        chrome.runtime.sendMessage({ type: 'search-detected', url }).catch(() => {});
      }
    }

    // Decorate any recognized job cards with a status/fit/comp/strength
    // badge before touching the URL-specific branches — the detail
    // branch below early-returns on a search-results URL where
    // extractDetail can't pin down a focused job, and the decoration
    // pass needs to keep running for the visible list on that URL.
    // Skipped during a full sync (the walker's own tab shouldn't be
    // decorated mid-flight). Async fire-and-forget; failures are
    // swallowed inside the injector.
    if (!suppressInjections) {
      injectListingDecorations().catch(() => {});
    }

    if (isJobDetailUrl(url)) {
      const data = extractDetail();
      if (!data) return;
      const isNew = data.jobId !== lastJobId;
      lastJobId = data.jobId;
      // Every observer tick lands here; send only when something changed.
      // capturedAt/updatedAt are stamped per scrape, so they're left out.
      const sig = JSON.stringify(data, (k, v) => (k === 'capturedAt' || k === 'updatedAt' ? undefined : v));
      if (isNew || sig !== lastSentSig) {
        lastSentSig = sig;
        chrome.runtime.sendMessage({ type: 'job-detected', data, isNew }).catch(() => {});
      }
      if (!suppressInjections) {
        // Clean up any leftover launch-button from earlier extension
        // versions that used to inject a floating "Open in Jawb
        // Thresher" bubble. The Details button in the Jawbar covers
        // the same intent now.
        const stale = document.getElementById('jc-launch-btn');
        if (stale) stale.remove();
        checkObservedState(data);
        if (detectPremiumHighMatch()) fireAutoAnalyze();
      }
    } else if (isTrackerUrl(url)) {
      const jobs = scrapeTrackerList();
      const stage = detectTrackerStage();
      // Fingerprint by stage + the exact set of jobIds — catches
      // pagination even when the count stays the same across pages.
      const fingerprint = `${stage}|${jobs.map((j) => j.jobId).sort().join(',')}`;
      if (fingerprint !== lastTrackerFingerprint) {
        // The tab a job is listed under now sets its status, so a list must
        // never be credited to the wrong tab. On a tab switch the URL
        // changes before LinkedIn swaps the rows; hold off until (a) no
        // row is left over from the previously reported tab and (b) two
        // consecutive passes agree.
        const staleRows = lastTrackerSent && lastTrackerSent.stage !== stage
          && jobs.some((j) => lastTrackerSent.ids.has(j.jobId));
        if (staleRows || fingerprint !== pendingTrackerFingerprint) {
          pendingTrackerFingerprint = fingerprint;
          clearTimeout(trackerRetick);
          // Rows that never clear (10s) mean the job really is listed under
          // both tabs — leave it to a full sync rather than guess.
          if (!staleRows || Date.now() - lastUrlChangeAt < 10_000) trackerRetick = setTimeout(runNow, 900);
        } else {
          lastTrackerFingerprint = fingerprint;
          lastTrackerSent = { stage, ids: new Set(jobs.map((j) => j.jobId)) };
          chrome.runtime.sendMessage({ type: 'tracker-list', jobs, url, stage })
            .then((r) => {
              if (r?.moved) showToast(`Jawbs updated ${r.moved} job${r.moved === 1 ? '' : 's'} to match this list.`);
            })
            .catch(() => {});
        }
      }
      // Sidepanel's "Transition to Applied on LinkedIn" workflow — if
      // a pending auto-confirm signal targets a jobId visible on the
      // clicked_apply stage, walk to its row and click the Yes button.
      if (pendingAutoConfirm && /[?&]stage=clicked_apply\b/.test(location.search)) {
        tryAutoConfirmClick();
      }
      if (!suppressInjections) {
        // Backfill sync pill removed — use the Jawboard's "Thresh" button
        // instead. Tracker-list detection still fires so the SW can update
        // tracker state, but no on-page button is injected. Belt-and-
        // suspenders: strip a stale pill left by an older content script,
        // and strip any Careers Site buttons injected by prior versions.
        document.getElementById(BACKFILL_BUTTON_ID)?.remove();
        document.querySelectorAll('.jc-careers-btn').forEach((el) => el.remove());
      }
    }
  }

  // Locate the target jawb row on the clicked_apply tracker page and
  // programmatically click its "Did you finish applying? → Yes" button.
  // Called on every runNow tick while pendingAutoConfirm is set; retries
  // until success or deadline. LinkedIn's SPA hydrates the tracker list
  // asynchronously after page load, so the first few ticks will find no
  // matching row — that's expected. Once we find + click, we null the
  // signal so we don't fire again on the same page.
  function tryAutoConfirmClick() {
    if (!pendingAutoConfirm) return;
    if (Date.now() > pendingAutoConfirm.deadline) {
      console.warn('[Jawbs] auto-confirm timed out for', pendingAutoConfirm.jobId);
      pendingAutoConfirm = null;
      return;
    }
    const jobId = pendingAutoConfirm.jobId;
    const link = document.querySelector(`a[href*="/jobs/view/${jobId}"]`);
    if (!link) return; // row hasn't hydrated yet — try again next tick
    // Walk up the ancestor chain looking for the enclosing card that also
    // contains the "Did you finish applying?" prompt + Yes/No buttons.
    // LinkedIn's utility class names are hashed, so anchoring on the
    // prompt text is the stable anchor.
    let container = link;
    let yesBtn = null;
    for (let depth = 0; depth < 12 && container; depth++) {
      const prompt = Array.from(container.querySelectorAll('p'))
        .find((p) => /did you finish applying/i.test(p.textContent || ''));
      if (prompt) {
        for (const btn of container.querySelectorAll('button')) {
          const label = (btn.textContent || '').trim();
          if (/^Yes$/i.test(label)) { yesBtn = btn; break; }
        }
        if (yesBtn) break;
      }
      container = container.parentElement;
    }
    if (!yesBtn) return; // prompt not in DOM yet or structure changed
    // Scroll the row into view before clicking so the user visually sees
    // which row moved. LinkedIn removes the card from the clicked_apply
    // list after confirmation, which is the "it worked" signal.
    const row = link.closest('li, article, [role="listitem"], [componentkey]');
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    yesBtn.click();
    console.info('[Jawbs] auto-confirmed applied on LinkedIn tracker', jobId);
    pendingAutoConfirm = null;
    // Close the tracker tab after LinkedIn's had time to process the
    // click server-side. Returns the user's attention to the sidepanel
    // of the jawb they were viewing. Wait up to 3s for the row to
    // disappear (LinkedIn's own confirmation that the state change
    // stuck) and then close; if it hasn't disappeared by then, close
    // anyway so we don't leave the tab hanging on a slow network.
    (async () => {
      const start = Date.now();
      while (Date.now() - start < 3000) {
        await new Promise((r) => setTimeout(r, 200));
        if (!document.querySelector(`a[href*="/jobs/view/${jobId}"]`)) break;
      }
      chrome.runtime.sendMessage({ type: 'close-my-tab' }).catch(() => {});
    })();
  }

  // Debounce with a MAX-WAIT ceiling. Plain trailing-edge debounce breaks
  // on LinkedIn because the SPA never stops mutating the DOM (live signals,
  // tracking pixels, lazy-loaded chrome) — the timer keeps sliding forward
  // and runNow never fires for a newly-opened job. The max-wait ensures a
  // scrape happens within MAX_WAIT_MS of the first scheduleWork call
  // regardless of continued mutations.
  const MAX_WAIT_MS = 2000;
  let maxWaitTimer = null;

  function scheduleWork() {
    clearTimeout(extractTimer);
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        clearTimeout(extractTimer);
        runNow();
      }, MAX_WAIT_MS);
    }
    extractTimer = setTimeout(() => {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
      runNow();
    }, DEBOUNCE_MS);
  }

  // Fast-path for URL changes — bypass the debounce entirely so a fresh job
  // gets a scrape attempt within ~50ms, and schedule follow-up scrapes to
  // catch late-loading DOM content.
  function scheduleWorkImmediate() {
    clearTimeout(extractTimer);
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
    extractTimer = setTimeout(runNow, 50);
    // Two follow-up passes: 800ms catches most first-render, 2000ms catches
    // slow API responses (recruiter block, applicant count etc.).
    setTimeout(runNow, 800);
    setTimeout(runNow, 2000);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'rescrape') {
      lastJobId = null;
      lastTrackerFingerprint = '';
      scheduleWork();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'capture-dom-snapshot') {
      try { sendResponse({ ok: true, snapshot: captureDomSnapshot() }); }
      catch (e) { sendResponse({ ok: false, error: e.message }); }
      return false;
    }
    if (msg?.type === 'get-tracker-list') {
      sendResponse({ ok: true, jobs: scrapeTrackerList(), stage: detectTrackerStage(), url: location.href });
      return false;
    }
    if (msg?.type === 'walk-connections-modal') {
      // Runs the on-demand full extraction: click "Show all" → wait → scrape
      // three sub-sections → close modal. Returns { tier, preview, detail }.
      (async () => {
        try {
          const warmth = await walkConnectionsModal();
          sendResponse({ ok: true, warmth });
        } catch (e) {
          sendResponse({ ok: false, error: e.message });
        }
      })();
      return true;
    }
    if (msg?.type === 'find-tracker-row') {
      // "Find on LinkedIn" flow — the user's on the Jawboard, clicks the
      // magnifier for a job, and this handler walks the current tracker
      // stage until it finds the job's row, then scrolls to it and flashes
      // a highlight ring. Tries `hintPage` first (the page the walker
      // recorded the job on during the last sync); on a miss, restarts from
      // page 1 and walks forward.
      (async () => {
        window.__JT_SYNCING__ = true;
        removeAllInjections();
        try {
          const r = await findTrackerRow(String(msg.jobId), Number(msg.hintPage) || 0);
          sendResponse({ ok: true, ...r });
        } catch (e) {
          sendResponse({ ok: false, error: e.message });
        } finally {
          window.__JT_SYNCING__ = false;
        }
      })();
      return true;
    }
    if (msg?.type === 'walk-tracker-full') {
      // Async: scrape → scroll/load-more → repeat until no new jobs.
      // Works for both LinkedIn's infinite-scroll and "Show more" button
      // layouts. Bounded by maxIters as a safety.
      (async () => {
        window.__JT_SYNCING__ = true;
        // Remove any already-injected pills so the sync visually looks like
        // a clean walk of LinkedIn's real UI, not our decorated version.
        removeAllInjections();
        try {
          const jobs = await walkTrackerFull(msg.maxIters || 20, msg.waitMs || 1200);
          // Peel the diagnostic array off before responding — arrays
          // don't carry custom props through structured-cloning.
          const diagnostic = jobs._diagnostic || [];
          delete jobs._diagnostic;
          // Grab the per-stage counts LinkedIn shows in its tab bar
          // (e.g. "Saved · 47", "Applied · 123"). Same on every stage
          // page — sending them with every walk lets the SW pick up
          // the most-recent snapshot for verification.
          const stageCounts = scrapeStageCounts();
          // Fold scraper diagnostics into the walk diagnostic array so
          // they cross the sendResponse boundary (custom props on plain
          // objects don't survive structured-clone).
          if (stageCounts._diag?.length) diagnostic.push(...stageCounts._diag);
          const cleanCounts = { ...stageCounts };
          sendResponse({ ok: true, jobs: [...jobs], stage: detectTrackerStage(), url: location.href, diagnostic, stageCounts: cleanCounts });
        } catch (e) {
          sendResponse({ ok: false, error: e.message });
        } finally {
          window.__JT_SYNCING__ = false;
          // Let the next natural mutation observer tick re-inject the pills;
          // no explicit re-add here so we don't race with LinkedIn's own
          // post-scroll DOM churn.
        }
      })();
      return true;
    }
    return false;
  });

  // Tracker walker — tries every reasonable pagination strategy per
  // iteration and always logs so we can see what happened when it fails.
  //
  // Strategies attempted, in order per iteration:
  //   1. Scroll every scrollable container (window + inner overflow:auto
  //      divs) to their bottom — infinite-scroll views load new cards
  //      that way, and inner containers are common in LinkedIn's layout.
  //   2. Click any "Show more" / "Load more" / "See more" button.
  //   3. Click the pagination Next control (button or anchor) using a
  //      full pointer-event sequence — React handlers on LinkedIn's
  //      newer controls ignore a naive .click().
  //   4. If a Next anchor exists with href, also fire pushState — some
  //      LinkedIn views drive nav that way.
  //
  // Progress is verified by comparing the visible-jobId fingerprint
  // before vs after the wait; if nothing changed, we still count the
  // iteration as "attempted" but bail after two flat ones in a row.
  // When we give up without finding all jobs, dump the pagination
  // region's outerHTML to the console so we can name the actual
  // control and add its selector next iteration.
  async function walkTrackerFull(maxIters, waitMs) {
    // Walk every page of a LinkedIn tracker stage by clicking the
    // Next button until it goes away.
    //
    // LinkedIn's tracker paginator (as of this rev) uses <button>
    // elements with obfuscated class names but stable `data-testid`
    // attributes. Anchors are not used — there are no hrefs to
    // harvest, so URL-based pagination is impossible. Click-based
    // navigation IS the only option.
    //
    // Stable selectors (from live DOM inspection):
    //   [data-testid="pagination-controls-next-button-visible"] — Next present
    //   [data-testid="pagination-controls-next-button-hidden"]  — last page
    //   [data-testid="pagination-controls-list"]                — the <ul>
    //   [data-testid="pagination-indicator-N"]                  — page N (0-idx)
    //   [aria-current="true"]                                    — current page
    //
    // Click uses a full pointer-event sequence (simulateClick) — a
    // bare .click() no-ops on LinkedIn's React buttons.
    const diagnostic = [];
    const log = (...args) => {
      const line = args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
      diagnostic.push(line);
      console.info('[Jawbs walker]', ...args);
    };
    log(`walking ${location.href}`);

    const seen = new Map(); // jobId → job
    let currentPage = 1; // walker's 1-indexed page counter; captureVisible stamps this
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Scrape whatever rows are currently in the DOM, deduped into
    // `seen`, tagged with the tracker page they were first spotted
    // on. The page hint feeds the "Find on LinkedIn" lookup path so a
    // subsequent search can jump straight to that page instead of
    // walking every stage. Returns count added this call.
    const captureVisible = () => {
      let added = 0;
      for (const j of scrapeTrackerList()) {
        const id = String(j.jobId);
        if (seen.has(id)) continue;
        seen.set(id, { ...j, pageIndex: currentPage });
        added++;
      }
      return added;
    };
    // LinkedIn's tracker list is virtualized — only rows in the
    // current viewport are in the DOM. Rows that scroll out of view
    // get UNMOUNTED. A single scroll-to-bottom then scrape strategy
    // misses everything that scrolled off the top.
    //
    // Correct approach: incrementally scroll from top to bottom, calling
    // captureVisible() at every step so the accumulated `seen` map
    // contains rows from every viewport window. Loop the full pass
    // until it adds nothing (list fully collected).
    const hydrateAndCollect = async () => {
      const containers = findScrollableContainers();
      const scrollAll = (y) => {
        for (const el of containers) el.scrollTop = y === Infinity ? el.scrollHeight : y;
        window.scrollTo({ top: y === Infinity ? document.documentElement.scrollHeight : y, behavior: 'auto' });
      };
      const stepEl = containers[0] || document.scrollingElement || document.documentElement;
      const viewport = stepEl.clientHeight || window.innerHeight || 600;
      const stepPx = Math.max(300, viewport - 120);
      log(`hydrateAndCollect: ${containers.length} scroll container(s), stepEl.scrollHeight=${stepEl.scrollHeight}, viewport=${viewport}`);
      // Up to 5 full passes; break early when a pass adds nothing.
      // Bounded so an unresponsive page can't spin forever.
      for (let pass = 0; pass < 5; pass++) {
        let addedThisPass = 0;
        scrollAll(0);
        await sleep(200);
        addedThisPass += captureVisible();
        // Re-read scrollHeight per iteration — virtualized lists can
        // grow as we scroll (dynamic height insertions).
        for (let y = stepPx; y < stepEl.scrollHeight + viewport; y += stepPx) {
          scrollAll(y);
          await sleep(180);
          addedThisPass += captureVisible();
        }
        scrollAll(Infinity);
        await sleep(280);
        addedThisPass += captureVisible();
        log(`hydrateAndCollect: pass=${pass} added=${addedThisPass} seen=${seen.size}`);
        if (addedThisPass === 0) break;
      }
    };

    for (let page = 1; page <= maxIters; page++) {
      currentPage = page;
      // Wait for the list to stop growing before scraping. On slower
      // pages the DOM still hydrates rows after nav completes;
      // scraping too early drops rows silently.
      await waitForListStable(waitMs);
      const beforeCount = seen.size;
      await hydrateAndCollect();
      const added = seen.size - beforeCount;
      const s = { count: added, added, fingerprint: '' };
      log(`page ${page}: new=${added}, total=${seen.size}`);

      // Find the Next button — the stable data-testid is the only
      // reliable selector, but keep our older selectors as fallback
      // in case LinkedIn changes the testid.
      const next = findNextPagerButton();
      if (!next) {
        log(`no Next button found; stopping at page ${page}`);
        // Only dump diagnostic when we truly failed to find pagination
        // on a page that has jobs (implying pagination should exist).
        if (page === 1 && s.count >= 25) dumpPaginationArea(log);
        break;
      }
      log(`clicking Next: ${outer(next)}`);
      const beforeCurrent = getCurrentPageIndex();
      // Some layouts require the button to be scrolled into view before
      // it accepts events.
      try { next.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch {}
      simulateClick(next);
      // Wait for LinkedIn's OWN page indicator to change — the
      // aria-current="true" pagination-indicator button flips to the
      // new page number when the transition completes. This is way
      // more reliable than watching the job list fingerprint, which
      // flickers through loading-skeleton states mid-transition.
      const advanced = await waitForPageIndexChange(beforeCurrent, waitMs);
      if (!advanced) {
        log(`Next click did not advance the page indicator (was ${beforeCurrent}) within ${waitMs}ms — stopping`);
        break;
      }
      // After the indicator flips, wait for the list to STABILIZE —
      // same jobId fingerprint for two consecutive polls — so we don't
      // scrape mid-render skeletons on the next iteration.
      await waitForListStable(waitMs);
      log(`page indicator advanced from ${beforeCurrent} → ${getCurrentPageIndex()}`);
    }

    const all = Array.from(seen.values());
    log(`walk complete: ${all.length} total jobIds captured`);
    all._diagnostic = diagnostic;
    return all;
  }

  // Locate a single job row inside the current tracker stage. If
  // `hintPage` is > 1 we try that page first (hint recorded during
  // the last sync). On a miss we walk forward from the current page
  // one Next-click at a time until the row is found or Next runs
  // out. When found, scrolls the row into view and flashes an
  // outline so the user's eye lands on it.
  async function findTrackerRow(jobId, hintPage) {
    const diagnostic = [];
    const log = (...args) => {
      const line = args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
      diagnostic.push(line);
      console.info('[Jawbs find]', ...args);
    };
    log(`finding jobId=${jobId} hintPage=${hintPage} on ${location.href}`);

    const MAX_PAGES = 60;
    const WAIT_MS = 8000;

    const findRowEl = () => {
      // The scraper accepts multiple layouts (view links, data-job-id,
      // entity-urn). Mirror those here so we can locate the row's
      // container element regardless of which layout is live.
      const q = [
        `a[href*="/jobs/view/${jobId}"]`,
        `[data-job-id="${jobId}"]`,
        `[data-entity-urn*="jobPosting:${jobId}"]`,
        `[data-entity-urn*="jobPosting-${jobId}"]`,
        `[data-urn*="jobPosting:${jobId}"]`,
        `a[href*="currentJobId=${jobId}"]`,
      ];
      for (const sel of q) {
        const hit = document.querySelector(sel);
        if (!hit) continue;
        const row = hit.closest('li, article, [role="listitem"], [componentkey]') || hit;
        return row;
      }
      return null;
    };

    const scanCurrentPage = async () => {
      // Reuse the same virtualization-defeating scroll pattern as the
      // sync walker: incremental scroll passes, checking after each.
      const containers = findScrollableContainers();
      const scrollAll = (y) => {
        for (const el of containers) el.scrollTop = y === Infinity ? el.scrollHeight : y;
        window.scrollTo({ top: y === Infinity ? document.documentElement.scrollHeight : y, behavior: 'auto' });
      };
      const stepEl = containers[0] || document.scrollingElement || document.documentElement;
      const viewport = stepEl.clientHeight || window.innerHeight || 600;
      const stepPx = Math.max(300, viewport - 120);
      for (let pass = 0; pass < 3; pass++) {
        scrollAll(0);
        await new Promise((r) => setTimeout(r, 200));
        if (findRowEl()) return findRowEl();
        for (let y = stepPx; y < stepEl.scrollHeight + viewport; y += stepPx) {
          scrollAll(y);
          await new Promise((r) => setTimeout(r, 180));
          const row = findRowEl();
          if (row) return row;
        }
        scrollAll(Infinity);
        await new Promise((r) => setTimeout(r, 260));
        const last = findRowEl();
        if (last) return last;
      }
      return null;
    };

    const jumpToPage = async (targetPage) => {
      // Prefer the numbered pagination-indicator when it's visible —
      // one click, no repeated Next presses. Fallback is a bounded
      // series of Next-clicks (works when the target page is beyond
      // the visible indicator window).
      const zeroIdx = targetPage - 1;
      const indicator = document.querySelector(`button[data-testid="pagination-indicator-${zeroIdx}"]`);
      if (indicator) {
        const before = getCurrentPageIndex();
        try { indicator.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch {}
        simulateClick(indicator);
        await waitForPageIndexChange(before, WAIT_MS);
        await waitForListStable(WAIT_MS);
        return getCurrentPageIndex() === zeroIdx;
      }
      // No visible indicator for targetPage — click Next until we
      // reach it, or Next disappears.
      let safety = MAX_PAGES;
      while (getCurrentPageIndex() < zeroIdx && safety-- > 0) {
        const next = findNextPagerButton();
        if (!next) return false;
        const before = getCurrentPageIndex();
        try { next.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch {}
        simulateClick(next);
        const ok = await waitForPageIndexChange(before, WAIT_MS);
        if (!ok) return false;
        await waitForListStable(WAIT_MS);
      }
      return getCurrentPageIndex() === zeroIdx;
    };

    // Try the hint page first.
    if (hintPage && hintPage > 1) {
      log(`trying hint page ${hintPage}`);
      const ok = await jumpToPage(hintPage);
      if (ok) {
        const row = await scanCurrentPage();
        if (row) {
          highlightRow(row);
          return { found: true, page: hintPage, viaHint: true, diagnostic };
        }
        log(`hint miss on page ${hintPage} — falling back to walk from page 1`);
      } else {
        log(`could not reach hint page ${hintPage} — falling back to walk from page 1`);
      }
    }

    // Walk from page 1 forward.
    await jumpToPage(1);
    for (let page = 1; page <= MAX_PAGES; page++) {
      await waitForListStable(WAIT_MS);
      const row = await scanCurrentPage();
      if (row) {
        highlightRow(row);
        return { found: true, page, viaHint: false, diagnostic };
      }
      const next = findNextPagerButton();
      if (!next) {
        log(`no Next button on page ${page} — job not found`);
        return { found: false, pagesScanned: page, diagnostic };
      }
      const before = getCurrentPageIndex();
      try { next.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch {}
      simulateClick(next);
      const advanced = await waitForPageIndexChange(before, WAIT_MS);
      if (!advanced) {
        log(`Next click did not advance on page ${page} — stopping`);
        return { found: false, pagesScanned: page, diagnostic };
      }
    }
    return { found: false, pagesScanned: MAX_PAGES, diagnostic };
  }

  // Scroll a found row into view and flash a coloured outline so the
  // user's eye lands on it. Uses the Web Animations API — no
  // stylesheet injection needed, animation cleans up after itself.
  function highlightRow(row) {
    try { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {}
    try {
      row.animate([
        { boxShadow: '0 0 0 0 rgba(245,147,32,0.0)', outline: '3px solid rgba(245,147,32,0.0)' },
        { boxShadow: '0 0 0 6px rgba(245,147,32,0.55)', outline: '3px solid rgba(245,147,32,0.95)' },
        { boxShadow: '0 0 0 0 rgba(245,147,32,0.0)', outline: '3px solid rgba(245,147,32,0.0)' },
        { boxShadow: '0 0 0 6px rgba(245,147,32,0.55)', outline: '3px solid rgba(245,147,32,0.95)' },
        { boxShadow: '0 0 0 0 rgba(245,147,32,0.0)', outline: '3px solid rgba(245,147,32,0.0)' },
      ], { duration: 3200, iterations: 1, easing: 'ease-out' });
    } catch {
      // Fallback if animate() isn't supported.
      row.style.outline = '3px solid #F59320';
      setTimeout(() => { try { row.style.outline = ''; } catch {} }, 3200);
    }
    // Tab title flash — if the user switched to another tab while the
    // walker was searching, they'll notice the tracker tab's title
    // change in the browser tab bar. Restored after 6 seconds unless
    // LinkedIn's SPA has since replaced the title (indicating a nav).
    try {
      const original = document.title;
      const flagged = `✓ Found: ${original}`;
      document.title = flagged;
      setTimeout(() => {
        if (document.title === flagged) document.title = original;
      }, 6000);
    } catch { /* title write blocked — no-op */ }
  }

  // Which pagination page number is currently selected? LinkedIn
  // flips aria-current="true" on the numbered pagination-indicator-N
  // button when the transition to that page has committed. Reading
  // this is more reliable than fingerprint-based detection because
  // the indicator flips ONCE at the end of the transition, not mid-
  // render like the job list DOM does.
  function getCurrentPageIndex() {
    const el = document.querySelector('button[data-testid^="pagination-indicator-"][aria-current="true"]');
    if (el) {
      const t = el.getAttribute('data-testid') || '';
      const m = t.match(/-(\d+)$/);
      if (m) return parseInt(m[1], 10);
    }
    return -1;
  }

  // Wait until the current-page indicator changes from `beforeIdx`
  // (indicating LinkedIn finished the transition to a new page).
  // Polls every 150ms up to `maxMs`.
  async function waitForPageIndexChange(beforeIdx, maxMs) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      await new Promise((r) => setTimeout(r, 150));
      if (getCurrentPageIndex() !== beforeIdx) return true;
    }
    return false;
  }

  // Wait until the job list DOM stops changing — same jobId
  // fingerprint on two consecutive polls. Ceiling `maxMs` regardless.
  // Prevents scraping mid-render skeletons on the next iteration.
  async function waitForListStable(maxMs) {
    const start = Date.now();
    let last = '';
    let stableTicks = 0;
    while (Date.now() - start < maxMs) {
      await new Promise((r) => setTimeout(r, 250));
      const now = scrapeTrackerList().map((j) => j.jobId).sort().join(',');
      if (now === last && now !== '') {
        stableTicks++;
        if (stableTicks >= 2) return;
      } else {
        stableTicks = 0;
        last = now;
      }
    }
  }

  // Next-button lookup — data-testid first (LinkedIn's stable hook),
  // then aria-label/class fallbacks in case a layout changes.
  function findNextPagerButton() {
    const selectors = [
      'button[data-testid="pagination-controls-next-button-visible"]',
      'button[data-testid*="next-button-visible"]',
      'button[data-testid*="pagination"][data-testid*="next"]:not([data-testid*="hidden"])',
      'button.artdeco-pagination__button--next:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Next page" i]:not([disabled]):not([aria-disabled="true"])',
    ];
    for (const s of selectors) {
      let el;
      try { el = document.querySelector(s); } catch { continue; }
      if (!el) continue;
      if (el.disabled) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      // The "hidden" variant of the testid means we're on the last
      // page — treat as absent.
      const t = el.getAttribute('data-testid') || '';
      if (/hidden$/i.test(t)) continue;
      return el;
    }
    return null;
  }

  // Compact outerHTML sample for logs — cap at 240 chars.
  function outer(el) {
    const s = el?.outerHTML || '';
    return s.length > 240 ? s.slice(0, 240) + '…' : s;
  }

  // Find every scrollable descendant. LinkedIn frequently puts the
  // job list in a `overflow-y: auto` container instead of on the
  // window; scrolling the window in those layouts does nothing.
  function findScrollableContainers() {
    const out = [];
    // Prefer likely candidates first to keep this cheap.
    const candidates = document.querySelectorAll(
      'main, [role="main"], .scaffold-finite-scroll, ul, div[class*="list" i], div[class*="scroll" i]'
    );
    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      const canScroll = (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflow === 'auto' || style.overflow === 'scroll');
      if (!canScroll) continue;
      if (el.scrollHeight <= el.clientHeight + 20) continue;
      out.push(el);
    }
    return out;
  }

  // Full pointer-event sequence so React/synthetic-event handlers fire.
  // A bare .click() often no-ops on LinkedIn's newer controls because
  // their handlers subscribe to pointerdown/pointerup, not click.
  //
  // Important: dispatch the synthetic click OR call el.click() — never
  // both. On LinkedIn's tracker paginator, both delivering the click
  // caused a double-advance per call (the walker was hitting only
  // odd-numbered pages: 1 → 3 → 5 → …), missing every even page.
  function simulateClick(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true, cancelable: true, view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0, pointerType: 'mouse',
      pointerId: 1, isPrimary: true,
    };
    try { el.dispatchEvent(new PointerEvent('pointerover', opts)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerenter', opts)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('click', opts)); } catch {}
  }

  // Scrape the per-stage job counts LinkedIn shows in its tab bar
  // above the tracker list. Same tab bar on every stage page, so
  // whichever stage the walker landed on works.
  //
  // The tab bar renders each stage as an anchor whose href is the
  // stage-only URL (`/jobs-tracker/?stage=saved`) — NOT the paginated
  // form (`?stage=saved&page=2`) that also matches `stage=`. We had a
  // bug where pagination anchors won the "first anchor for this
  // stage" race and we'd record their page number ("2") as the stage
  // count. Guard by skipping any href with `page=` or `start=` — those
  // are always pagination, never tab-bar links.
  //
  // The count itself may live in a child badge (`<span class="…badge">`
  // or `<span aria-label="47 jobs">`) rather than the anchor's text.
  // We try structured attribute lookups first, fall back to the largest
  // integer in the anchor's text (largest — not first — because "Saved"
  // sometimes wraps as "Saved\n2\n1" where "1" is a nested icon count).
  //
  // Returns { saved: 47, clicked_apply: 3, applied: 123, ... } — keys
  // match SYNC_STAGES.key. Also returns `_diag` with per-stage debug
  // strings the SW logs to console when a count is missing or looks
  // suspicious (< 0, > 9999, etc).
  // Scrape LinkedIn's per-stage totals. As of this rev, the tracker
  // stage filter is rendered as `role="radio"` chips (NOT anchor tabs)
  // wrapping a <label> that reads e.g. "Applied · 130". The stage= URL
  // param is not present on the chip itself — we map LinkedIn's
  // display labels to our internal stage keys.
  //
  // Labels (LinkedIn) → keys (SYNC_STAGES.key):
  //   "Saved"              → saved
  //   "In Progress"        → clicked_apply
  //   "Applied"            → applied
  //   "Interview"          → interview
  //   "Archived"           → archived
  //   "Not Moving Forward" → not-moving-forward
  const STAGE_LABEL_TO_KEY = {
    'saved': 'saved',
    'in progress': 'clicked_apply',
    'applied': 'applied',
    'interview': 'interview',
    'interviewing': 'interview',
    'archived': 'archived',
    'not moving forward': 'not-moving-forward',
  };
  function scrapeStageCounts() {
    const counts = {};
    const diag = ['[scrapeStageCounts] scanning role=radio chips…'];

    // Every stage chip is a role="radio" wrapping a <label>. Grab all
    // radios and match the label text against known stage labels.
    const radios = document.querySelectorAll('[role="radio"]');
    for (const chip of radios) {
      const label = chip.querySelector('label');
      const text = ((label || chip).textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      // Format: "Applied · 130" — split on the middle dot (·, U+00B7)
      // or common alternatives (·, ·, |, -, —, ()).
      const m = text.match(/^(.+?)\s*[·|\-·–—(]\s*(\d{1,5})\)?$/);
      if (!m) {
        diag.push(`  chip text="${text}" — no "Label · N" pattern`);
        continue;
      }
      const rawLabel = m[1].trim().toLowerCase();
      const n = parseInt(m[2], 10);
      const key = STAGE_LABEL_TO_KEY[rawLabel];
      if (!key) {
        diag.push(`  chip label="${rawLabel}" count=${n} — unknown stage label`);
        continue;
      }
      diag.push(`  chip label="${rawLabel}" → key="${key}" count=${n}`);
      counts[key] = n;
    }

    diag.push(`[scrapeStageCounts] result: ${JSON.stringify(counts)}`);
    Object.defineProperty(counts, '_diag', { value: diag, enumerable: false });
    return counts;
  }

  // When the walker gives up, dump the pagination-area DOM so the
  // user (or a future debugging session) can identify LinkedIn's
  // actual pagination controls and add their selectors here.
  function dumpPaginationArea(log) {
    // Look for likely paginator containers, then log outerHTML.
    const candidates = document.querySelectorAll(
      '[class*="pagination" i], nav[aria-label*="pagination" i], ' +
      '[class*="paginator" i], [class*="page-list" i]'
    );
    if (!candidates.length) {
      log('DIAGNOSTIC: no pagination container found in DOM. Sample of bottom-of-list controls:');
      // Log all bottom-region buttons/anchors so we can see what's actually there.
      const all = Array.from(document.querySelectorAll('button, a'));
      const bottom = all.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.top > window.innerHeight * 0.5;
      }).slice(-20);
      for (const el of bottom) log(' ·', outer(el));
      return;
    }
    log(`DIAGNOSTIC: found ${candidates.length} pagination-like container(s):`);
    for (const c of candidates) log(outer(c));
  }

  // Poll URL every 500ms — LinkedIn's SPA nav sometimes doesn't fire
  // popstate; polling catches every case. Halved from 1000ms for snappier
  // detection when the user clicks a job in a list.
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      lastUrlChangeAt = Date.now();
      lastTrackerFingerprint = '';
      lastJobId = null; // force a re-emit even if jobId matches a stale value
      scheduleWorkImmediate();
    }
  }, 500);

  const observer = new MutationObserver(() => scheduleWork());
  observer.observe(document.body, { childList: true, subtree: true });

  window.addEventListener('popstate', () => { lastUrlChangeAt = Date.now(); scheduleWorkImmediate(); });

  // ---------- Click delegation: the user's own LinkedIn actions ----------
  //
  // One capture-phase listener (LinkedIn stops propagation on some
  // row-level controls). Each branch resolves WHICH job the control
  // belongs to before anything else — a Save on a list row is about that
  // row's job, not the one open in the detail pane.

  // Tracker row actions. LinkedIn's wording isn't pinned down, so this is
  // deliberately text-driven: a menu item / button naming a stage moves
  // the row's job there. A wrong guess self-corrects the next time the
  // job is seen under its real tab.
  const ACTION_STAGES = [
    [/not moving forward/i, 'not-moving-forward'],
    [/\binterview/i, 'interview'],
    [/\bin progress\b/i, 'clicked_apply'],
    [/\bapplied\b/i, 'applied'],
    [/\barchived?\b/i, 'archived'],
    [/\bsaved?\b/i, 'saved'],
  ];
  let lastTrackerRow = null; // { jobId, at } — row menus render in a portal, detached from the row

  function trackerActionStage(el) {
    const clean = (t) => (t || '').trim().replace(/\s+/g, ' ');
    const text = clean(el.innerText);
    const aria = clean(el.getAttribute('aria-label'));
    // Three shapes count as an action. A row's title link reading
    // "Applied Scientist" matches none of them.
    //   inMenu  — an entry in a row's dropdown
    //   phrased — "Move to …" / "Mark … as …" wording, visible or aria
    //             (aria-labels often carry the job title in the middle)
    //   exact   — a button whose whole label is a stage name, e.g.
    //             "Not moving forward". Stage tabs can look like this too,
    //             so the caller double-checks these (`loose`).
    const inMenu = !!el.closest('[role="menu"], [role="listbox"], [role="menuitem"], [role="option"]');
    const verb = /\b(move(d)?|mark(ed)?|change|set|add)\b.*\b(to|as)\b|^archive\b/i;
    const phrased = verb.test(text) || verb.test(aria);
    // ("Save"/"Saved" excluded: that's the bookmark toggle or a dialog's confirm button.)
    const exact = el.tagName !== 'A' && /^(in progress|applied|interview(ing|s)?|archived?|not moving forward)$/i.test(text);
    if (!inMenu && !phrased && !exact) return null;
    const label = text && text.length <= 60 ? text : aria;
    if (/^(unsave|remove)\b/i.test(label)) return { kind: 'unsave' };
    // Un-archive doesn't say where the job goes; the next tracker sighting will.
    if (/^(un-?archive|restore|undo)\b/i.test(label)) return {};
    const hit = ACTION_STAGES.find(([re]) => re.test(text)) || ACTION_STAGES.find(([re]) => re.test(aria));
    return hit ? { kind: 'tracker', stage: hit[1], loose: !inMenu && !phrased } : null;
  }

  document.addEventListener('click', (e) => {
    const onTracker = isTrackerUrl(location.href);
    // Remember which job row the user is working in, whatever they
    // clicked — the control that opens a row's menu or status dialog isn't
    // always a <button>, and the dialog itself renders outside the row.
    // Any LinkedIn page, not just the tracker: the same "Did you hear
    // back?" prompt can appear on other job lists.
    if (e.target instanceof Element) {
      const row = jobForElement(e.target);
      if (row.card) lastTrackerRow = { jobId: row.jobId, at: Date.now() };
    }
    const btn = e.target?.closest?.('button, [role="button"], [role="menuitem"], [role="option"], a[href]');
    if (!btn) return;

    // "Did you apply?" / "Did you finish applying?" → Yes. Appears on the
    // job page after an external apply and on In Progress tracker rows.
    if (/^yes$/i.test((btn.innerText || '').trim())) {
      for (let n = btn.parentElement, d = 0; n && d < 8; n = n.parentElement, d++) {
        const t = n.innerText || '';
        if (t.length > 800) break;
        if (/did you (finish )?apply|finish(ed)? applying/i.test(t)) {
          let { jobId } = jobForElement(btn);
          if (!jobId && lastApplyClick) jobId = lastApplyClick.jobId;
          if (jobId) sendSignal('apply-confirmed', jobId);
          else reportUnmatched('applied-confirm with no job', btn);
          return;
        }
      }
    }

    // LinkedIn's "update status" dialog: a radio list ("Got an interview" /
    // "Not moving forward") confirmed with Save. The Save click is the
    // action; the checked radio says which. Must run before the generic
    // Save-button branch below, which would read this as a bookmark toggle.
    if (/^save$/i.test((btn.innerText || '').trim())) {
      let group = null;
      for (let n = btn.parentElement, d = 0; n && d < 6 && !group; n = n.parentElement, d++) {
        group = n.querySelector('[role="radiogroup"]');
      }
      if (group) {
        // LinkedIn has shipped two shapes of this dialog: a div[role=radio]
        // per option carrying aria-checked, and plain <input type=radio>
        // whose <label> is empty with the option text in a sibling <p>.
        // For the second, climb from the checked input to the smallest
        // block that has text and no other option in it.
        let label = (group.querySelector('[role="radio"][aria-checked="true"]')?.innerText || '').trim();
        const input = group.querySelector('input[type="radio"]:checked');
        if (!label && input) {
          label = (document.querySelector(`label[for="${CSS.escape(input.id || ' ')}"]`)?.innerText || '').trim();
          for (let n = input.parentElement; !label && n && n !== group; n = n.parentElement) {
            if (n.querySelectorAll('input[type="radio"]').length > 1) break;
            label = (n.innerText || '').trim();
          }
        }
        const stage = /not moving forward/i.test(label) ? 'not-moving-forward'
          : /interview/i.test(label) ? 'interview' : null;
        // The dialog isn't inside the row it was opened from, so on the
        // tracker the job is the row the user last clicked in.
        // Inside a job's row → that job. Otherwise the row the user last
        // clicked in, unless this page is about one job (URL names it).
        const recentRow = lastTrackerRow && Date.now() - lastTrackerRow.at < 5 * 60_000 ? lastTrackerRow.jobId : null;
        let { jobId, card } = jobForElement(btn);
        if (!card) jobId = (onTracker ? null : extractJobId(location.href)) || recentRow;
        if (stage && jobId) sendSignal('tracker', jobId, { stage });
        else {
          // Enough context in the activity log to tell "rows have no job
          // links we can read" from "the click never happened in a row".
          const links = document.querySelectorAll('a[href*="/jobs/view/"]').length;
          const urns = document.querySelectorAll('[data-entity-urn*="jobPosting"], [data-urn*="jobPosting"]').length;
          reportUnmatched(`status dialog Save (picked "${label}", job ${jobId || 'unknown'}; ${links} job links, ${urns} job URNs on page; last row ${lastTrackerRow ? `${Math.round((Date.now() - lastTrackerRow.at) / 1000)}s ago` : 'never'})`, btn);
          showToast(jobId ? `Jawbs: didn't recognize "${label}"` : "Jawbs: couldn't tell which job this was. Status not changed.");
        }
        return;
      }
    }

    if (onTracker) {
      const { jobId, card } = jobForElement(btn);
      // Stage tabs and pagination are navigation, not row actions.
      if (!btn.closest('[role="tablist"], nav') && !/[?&](stage|cardType|page|start)=/.test(btn.getAttribute('href') || '')) {
        const action = trackerActionStage(btn);
        if (action) {
          const target = card ? jobId : (lastTrackerRow && Date.now() - lastTrackerRow.at < 60_000 ? lastTrackerRow.jobId : null);
          if (!action.kind || !target) {
            reportUnmatched(action.kind ? 'tracker action with no row' : 'tracker action not understood', btn);
          } else if (action.loose) {
            // A bare stage name could be a stage tab. A tab navigates; an
            // action leaves the URL alone.
            const href = location.href;
            setTimeout(() => { if (location.href === href) sendSignal(action.kind, target, { stage: action.stage }); }, 600);
          } else {
            sendSignal(action.kind, target, { stage: action.stage });
          }
          return;
        }
      }
    }

    if (looksLikeApplyButton(btn)) {
      const { jobId, card } = jobForElement(btn);
      if (!jobId) return;
      lastApplyClick = { jobId, at: Date.now() };
      // LinkedIn files an Apply click under "In Progress"; Applied only
      // comes from a confirmation (see checkObservedState and the Yes
      // prompt above).
      // Which door: Easy Apply or the company's own site. Recorded so
      // Jawbridge can compare reply rates between the two.
      const label = `${btn.getAttribute('aria-label') || ''} ${btn.innerText || ''}`;
      const method = /easy\s*apply/i.test(label) ? 'easy-apply' : 'company-site';
      sendSignal('apply-clicked', jobId, { data: signalData(jobId, card), method });
      return;
    }

    if (looksLikeSaveButton(btn)) {
      const { jobId, card } = jobForElement(btn);
      if (!jobId) return; // "Save" on a feed post, a search, etc.
      const data = signalData(jobId, card);
      const preSaved = isSaved(btn);
      // LinkedIn's handler runs after ours; read the result once it settles.
      setTimeout(() => {
        // React may have replaced the node. For the open job we can
        // re-find it; for a list card, a replaced button means it toggled.
        const live = btn.isConnected ? btn : (card ? null : findSaveButton());
        const postSaved = live ? isSaved(live) : !preSaved;
        if (postSaved !== preSaved) sendSignal(postSaved ? 'save' : 'unsave', jobId, { data });
        else reportUnmatched(`save click, no state change (saved=${preSaved})`, btn);
      }, 800);
      return;
    }

    const label = `${btn.getAttribute('aria-label') || ''} ${(btn.innerText || '').slice(0, 60)}`;
    if ((onTracker || isJobDetailUrl(location.href)) && btn.tagName !== 'A' && /\b(unsave|save job|save this|bookmark|easy apply|archive|not moving forward)\b/i.test(label)) {
      reportUnmatched('status-like click not recognized', btn);
    }
  }, { capture: true });

  scheduleWorkImmediate();
})();
