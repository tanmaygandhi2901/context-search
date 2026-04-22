/**
 * @file Toolbar popup script (the small panel shown when clicking the extension icon).
 *
 * Provides a quick-access enable/disable toggle and a shortcut to the full
 * settings page. Reads the current configuration from chrome.storage.local
 * on load and reflects the provider name + masked API key for at-a-glance
 * confirmation that the extension is configured.
 */

/** @constant {Record<string, string>} Maps provider keys to human-readable display names. */
const PROVIDER_NAMES = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  groq: 'Groq'
};

const toggle = document.getElementById('enableToggle');
const providerName = document.getElementById('providerName');
const apiKeyMask = document.getElementById('apiKeyMask');
const setupNotice = document.getElementById('setupNotice');
const statusArea = document.getElementById('statusArea');
const settingsBtn = document.getElementById('settingsBtn');

/**
 * Masks an API key for display, showing only the first 4 and last 4 characters.
 * Short keys (<=8 chars) are fully masked. Empty/null keys return "Not set".
 *
 * @param {string|null|undefined} key - The raw API key from storage.
 * @returns {string} Masked representation safe for display.
 */
function maskKey(key) {
  if (!key) return 'Not set';
  if (key.length <= 8) return '••••••••';
  return key.slice(0, 4) + '••••' + key.slice(-4);
}

/**
 * Renders the popup UI based on the current stored settings.
 *
 * If provider and API key are configured, shows the provider name and
 * masked key. Otherwise, shows a setup notice prompting the user to
 * configure the extension via the settings page.
 *
 * @param {{provider: string, apiKey: string, model: string, enabled: boolean}} data
 *   Settings object from chrome.storage.local.
 */
function render(data) {
  toggle.checked = data.enabled !== false;

  if (data.provider && data.apiKey) {
    statusArea.hidden = false;
    setupNotice.hidden = true;
    providerName.textContent = PROVIDER_NAMES[data.provider] || data.provider;
    apiKeyMask.textContent = maskKey(data.apiKey);
  } else {
    statusArea.hidden = true;
    setupNotice.hidden = false;
  }
}

chrome.storage.local.get({ provider: '', apiKey: '', model: '', enabled: true }, render);

toggle.addEventListener('change', () => {
  chrome.storage.local.set({ enabled: toggle.checked });
});

settingsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});
