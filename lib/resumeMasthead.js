// The "Masthead" resume template: a dark banner with the name, headline,
// contact row and an optional photo, then a body in DM Serif / DM Sans.
// Same data as the classic layout (lib/resumeLayout.js), same selectable
// text and top-to-bottom reading order. Styles: print/print.css (.tpl-masthead).
//
// Pages: sheet one holds the banner, summary, skills, certifications and
// the first role; sheet two a slim running header, the remaining roles,
// earlier experience and education. With a one-page limit, or a single
// role, everything goes on one sheet.

import { appendMarked } from './metricMarks.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const heading = (label) => {
  const h = el('h2', 'mh-h');
  h.append(el('span', null, label), el('span', 'mh-rule'));
  return h;
};
// One section: heading plus content, so the heading sits close to its content.
const section = (parent, label) => {
  const s = el('section', 'mh-sec');
  s.append(heading(label));
  parent.append(s);
  return s;
};
const link = (href, text) => {
  const a = el('a', null, text);
  a.href = href;
  return a;
};

export function renderMasthead(root, resume, header, { pageLimit } = {}) {
  root.classList.add('tpl-masthead');
  const roles = resume.experience || [];
  const twoSheets = pageLimit !== 1 && roles.length > 1;
  const first = el('section', 'mh-page');
  first.append(banner(header, resume.headline || header.tagline));
  const body = el('div', 'mh-body');
  first.append(body);

  if (resume.summary) section(body, 'Summary').append(el('p', 'mh-summary', resume.summary));
  if (resume.skills?.length) {
    const ul = el('ul', 'mh-grid');
    for (const sk of resume.skills) ul.append(el('li', null, typeof sk === 'string' ? sk : sk?.text || ''));
    section(body, 'Skills').append(ul);
  }
  if (resume.certifications?.length) {
    const ul = el('ul', 'mh-grid');
    for (const c of resume.certifications) ul.append(el('li', null, typeof c === 'string' ? c : c?.text || ''));
    section(body, 'Certifications & Awards').append(ul);
  }
  if (roles.length) {
    const sec = section(body, 'Experience');
    sec.classList.add('mh-roles');
    for (const role of twoSheets ? roles.slice(0, 1) : roles) sec.append(article(role));
  }
  root.append(first);

  const rest = twoSheets ? roles.slice(1) : [];
  const hasTail = rest.length || resume.earlierExperience?.length || resume.education?.length;
  // Tail sections go on sheet two, or at the end of sheet one for a single sheet.
  const tail = twoSheets ? el('section', 'mh-page') : first.querySelector('.mh-body');
  if (twoSheets) {
    tail.append(runningHeader(header));
    const main = el('div', 'mh-body mh-body--two');
    tail.append(main);
    if (rest.length) {
      const sec = section(main, 'Experience, continued');
      sec.classList.add('mh-roles');
      for (const role of rest) sec.append(article(role));
    }
    fillTail(main, resume);
    root.append(tail);
  } else if (hasTail) {
    fillTail(tail, resume);
  }
}

function fillTail(into, resume) {
  if (resume.earlierExperience?.length) {
    const ul = el('ul', 'mh-lines');
    for (const r of resume.earlierExperience) {
      const li = el('li');
      const left = el('span');
      left.append(el('strong', null, [r.title, r.company].filter(Boolean).join(', ')));
      if (r.detail) left.append(` ${r.detail}`);
      if (r.location) left.append(el('span', 'mh-muted', ` · ${r.location}`));
      li.append(left, el('span', 'mh-date', r.dates || ''));
      ul.append(li);
    }
    section(into, 'Earlier Experience').append(ul);
  }
  if (resume.education?.length) {
    const ul = el('ul', 'mh-lines');
    for (const e of resume.education) {
      const li = el('li');
      const left = el('span');
      left.append(el('strong', null, e.degree || ''));
      if (e.school) left.append(`, ${e.school}`);
      li.append(left, el('span', 'mh-date', e.year || ''));
      ul.append(li);
    }
    section(into, 'Education').append(ul);
  }
}

function banner(header, title) {
  const head = el('header', 'mh-banner');
  if (header.headshot) {
    const img = el('img', header.photoTreatment === 'grayscale' ? 'mh-photo mh-photo--gray' : 'mh-photo');
    img.src = header.headshot;
    img.alt = header.name || '';
    head.append(img);
  } else head.classList.add('mh-banner--solo');
  const text = el('div', 'mh-banner__text');
  if (header.name) text.append(el('h1', null, header.name));
  if (title) text.append(el('p', 'mh-title', title));
  const contact = el('p', 'mh-contact');
  for (const t of [header.location, header.phone]) if (t) contact.append(el('span', null, t));
  if (header.email) { const s = el('span'); s.append(link(`mailto:${header.email}`, header.email)); contact.append(s); }
  for (const l of header.links || []) { const s = el('span'); s.append(link(l.url, l.label)); contact.append(s); }
  text.append(contact);
  head.append(text);
  return head;
}

function runningHeader(header) {
  const h = el('header', 'mh-running');
  h.append(el('strong', null, header.name || ''));
  const right = el('span', 'mh-running__r');
  if (header.email) right.append(link(`mailto:${header.email}`, header.email));
  if (header.phone) right.append(el('span', null, header.phone));
  right.append(el('span', 'mh-pageno', '2 / 2'));
  h.append(right);
  return h;
}

function article(role) {
  const a = el('article', 'mh-role');
  const top = el('div', 'mh-role__top');
  top.append(el('h3', null, role.title || ''), el('span', 'mh-date', role.dates || ''));
  a.append(top);
  const sub = [role.company, role.location].filter(Boolean).join(', ');
  if (sub) a.append(el('p', 'mh-role__co', sub));
  if (role.bullets?.length) {
    const ul = el('ul', 'mh-bullets');
    for (const b of role.bullets) {
      const li = el('li');
      appendMarked(li, typeof b === 'string' ? b : b?.text || '');
      ul.append(li);
    }
    a.append(ul);
  }
  return a;
}
