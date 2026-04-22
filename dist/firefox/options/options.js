/**
 * @file Options page script for the Context Search extension settings.
 *
 * Provides the full settings UI: provider selection, model dropdown,
 * API key input (with show/hide toggle), test-connection button, and
 * save. Validates inputs client-side before persisting to chrome.storage.local.
 *
 * Communicates with the background service worker for the "Test Connection"
 * flow so the actual HTTP request runs in the privileged SW context.
 */

/**
 * Local registry of provider metadata for the options UI.
 * Duplicated from lib/providers.js intentionally — the options page cannot
 * import ES modules (it's a classic script loaded via options.html), and
 * keeping a lightweight copy avoids an extra build step.
 *
 * @type {Record<string, {name: string, models: string[], default: string, keyHint: string}>}
 */
const PROVIDER_MODELS = {
  gemini: {
    name: 'Google Gemini',
    models: ['gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
    default: 'gemini-2.0-flash',
    keyHint: 'Starts with "AIza..."'
  },
  openai: {
    name: 'OpenAI',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1-nano'],
    default: 'gpt-4o-mini',
    keyHint: 'Starts with "sk-..."'
  },
  anthropic: {
    name: 'Anthropic Claude',
    models: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest', 'claude-sonnet-4-0'],
    default: 'claude-3-5-haiku-latest',
    keyHint: 'Starts with "sk-ant-..."'
  },
  groq: {
    name: 'Groq',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'gemma2-9b-it', 'mixtral-8x7b-32768'],
    default: 'llama-3.3-70b-versatile',
    keyHint: 'Starts with "gsk_..."'
  }
};

const providerSelect = document.getElementById('provider');
const modelSelect = document.getElementById('model');
const apiKeyInput = document.getElementById('apiKey');
const toggleKeyBtn = document.getElementById('toggleKey');
const testBtn = document.getElementById('testBtn');
const saveBtn = document.getElementById('saveBtn');
const statusDiv = document.getElementById('status');
const keyHelp = document.getElementById('keyHelp');
const form = document.getElementById('settingsForm');

/**
 * Populates the model <select> dropdown based on the chosen provider.
 *
 * Clears existing options first (via textContent = ''), then creates
 * <option> elements for each model the provider supports. If no valid
 * provider is selected, shows a placeholder option.
 *
 * Also updates the API key hint text below the key input.
 *
 * @param {string} providerKey   - Key into PROVIDER_MODELS (e.g. "gemini").
 * @param {string} [selectedModel] - Model to pre-select; falls back to the provider's default.
 */
function populateModels(providerKey, selectedModel) {
  modelSelect.textContent = '';

  if (!providerKey || !PROVIDER_MODELS[providerKey]) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Select a provider first';
    modelSelect.appendChild(opt);
    return;
  }

  const info = PROVIDER_MODELS[providerKey];

  info.models.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    if (m === (selectedModel || info.default)) {
      opt.selected = true;
    }
    modelSelect.appendChild(opt);
  });

  keyHelp.textContent = info.keyHint;
}

/**
 * Displays a temporary status message (success or error) below the form.
 * Auto-hides after 5 seconds.
 *
 * @param {string} message - Text to display.
 * @param {'success'|'error'} type - CSS class suffix for styling.
 */
function showStatus(message, type) {
  statusDiv.textContent = message;
  statusDiv.className = `status ${type}`;
  statusDiv.hidden = false;
  setTimeout(() => { statusDiv.hidden = true; }, 5000);
}

/**
 * Enables the Test Connection button only when all three required fields
 * (provider, API key, model) have values. Called on every input change.
 */
function updateTestBtn() {
  testBtn.disabled = !(providerSelect.value && apiKeyInput.value && modelSelect.value);
}

providerSelect.addEventListener('change', () => {
  populateModels(providerSelect.value);
  updateTestBtn();
});

apiKeyInput.addEventListener('input', updateTestBtn);
modelSelect.addEventListener('change', updateTestBtn);

toggleKeyBtn.addEventListener('click', () => {
  const isPassword = apiKeyInput.type === 'password';
  apiKeyInput.type = isPassword ? 'text' : 'password';
  toggleKeyBtn.setAttribute('aria-label', isPassword ? 'Hide API key' : 'Show API key');
});

/**
 * Test Connection click handler.
 *
 * Sends a TEST_CONNECTION message to the service worker, which makes a
 * lightweight LLM call to verify the API key and model are valid.
 * The button is disabled during the test to prevent rapid re-clicks
 * (service worker also enforces a 3 s cooldown independently).
 */
testBtn.addEventListener('click', async () => {
  testBtn.disabled = true;
  testBtn.textContent = 'Testing...';

  chrome.runtime.sendMessage(
    {
      type: 'TEST_CONNECTION',
      payload: {
        provider: providerSelect.value,
        apiKey: apiKeyInput.value,
        model: modelSelect.value
      }
    },
    (response) => {
      testBtn.disabled = false;
      testBtn.textContent = 'Test Connection';
      if (chrome.runtime.lastError) {
        showStatus('Could not reach the extension background. Try reloading.', 'error');
        return;
      }
      if (response?.success) {
        showStatus('Connection successful! Your API key is valid.', 'success');
      } else {
        showStatus(response?.error || 'Connection failed. Check your key and try again.', 'error');
      }
    }
  );
});

/**
 * Form submit handler (Save Settings).
 *
 * Performs client-side validation:
 *  1. All fields must be non-empty.
 *  2. API key must not exceed 256 characters.
 *  3. Provider key must exist in PROVIDER_MODELS.
 *  4. Selected model must be in that provider's model list.
 *
 * On success, persists to chrome.storage.local (stored on this device
 * only — not synced across devices). Sets enabled: true on save so the
 * extension activates immediately after first-time setup.
 */
form.addEventListener('submit', (e) => {
  e.preventDefault();

  const provider = providerSelect.value;
  const model = modelSelect.value;
  const apiKey = apiKeyInput.value.trim();

  if (!provider || !apiKey || !model) {
    showStatus('Please fill in all fields.', 'error');
    return;
  }

  if (apiKey.length > 256) {
    showStatus('API key is too long. Please check and try again.', 'error');
    return;
  }

  if (!PROVIDER_MODELS[provider]) {
    showStatus('Invalid provider selected.', 'error');
    return;
  }

  if (!PROVIDER_MODELS[provider].models.includes(model)) {
    showStatus('Invalid model selected.', 'error');
    return;
  }

  const settings = { provider, model, apiKey, enabled: true };

  chrome.storage.local.set(settings, () => {
    if (chrome.runtime.lastError) {
      showStatus('Failed to save settings.', 'error');
      return;
    }
    showStatus('Settings saved successfully!', 'success');
  });
});

/**
 * On-load initialisation: reads saved settings from chrome.storage.local
 * and pre-fills the form fields so the user sees their current configuration.
 */
chrome.storage.local.get({ provider: '', apiKey: '', model: '', enabled: true }, (data) => {
  if (data.provider) {
    providerSelect.value = data.provider;
    populateModels(data.provider, data.model);
  }
  if (data.apiKey) {
    apiKeyInput.value = data.apiKey;
  }
  updateTestBtn();
});
