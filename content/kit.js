// The Jawbs kit: a small floating card on the page the user opened with
// "Open" in the Jawbar. It holds what they keep going back to the Jawbar
// for while applying: the pay answer, the resume and the cover letter.
// It is lifted over the page until they close it, and follows that tab
// from page to page (Google results, then the employer's site).
//
// Not a declared content script: the service worker injects it into the
// kit's tab only (needs the optional https://*/* grant from Open). It copies or prints; it never types into the form.

(async () => {
  if (window.top !== window || window.__jcKit) return; // injected per page load; once is enough
  window.__jcKit = true;
  let res;
  try { res = await chrome.runtime.sendMessage({ type: 'kit-for-tab' }); } catch { return; }
  let kit = res?.data;
  if (!kit) return;

  const host = document.createElement('div');
  host.id = 'jc-kit';
  // Closed, and every button ignores synthetic clicks: the pages this tab
  // visits can't read the pay answer or press Generate (an AI call).
  const root = host.attachShadow({ mode: 'closed' });
  let open = true;

  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'onclick') n.addEventListener('click', (ev) => { if (ev.isTrusted) v(ev); });
      else n.setAttribute(k, v);
    }
    n.append(...kids.filter((x) => x != null));
    return n;
  };
  // No hidden-textarea fallback: that would put the text in the page's DOM.
  async function copy(text, btn) {
    const was = btn.textContent;
    try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; } catch { btn.textContent = 'Copy failed, click again'; }
    setTimeout(() => { btn.textContent = was; }, 1500);
  }
  const copyBtn = (label, text) => { const b = el('button', { type: 'button', onclick: () => copy(text, b) }, label); return b; };
  const pdfBtn = (kind) => el('button', { type: 'button', onclick: () => chrome.runtime.sendMessage({ type: 'open-kit-pdf', kind }).catch(() => {}) }, 'PDF');
  const row = (name, ...btns) => el('div', { class: 'r' }, el('span', { class: 'n' }, name), el('span', { class: 'b' }, ...btns));

  // Not generated yet: one button makes it here (the same generation as
  // the Jawbar's), then the card offers it.
  let busy = null; let error = '';
  const genBtn = (kind, label) => {
    const b = el('button', { type: 'button', onclick: async () => {
      busy = kind; error = ''; paint();
      try {
        const r = await chrome.runtime.sendMessage({ type: 'kit-generate', kind });
        if (!r?.ok) throw new Error(r?.error || 'Failed');
        kit = r.data;
        if (kind === 'resume') chrome.runtime.sendMessage({ type: 'open-kit-pdf', kind }).catch(() => {});
      } catch (e) { error = e.message; }
      busy = null; paint();
    } }, busy === kind ? 'Generating\u2026' : label);
    if (busy) b.disabled = true;
    return b;
  };

  function paint() {
    const rows = [
      kit.pay?.number != null ? row(`Pay $${Number(kit.pay.number).toLocaleString('en-US')}`, copyBtn('Copy', String(kit.pay.number))) : null,
      kit.pay?.short ? row('Short answer', copyBtn('Copy', kit.pay.short)) : null,
      kit.resume ? row('Resume', pdfBtn('resume'), copyBtn('Copy text', kit.resume)) : row('Resume', genBtn('resume', 'Generate PDF')),
      kit.letter ? row('Cover letter', pdfBtn('letter'), copyBtn('Copy', kit.letter)) : row('Cover letter', genBtn('letter', 'Generate')),
      error ? el('div', { class: 'e' }, error) : null,
    ].filter(Boolean);
    const head = el('div', { class: 'h' },
      el('div', { class: 't' }, el('strong', {}, kit.title || 'Your application'), kit.company ? el('span', {}, kit.company) : null),
      el('button', { type: 'button', class: 'x', 'aria-label': open ? 'Collapse' : 'Expand', onclick: () => { open = !open; paint(); } }, open ? '–' : '+'),
      el('button', { type: 'button', class: 'x', 'aria-label': 'Close', onclick: () => { host.remove(); chrome.runtime.sendMessage({ type: 'kit-dismiss' }).catch(() => {}); } }, '×'));
    root.replaceChildren(el('style', {}, `
      :host{all:initial;position:fixed;top:16px;right:16px;z-index:2147483646;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
      .k{width:300px;background:#0E131B;color:#E6EDF5;border:1px solid #3B4B61;border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.45)}
      .h{display:flex;align-items:flex-start;gap:6px;padding:10px 10px 10px 12px}
      .t{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
      .t strong{font-size:14px;line-height:1.25}
      .t span{font-size:12px;color:#8C9AAD}
      .r{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-top:1px solid #2B384A}
      .n{font-weight:600}
      .b{display:flex;gap:6px;flex:none}
      button{font:600 12px/1 system-ui,sans-serif;color:#B3C0CF;background:transparent;border:1px solid #3B4B61;border-radius:4px;padding:6px 10px;cursor:pointer}
      button:hover{color:#E6EDF5;border-color:#22CCEE}
      button:disabled{opacity:.6;cursor:default}
      .e{padding:8px 12px;border-top:1px solid #2B384A;color:#FF7373;font-size:12px}
      button.x{border:0;padding:2px 7px;font-size:18px;line-height:1}`),
      el('div', { class: 'k', role: 'dialog', 'aria-label': 'Jawbs kit' }, head, ...(open ? rows : [])));
  }
  paint();
  document.documentElement.append(host);
})();
