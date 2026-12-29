// Shared by setup and Settings: save and test a provider key, then fill
// the model picker from the account's own model list.

import { PROVIDERS, providerInfo } from './models.js';
import { setCloudProvider, setProviderKey, getProviderModel, setProviderModel } from './store.js';

export const providerOptions = (ids = Object.keys(PROVIDERS)) => ids.map((id) => new Option(PROVIDERS[id].label, id));

// Call straight from a click handler: the permission prompt (GitHub
// Models) only opens inside the click. `ui` = { model, list, status },
// the model <input>, its <datalist>, and a status element. Resolves
// true when the test call succeeds.
export async function testProviderKey(provider, key, ui) {
  const info = providerInfo(provider);
  const say = (t) => { ui.status.textContent = t; };
  if (!key) { say('Paste a key first.'); return false; }
  if (info.origin && !(await chrome.permissions.request({ origins: [info.origin] }))) {
    say(`Jawbs needs permission to reach ${new URL(info.origin).host} to use ${info.label}.`);
    return false;
  }
  say('Testing…');
  await setProviderKey(provider, key);
  await setCloudProvider(provider);
  try {
    const r = await chrome.runtime.sendMessage({ type: 'list-models', provider });
    if (!r?.ok) { say(`✗ ${r?.error || 'Could not reach the provider.'}`); return false; }
    const ids = r.data || [];
    if (ui.list) ui.list.replaceChildren(...ids.map((id) => new Option(id)));
    if (info.api !== 'anthropic' && ui.model) {
      let model = ui.model.value.trim() || await getProviderModel(provider);
      if (ids.length && !ids.includes(model)) model = ids.includes(info.main) ? info.main : model;
      ui.model.value = model;
      await setProviderModel(provider, model);
      if (ids.length && !ids.includes(model)) { say(`Key works, but "${model}" isn't in your account's model list. Pick one from the list.`); return false; }
    }
    const d = await chrome.runtime.sendMessage({ type: 'diagnostic' });
    say(d?.ok ? `✓ ${info.label} works (${d.model}). Saved.` : `✗ ${d?.error || 'Test failed'}`);
    return !!d?.ok;
  } catch (e) { say(`✗ ${e.message}`); return false; }
}
