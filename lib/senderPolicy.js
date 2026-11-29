// Which service-worker messages a content script may send. Content
// scripts run inside third-party pages (LinkedIn, Google, ATS sites, the
// kit tab), so a bug there must not reach the archive, settings or
// arbitrary AI calls. Everything not listed is for extension pages only.
// Keep in step with the chrome.runtime.sendMessage calls in content/.

export const CONTENT_SCRIPT_MESSAGES = new Set([
  // content/scrape.js
  'open-side-panel', 'open-job-details', 'undo-status', 'linkedin-signal', 'linkedin-signal-unmatched',
  'auto-analyze-fit', 'update-follow-state', 'get-negative-keywords', 'get-listing-decorations',
  'search-detected', 'job-detected', 'tracker-list', 'close-my-tab',
  // content/fin.js
  'is-panel-open',
  // content/google-jobs.js
  'check-duplicate', 'save-to-archive',
  // content/externalFill.js
  'draft-application-answer', 'application-filled',
  // content/kit.js
  'kit-for-tab', 'kit-generate', 'open-kit-pdf', 'kit-dismiss',
]);

// Content scripts carry the http(s) URL of their page; extension pages
// carry chrome-extension://, and the side panel may carry no URL at all.
export function isContentScriptSender(sender) {
  return /^https?:/i.test(sender?.url || '');
}

export function allowedFromSender(type, sender) {
  return !isContentScriptSender(sender) || CONTENT_SCRIPT_MESSAGES.has(type);
}
