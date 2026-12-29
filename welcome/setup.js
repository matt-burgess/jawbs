// Setup wizard — step-by-step onboarding for new Jawbs users. Sits on
// top of chrome.storage.local via lib/store.js so anything the wizard
// saves is immediately visible to Settings and the Jawbar.
//
// Steps are declarative (see STEPS below). Each step renders into the
// shared #setupStep container and reads / writes via a storage getter/
// setter pair. Text-field steps hook a shared ✨ Get AI prompt button
// into the modal from PROMPTS. The wizard preserves progress in
// chrome.storage.local.setup so a mid-way close resumes at the same
// step.

import {
  getProviderKey, setProviderKey,
  getCloudProvider, setCloudProvider,
  getProviderModel, setProviderModel,
  getProfile, setProfile,
  getMasterResume, setMasterResume,
  getWritingSamples, setWritingSamples,
  getCompTargets, setCompTargets,
} from '../lib/store.js';
import { providerInfo } from '../lib/models.js';
import { testProviderKey } from '../lib/providerSetup.js';
import { initPromptModal } from '../lib/onboardingPrompts.js';
import { $ } from '../lib/pageBoot.js';
import { DEFAULT_COMP_TARGETS } from '../lib/defaults.js';

// ---------- Step definitions ----------
//
// kind values:
//   'intro'    — welcome screen; body is HTML, no field
//   'apiKey'   — pick an AI provider, paste + test its key
//   'textarea' — free-form text with the copy-a-prompt helper
//   'goals'    — profile textarea + target salary
//   'done'     — first-steps guide + tip jar
// `required` steps won't advance while empty.

const STEPS = [
  {
    key: 'welcome',
    kind: 'intro',
    title: 'Welcome aboard',
    lead: 'Five minutes to set up Jawbs to catch the BIG ONE fast.',
    body: `
      <ul class="setup-intro-list">
        <li><strong>Size up any LinkedIn job.</strong> Open a job and the Jawbar beside it scores your fit, checks the pay against your target, and drafts a tailored resume and cover letter.</li>
        <li><strong>Track jobs without extra work.</strong> Save or apply on LinkedIn the way you already do. Jawbs files each one in your Jawboard and follows it through to an offer.</li>
        <li><strong>Apply faster.</strong> When you open an application, the Jawbs kit keeps your pay answer, resume and cover letter one click away.</li>
      </ul>
      <p class="setup-intro-note">Setup has three parts: <b>pick an AI</b>, <b>add your resume</b>, and <b>say what you're looking for</b>. Everything stays in this browser.</p>
      <figure class="setup-welcome-art">
        <img src="../assets/big-catch-boat.png" alt="A sportfishing boat named Big Catch on calm water at dawn" />
      </figure>
    `,
    firstButton: 'Start setup',
  },
  {
    key: 'apiKey',
    kind: 'apiKey',
    title: 'Your AI',
    lead: 'Jawbs uses an AI to read jobs and write for you. Several options are free.',
    required: true,
  },
  {
    key: 'resume',
    kind: 'textarea',
    title: 'Your resume',
    lead: 'Paste your fullest resume. Jawbs tailors a version of it for each job and checks that it adds no experience you don\'t have.',
    promptKey: 'resume',
    getter: getMasterResume,
    setter: setMasterResume,
    rows: 12,
    placeholder: 'Paste your full resume as plain text or Markdown…',
    required: true,
  },
  {
    key: 'goals',
    kind: 'goals',
    title: 'What you\'re looking for',
    lead: 'The roles, places and pay you want. Every fit score is measured against this.',
    promptKey: 'profile',
    getter: getProfile,
    setter: setProfile,
    required: true,
  },
  {
    key: 'samples',
    kind: 'textarea',
    title: 'Your writing voice',
    lead: '2-3 paragraphs you wrote yourself, such as a LinkedIn post or a work email. Cover letters will sound like you instead of like an AI.',
    promptKey: 'samples',
    getter: getWritingSamples,
    setter: setWritingSamples,
    rows: 8,
    placeholder: 'Paste 2-3 paragraphs of your own writing…',
    optional: true,
  },
  {
    key: 'done',
    kind: 'done',
    title: 'You\'re set',
    lead: 'Here\'s how to land your first catch.',
  },
];

// ---------- State + navigation ----------

let currentIdx = 0;
let skipSaveOnce = false;

async function loadResumeIdx() {
  try {
    const r = await chrome.storage.local.get('setup');
    const s = r.setup || {};
    return Number.isInteger(s.lastStep) ? Math.min(s.lastStep, STEPS.length - 1) : 0;
  } catch { return 0; }
}
async function saveResumeIdx(i) {
  try {
    const r = await chrome.storage.local.get('setup');
    const s = r.setup || {};
    await chrome.storage.local.set({ setup: { ...s, lastStep: i, completed: i >= STEPS.length - 1 } });
  } catch { /* non-fatal */ }
}

// ---------- Rendering ----------

async function renderStep(idx) {
  currentIdx = Math.max(0, Math.min(idx, STEPS.length - 1));
  const step = STEPS[currentIdx];
  const box = $('setupStep');
  box.innerHTML = '';
  renderDots(currentIdx);
  $('setupStepLabel').textContent = `Step ${currentIdx + 1} of ${STEPS.length}`;
  // Hide (not just disable) Previous on the welcome step and Skip on
  // the final "You're set" step so the nav row doesn't show buttons the
  // user can't act on.
  $('setupPrev').hidden = currentIdx === 0;
  $('setupSkip').hidden = !step.optional || step.kind === 'done';
  const nextBtn = $('setupNext');
  if (step.kind === 'intro') nextBtn.textContent = (step.firstButton || 'Next') + ' →';
  else if (step.kind === 'done') nextBtn.textContent = 'Open LinkedIn →';
  else nextBtn.textContent = 'Save & continue →';

  const heading = document.createElement('div');
  heading.className = 'setup-step__head';
  heading.innerHTML = `
    <span class="setup-step__eyebrow">${step.optional ? 'Optional' : step.required ? 'Required' : ''}</span>
    <h1 class="setup-step__title">${step.title}</h1>
    <p class="setup-step__lead">${step.lead}</p>
  `;
  box.appendChild(heading);

  const content = document.createElement('div');
  content.className = 'setup-step__body';
  // Attach BEFORE the renderers run so document.getElementById in
  // their event-wiring finds the fields they inject via innerHTML.
  // (Renderers on a detached node returned null, and steps 2–6 had
  // input widgets but no wiring — the bug from the first pass.)
  box.appendChild(content);
  if (step.kind === 'intro') {
    content.innerHTML = step.body || '';
  } else if (step.kind === 'apiKey') {
    await renderApiKeyStep(content);
  } else if (step.kind === 'textarea') {
    await renderTextareaStep(content, step);
  } else if (step.kind === 'goals') {
    await renderGoalsStep(content, step);
  } else if (step.kind === 'done') {
    renderDoneStep(content);
  }
  // Opened at #ai (Jawbar notice, update nudge): don't overwrite saved progress.
  if (skipSaveOnce) skipSaveOnce = false;
  else await saveResumeIdx(currentIdx);
}

function renderDots(active) {
  const wrap = $('setupDots');
  wrap.innerHTML = '';
  STEPS.forEach((s, i) => {
    const li = document.createElement('li');
    li.className = 'setup-dot';
    li.dataset.state = i < active ? 'past' : i === active ? 'now' : 'next';
    li.title = `${i + 1}. ${s.title}`;
    li.textContent = String(i + 1);
    li.addEventListener('click', async () => { await saveCurrent(); await renderStep(i); });
    wrap.appendChild(li);
  });
}

// ---- API key step ----
// One card per way to get an AI key, free options first. `steps` is how
// to get the key; the paid card picks between Anthropic and OpenAI.
const AI_PATHS = [
  { id: 'gemini', title: 'Free: Google Gemini',
    desc: 'No credit card. Free use has a daily limit, and Google may use free-tier requests (including your resume) to improve its products. Turning on billing in Google AI Studio raises the limit and stops that data use.',
    steps: ['Open Google AI Studio with the button below and sign in with any Google account.', 'Click <strong>Create API key</strong> and copy it.'] },
  { id: 'github', title: 'Free: GitHub Models',
    desc: 'Free with any GitHub account, with daily limits. GitHub Copilot Pro+, Business and Enterprise plans raise them. Runs models from OpenAI, Meta and others.',
    steps: ['Open GitHub\'s token page with the button below (sign up free if you need to).', 'Name the token "Jawbs", and under <strong>Permissions</strong> set <strong>Models</strong> to <strong>Read-only</strong>.', 'Click <strong>Generate token</strong> and copy it. When you test it, your browser will ask to let Jawbs reach models.github.ai.'] },
  { id: 'groq', title: 'Free: Groq',
    desc: 'A free tier with rate limits, running fast open models such as Meta\'s Llama.',
    steps: ['Open the Groq console with the button below and sign in.', 'Click <strong>Create API key</strong> and copy it.'] },
  { id: 'openrouter', title: 'Any model with one key: OpenRouter',
    desc: 'Hundreds of models, including Claude, GPT and Gemini, through one key. Some models are free; the rest use credit you add.',
    steps: ['Open OpenRouter with the button below and sign in.', 'Click <strong>Create API key</strong> and copy it. Add credit under <strong>Credits</strong> to use paid models.'] },
  { id: 'paid', title: 'Pay directly: Claude or OpenAI',
    desc: 'Billed by the provider for what you use, from credit you add on its developer site.',
    steps: ['Open the provider\'s key page with the button below, sign in and add credit.', 'Create a key and copy it.'] },
];
// The AI step passes with a key that tested OK this session, or the
// key that was already saved when the step opened.
let keyOk = { provider: '', key: '' };
const providerForPath = (path) => (path === 'paid' ? $('wProvider').value : path);
const selectedProvider = () => providerForPath(document.querySelector('input[name="wPath"]:checked')?.value || 'gemini');

async function renderApiKeyStep(root) {
  const saved = await getCloudProvider();
  const savedPath = saved === 'anthropic' || saved === 'openai' ? 'paid' : saved;
  // Keep a provider that already has a key; otherwise start on free Gemini.
  const startPath = (await getProviderKey(saved)) ? savedPath : 'gemini';
  root.innerHTML = `
    <div class="setup-choice" role="radiogroup" aria-label="Which AI do you want to use?">
      ${AI_PATHS.map((p) => `
        <label class="setup-choice__card">
          <input type="radio" name="wPath" value="${p.id}" />
          <span><strong>${p.title}</strong><span class="setup-choice__desc">${p.desc}</span></span>
        </label>`).join('')}
    </div>
    <p class="setup-note">Have Claude Pro or Max, or ChatGPT Plus? Those plans can't be used by other apps: Anthropic's terms forbid it, and ChatGPT plans include no API. Google's docs say Google AI Pro's developer credits work only inside Google AI Studio, not in apps like Jawbs. Pick an option above. Your chat plan still helps in the next steps, where you can draft your resume and profile in it.</p>
    <ol id="wSteps" class="setup-steps"></ol>
    <div id="wPaidPick" class="setup-field">
      <label class="setup-field__label" for="wProvider">Provider</label>
      <select id="wProvider" class="jc-select">
        <option value="anthropic">Anthropic Claude</option>
        <option value="openai">OpenAI</option>
      </select>
    </div>
    <div class="setup-field">
      <label class="setup-field__label" for="wKey">API key</label>
      <input type="password" id="wKey" class="jc-input" autocomplete="off" spellcheck="false" />
    </div>
    <div id="wModelRow" class="setup-field">
      <label class="setup-field__label" for="wModel">Model</label>
      <span class="setup-field__hint">The recommended model is filled in. After the test you can pick any model your account offers.</span>
      <input id="wModel" class="jc-input" list="wModelList" autocomplete="off" spellcheck="false" />
      <datalist id="wModelList"></datalist>
    </div>
    <div class="jc-btn-row">
      <a id="wKeyLink" class="jc-btn" data-size="sm" href="#" target="_blank" rel="noopener"></a>
      <button id="wKeyTest" class="jc-btn" data-variant="primary" data-size="sm" type="button">Test key</button>
      <span id="wKeyStatus" class="jc-footnote" role="status"></span>
    </div>
    <p class="setup-note">Your key is stored in this browser only and sent only to that provider.</p>
  `;
  $('wProvider').value = saved === 'openai' ? 'openai' : 'anthropic';
  document.querySelector(`input[name="wPath"][value="${startPath}"]`).checked = true;
  const apply = async () => {
    const path = document.querySelector('input[name="wPath"]:checked').value;
    const provider = providerForPath(path);
    const info = providerInfo(provider);
    $('wSteps').innerHTML = AI_PATHS.find((p) => p.id === path).steps
      .concat('Paste it here and click <strong>Test key</strong>.').map((t) => `<li>${t}</li>`).join('');
    $('wPaidPick').hidden = path !== 'paid';
    $('wModelRow').hidden = info.api === 'anthropic';
    $('wKey').placeholder = info.keyHint;
    $('wKey').value = await getProviderKey(provider);
    keyOk = { provider, key: $('wKey').value };
    $('wModel').value = await getProviderModel(provider);
    $('wModelList').replaceChildren();
    $('wKeyLink').href = info.keyUrl;
    $('wKeyLink').textContent = `Get a ${info.label} key ↗`;
    $('wKeyStatus').textContent = '';
    await setCloudProvider(provider);
  };
  await apply();
  for (const r of document.querySelectorAll('input[name="wPath"]')) r.addEventListener('change', apply);
  $('wProvider').addEventListener('change', apply);
  $('wKeyTest').addEventListener('click', async () => {
    const provider = selectedProvider();
    const key = $('wKey').value.trim();
    if (await testProviderKey(provider, key, { model: $('wModel'), list: $('wModelList'), status: $('wKeyStatus') })) keyOk = { provider, key };
  });
}
async function saveApiKeyStep() {
  if (!$('wKey')) return true;
  const provider = selectedProvider();
  await setCloudProvider(provider);
  const val = $('wKey').value.trim();
  if (providerInfo(provider).api !== 'anthropic' && $('wModel').value.trim()) await setProviderModel(provider, $('wModel').value);
  if (val) await setProviderKey(provider, val);
  return true;
}

// ---- Textarea step ----
//
// AI-helper strip above the textarea offers three paths:
//   1. Draft with my AI — Stage 1: one-click API generation using
//      whatever context we've already captured. Only shown when the
//      active provider has a key.
//   2. Get AI prompt — fallback / manual path: opens the copy-a-prompt
//      modal (same as before). Shown when no API key is present.
//   3. Load .md file instead — for users who already have a doc.
async function renderTextareaStep(root, step) {
  const current = (await step.getter()) || '';
  const isPrepList = step.key === 'prepQuestions';
  const raw = isPrepList && Array.isArray(current) ? current.join('\n') : current;

  root.innerHTML = `
    <!-- Copy-a-prompt helper: the user takes the prompt to their own AI
         chat (where a Claude or ChatGPT plan works), then pastes the
         result here. -->
    <div class="setup-ai-helper">
      <div class="setup-ai-helper__row">
        <div class="setup-ai-helper__body">
          <h3 class="setup-ai-helper__title">Write it with your AI chat.</h3>
          <span class="setup-ai-helper__desc">Copy a ready-made prompt into Claude, ChatGPT or Gemini, then paste the answer here. A paid chat plan works for this.</span>
        </div>
        <div class="setup-ai-helper__actions">
          <button class="jc-btn setup-ai-helper__cta" data-variant="highlight" type="button" data-prompt-key="${step.promptKey}">Copy a prompt →</button>
          <label for="wFieldFile" class="jc-btn setup-ai-helper__load" title="Load a .md or .txt file you already have.">Or, load a file</label>
          <input id="wFieldFile" type="file" accept=".md,text/markdown,text/plain" hidden />
        </div>
      </div>
    </div>

    <div class="setup-field">
      <label class="setup-field__label" for="wField">Paste or write here</label>
      <textarea id="wField" class="jc-textarea" rows="${step.rows || 12}" spellcheck="false" placeholder="${(step.placeholder || '').replace(/"/g, '&quot;').slice(0, 200)}"></textarea>
      <span id="wFieldStatus" class="jc-footnote"></span>
    </div>
  `;
  const ta = $('wField');
  ta.value = raw;
  $('wFieldFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const text = await f.text();
    ta.value = text;
    const status = $('wFieldStatus');
    if (status) status.textContent = `Loaded ${f.name}.`;
  });
  // Draft button uses data-prompt-key so the delegated click handler
  // at the bottom of this file opens the Get-AI-Prompt modal on click.
}

async function saveTextareaStep(step) {
  const ta = $('wField');
  if (!ta) return true;
  const val = ta.value;
  if (step.key === 'prepQuestions') {
    const lines = val.split('\n').map((s) => s.trim()).filter(Boolean);
    if (lines.length) await step.setter(lines);
  } else if (val.trim()) {
    await step.setter(val);
  }
  return true;
}

// ---- Goals step ----
// Profile (what they want) plus the one comp number the Comp gauge needs.
// "Draft from my resume" is an explicit click on the same generator
// Settings uses; the user edits the draft.
async function renderGoalsStep(root, step) {
  await renderTextareaStep(root, { ...step, rows: 10, placeholder: 'Roles and levels you want, industries, locations or remote, deal-breakers, and what a great next job looks like…' });
  const field = root.querySelector('.setup-field');
  field.insertAdjacentHTML('afterend', `
    <div class="jc-btn-row">
      <button id="wDraftProfile" class="jc-btn" data-size="sm" type="button">Draft it from my resume</button>
      <span id="wDraftStatus" class="jc-footnote" role="status"></span>
    </div>
    <label class="setup-field setup-field--single">
      <span class="setup-field__label">Target base salary (USD)</span>
      <span class="setup-field__hint">The number you're aiming for. Jawbs compares every posting's pay to it. Floor and walk-away numbers are in Settings → You.</span>
      <input id="wCompTarget" type="number" min="0" step="1000" class="jc-input setup-comp-input" placeholder="For example, 185000" />
    </label>
  `);
  const comp = (await getCompTargets()) || {};
  if (comp.target != null) $('wCompTarget').value = String(comp.target);
  $('wDraftProfile').addEventListener('click', async () => {
    const status = $('wDraftStatus');
    const btn = $('wDraftProfile');
    btn.disabled = true;
    status.textContent = 'Drafting… (uses your AI, usually under a minute)';
    try {
      const r = await chrome.runtime.sendMessage({ type: 'generate-profile-field', masterResume: await getMasterResume(), existingProfile: $('wField').value, hints: {} });
      if (!r?.ok) throw new Error(r?.error || 'Draft failed');
      $('wField').value = r.data.text;
        status.textContent = 'Drafted. Check it and fix anything the AI got wrong.';
    } catch (e) { status.textContent = `✗ ${e.message}`; }
    btn.disabled = false;
  });
}
async function saveGoalsStep(step) {
  await saveTextareaStep(step);
  const n = Number($('wCompTarget')?.value);
  if (Number.isFinite(n) && n > 0) await setCompTargets({ ...DEFAULT_COMP_TARGETS, ...((await getCompTargets()) || {}), target: n });
  return true;
}

// ---- Done step ----
// First steps, then the tip jar. The primary button opens LinkedIn.
function renderDoneStep(root) {
  root.innerHTML = `
    <ol class="setup-intro-list setup-first-steps">
      <li><strong>Pin Jawbs.</strong> Click the puzzle-piece icon in your browser's toolbar, then the pin next to Jawbs. Clicking the pinned icon opens the Jawbar.</li>
      <li><strong>Open a LinkedIn job</strong> and open the Jawbar. Click <strong>Analyze fit</strong> to see how well you match and whether the pay works.</li>
      <li><strong>Save or apply on LinkedIn as usual.</strong> Jawbs files the job in your Jawboard, opened from the Jawbar.</li>
      <li><strong>Find fresh jobs.</strong> The Jawbar's Searches tab finds jobs posted as recently as the last 15 minutes, newest first.</li>
      <li><strong>Apply with the kit.</strong> Click <strong>Open</strong> in the Jawbar to go to the application. A card on that page keeps your pay answer, resume and cover letter ready to copy.</li>
    </ol>
    <p class="setup-note">Everything you entered here can be changed later in Settings, along with the interview-prep questions and other options.</p>
    <figure class="setup-tip">
      <img src="../assets/jawb-captain.png" alt="Your captain" class="setup-tip__captain" />
      <figcaption class="setup-tip__copy">
        <span class="setup-tip__eyebrow">Bon voyage</span>
        <h2 class="setup-tip__title">Remember to tip your captain</h2>
        <p class="setup-tip__desc">Jawbs is a one-person show. If it helps your job search, a few bucks in the jar keeps the boat afloat.</p>
        <a class="jc-btn setup-tip__cta" data-variant="highlight" href="https://buymeacoffee.com/mattburgess" target="_blank" rel="noopener">
          <img src="../assets/tip-jar.png" width="44" height="44" alt="" class="setup-tip__jar" />
          <span>Tip your captain</span>
        </a>
      </figcaption>
    </figure>
  `;
}

// ---- Toolbar import shortcut ----
//
// Returning users skip the wizard by uploading a Jawbs backup JSON.
// The button + hidden file input live in setup.html's toolbar-actions
// so the affordance is visible on every step. On successful import
// we mark the wizard completed and drop the user into the Jawboard.
function wireImportShortcut() {
  const fileInput = $('setupImportFile');
  const status = $('setupImportStatus');
  if (!fileInput || !status) return;
  const setStatus = (text, tone) => {
    status.textContent = text;
    status.dataset.tone = tone || '';
  };
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    setStatus('Reading backup…', 'info');
    let data;
    try {
      const text = await file.text();
      data = JSON.parse(text);
    } catch (e) {
      setStatus(`Invalid JSON: ${e.message}`, 'error');
      fileInput.value = '';
      return;
    }
    setStatus('Importing…', 'info');
    try {
      const r = await chrome.runtime.sendMessage({ type: 'import-all', data });
      if (!r?.ok) throw new Error(r?.error || 'Import failed');
      const imported = r.data?.imported ?? 0;
      setStatus(`Imported ${imported} jawbs. Opening the Jawboard…`, 'success');
      // Same completion flag the "Open LinkedIn" button on the Done
      // step sets — future setup-openings resume at the final step.
      await saveResumeIdx(STEPS.length - 1);
      setTimeout(() => {
        chrome.tabs.create({ url: chrome.runtime.getURL('archive/archive.html') });
      }, 900);
    } catch (e) {
      setStatus(`Import failed: ${e.message}`, 'error');
      fileInput.value = '';
    }
  });
}

// ---------- Save + navigate ----------

async function saveCurrent() {
  const step = STEPS[currentIdx];
  try {
    if (step.kind === 'apiKey') return await saveApiKeyStep();
    if (step.kind === 'textarea') return await saveTextareaStep(step);
    if (step.kind === 'goals') return await saveGoalsStep(step);
    return true;
  } catch (e) {
    console.error('[Jawbs setup] save failed:', e);
    alert(`Save failed: ${e.message}`);
    return false;
  }
}

async function advance() {
  const step = STEPS[currentIdx];
  if (step.kind !== 'intro' && step.kind !== 'done') {
    const ok = await saveCurrent();
    if (!ok) return;
    if (step.required && !(await stepComplete(step))) return;
  }
  if (step.kind === 'done') {
    // Same click that opens LinkedIn also marks the wizard completed.
    await saveResumeIdx(STEPS.length - 1);
    window.open('https://www.linkedin.com/jobs/search/', '_blank', 'noopener');
    return;
  }
  await renderStep(currentIdx + 1);
}
// Required steps: the key must be saved; resume and profile non-empty.
async function stepComplete(step) {
  const missing = step.kind === 'apiKey'
    ? !($('wKey').value.trim() && keyOk.provider === selectedProvider() && keyOk.key === $('wKey').value.trim())
    : !String((await step.getter()) || '').trim();
  if (!missing) return true;
  const where = step.kind === 'apiKey' ? $('wKeyStatus') : $('wFieldStatus');
  if (where) where.textContent = step.kind === 'apiKey'
    ? 'Paste a key and click Test key. Jawbs needs a working AI to analyze jobs.'
    : 'Jawbs needs this to score jobs. Paste it, or use the buttons above to write it.';
  return false;
}
async function goBack() { if (currentIdx > 0) await renderStep(currentIdx - 1); }
async function skip() { await renderStep(currentIdx + 1); }

// ---------- Prompt modal ----------

initPromptModal();

// ---------- Wire ----------

$('setupNext').addEventListener('click', advance);
$('setupPrev').addEventListener('click', goBack);
$('setupSkip').addEventListener('click', skip);
wireImportShortcut();

// ---------- Init ----------
(async () => {
  // setup.html#ai jumps straight to the AI step (Jawbar notice, update nudge).
  skipSaveOnce = location.hash === '#ai';
  const resumeIdx = location.hash === '#ai' ? STEPS.findIndex((s) => s.key === 'apiKey')
    : location.hash === '#start' ? 0 : await loadResumeIdx();
  history.replaceState(null, '', location.pathname);
  await renderStep(resumeIdx);
})();
