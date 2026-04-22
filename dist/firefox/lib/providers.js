/**
 * @file Provider abstraction layer for LLM API calls.
 *
 * Each provider entry encapsulates its endpoint URL, request body format,
 * authentication mechanism, and response-parsing logic so the rest of the
 * extension can call any supported LLM through a single unified interface.
 *
 * Supported providers: Google Gemini, OpenAI, Anthropic Claude, Groq.
 */

/**
 * Registry of supported LLM providers.
 *
 * Every provider object exposes:
 *  - name          {string}   Human-readable label for UI display.
 *  - defaultModel  {string}   Pre-selected model when the user first picks this provider.
 *  - models        {string[]} Available model identifiers the user can choose from.
 *  - buildRequest  {Function} Constructs {url, options} suitable for `fetch()`.
 *  - extractText   {Function} Pulls the generated text out of the provider's JSON response shape.
 *
 * @type {Record<string, {name: string, defaultModel: string, models: string[], buildRequest: Function, extractText: Function}>}
 */
const PROVIDERS = {
  gemini: {
    name: 'Google Gemini',
    defaultModel: 'gemini-2.0-flash',
    models: ['gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
    /**
     * Builds a Gemini generateContent request.
     * Auth is via query-string key (Gemini's standard approach for API keys).
     * @param {string} apiKey - User's Gemini API key.
     * @param {string} model  - Model identifier (e.g. "gemini-2.0-flash").
     * @param {string} prompt - Full prompt text to send.
     * @returns {{url: string, options: RequestInit}}
     */
    buildRequest(apiKey, model, prompt) {
      return {
        url: `https://generativelanguage.googleapis.com/v1/models/${model}:generateContent?key=${apiKey}`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens: 512 }
          })
        }
      };
    },
    /**
     * Extracts generated text from Gemini's nested response structure.
     * @param {object} data - Parsed JSON response body.
     * @returns {string} The generated text, or empty string on unexpected shape.
     */
    extractText(data) {
      return data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    }
  },

  openai: {
    name: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1-nano'],
    /**
     * Builds an OpenAI Chat Completions request.
     * Auth is via Bearer token in the Authorization header.
     * @param {string} apiKey - User's OpenAI API key.
     * @param {string} model  - Model identifier (e.g. "gpt-4o-mini").
     * @param {string} prompt - Full prompt text (sent as a single user message).
     * @returns {{url: string, options: RequestInit}}
     */
    buildRequest(apiKey, model, prompt) {
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        options: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            max_tokens: 512
          })
        }
      };
    },
    /**
     * Extracts generated text from OpenAI's chat completions response.
     * @param {object} data - Parsed JSON response body.
     * @returns {string}
     */
    extractText(data) {
      return data?.choices?.[0]?.message?.content ?? '';
    }
  },

  anthropic: {
    name: 'Anthropic Claude',
    defaultModel: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest', 'claude-sonnet-4-0'],
    /**
     * Builds an Anthropic Messages API request.
     * Uses x-api-key header (not Bearer). Requires the
     * `anthropic-dangerous-direct-browser-access` header because the call
     * originates from an extension context (browser environment) rather than
     * a server, which Anthropic gates behind this explicit opt-in.
     * @param {string} apiKey - User's Anthropic API key.
     * @param {string} model  - Model identifier (e.g. "claude-3-5-haiku-latest").
     * @param {string} prompt - Full prompt text.
     * @returns {{url: string, options: RequestInit}}
     */
    buildRequest(apiKey, model, prompt) {
      return {
        url: 'https://api.anthropic.com/v1/messages',
        options: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true'
          },
          body: JSON.stringify({
            model,
            max_tokens: 512,
            messages: [{ role: 'user', content: prompt }]
          })
        }
      };
    },
    /**
     * Extracts generated text from Anthropic's Messages response.
     * @param {object} data - Parsed JSON response body.
     * @returns {string}
     */
    extractText(data) {
      return data?.content?.[0]?.text ?? '';
    }
  },

  groq: {
    name: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'gemma2-9b-it', 'mixtral-8x7b-32768'],
    /**
     * Builds a Groq chat completions request.
     * Groq uses the OpenAI-compatible API format with Bearer auth.
     * @param {string} apiKey - User's Groq API key.
     * @param {string} model  - Model identifier (e.g. "llama-3.3-70b-versatile").
     * @param {string} prompt - Full prompt text.
     * @returns {{url: string, options: RequestInit}}
     */
    buildRequest(apiKey, model, prompt) {
      return {
        url: 'https://api.groq.com/openai/v1/chat/completions',
        options: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            max_tokens: 512
          })
        }
      };
    },
    /**
     * Extracts generated text from Groq's OpenAI-compatible response.
     * @param {object} data - Parsed JSON response body.
     * @returns {string}
     */
    extractText(data) {
      return data?.choices?.[0]?.message?.content ?? '';
    }
  }
};

/** @constant {number} Hard timeout (ms) for any single provider request. */
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Sends a prompt to the specified LLM provider and returns the generated text.
 *
 * Handles timeout via AbortController, classifies HTTP errors into
 * user-friendly messages (invalid key, rate limit, generic API error),
 * and validates that the provider returned non-empty text.
 *
 * @async
 * @param {string} providerKey - Key into the PROVIDERS registry (e.g. "gemini").
 * @param {string} apiKey      - The user's API key for that provider.
 * @param {string} model       - Model identifier to use.
 * @param {string} prompt      - The full prompt string.
 * @returns {Promise<string>}  The raw text response from the LLM.
 * @throws {Error} On unknown provider, network failure, timeout, HTTP error, or empty response.
 */
async function callProvider(providerKey, apiKey, model, prompt) {
  const provider = PROVIDERS[providerKey];
  if (!provider) throw new Error(`Unknown provider: ${providerKey}`);

  const { url, options } = provider.buildRequest(apiKey, model, prompt);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, { ...options, signal: controller.signal });

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error('Invalid API key. Check your key in the extension settings.');
      }
      if (res.status === 429) {
        throw new Error('Rate limit exceeded. Wait a minute or try a different model.');
      }
      if (res.status === 404) {
        throw new Error('Model not found. Check your model selection in settings.');
      }
      if (res.status >= 500) {
        throw new Error('The AI provider is temporarily unavailable. Try again later.');
      }
      throw new Error(`Request failed (HTTP ${res.status}). Check your settings or try again.`);
    }

    const data = await res.json();
    const text = provider.extractText(data);
    if (!text) throw new Error('Empty response from the AI provider.');
    return text;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Request timed out. The AI provider took too long to respond.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight connectivity check: sends a trivial prompt and expects any response.
 * Used by the options page "Test Connection" button. Reuses callProvider so it
 * exercises the full auth + network path.
 *
 * @async
 * @param {string} providerKey - Provider registry key.
 * @param {string} apiKey      - API key to validate.
 * @param {string} model       - Model to test against.
 * @returns {Promise<string>}  The provider's response text (usually ignored by caller).
 * @throws {Error} Propagated from callProvider on any failure.
 */
async function testConnection(providerKey, apiKey, model) {
  return callProvider(providerKey, apiKey, model, 'Respond with exactly: "Connection successful"');
}

export { PROVIDERS, callProvider, testConnection };
