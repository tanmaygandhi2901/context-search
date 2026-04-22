/**
 * @file Content script injected on every page (matches <all_urls>, runs at document_idle).
 *
 * Responsibilities:
 *  - Detects text selections via mouseup with debounce.
 *  - Shows a floating magnifying-glass icon near the selection.
 *  - On icon click, opens an in-page popup card, sends a LOOKUP message to the
 *    background service worker, and renders the AI result or error.
 *  - All UI lives inside a closed Shadow DOM so host-page styles cannot leak in
 *    and extension styles cannot affect the page.
 *
 * The entire script is wrapped in an IIFE to avoid polluting the page's global scope.
 */
(() => {
  'use strict';

  // Bail out on non-web pages (file://, chrome-extension://, data:, etc.)
  // to avoid running on sensitive local files or browser-internal surfaces.
  if (!/^https?:\/\//i.test(window.location.href)) return;

  /** @constant {number} Delay (ms) after mouseup before evaluating the selection, prevents flicker on click-drag. */
  const DEBOUNCE_MS = 300;

  /** @constant {number} Max chars to capture from the user's text selection. */
  const MAX_SELECTED_LEN = 500;

  /** @constant {number} Max chars to capture from the surrounding paragraph for context. */
  const MAX_CONTEXT_LEN = 1500;

  /** @type {HTMLDivElement|null}  Outer host element appended to document.body. */
  let host = null;
  /** @type {ShadowRoot|null}     Closed shadow root attached to the host. */
  let shadow = null;
  /** @type {HTMLButtonElement|null} The floating search icon shown on selection. */
  let floatingIcon = null;
  /** @type {HTMLDivElement|null}  The result/error popup card. */
  let popupCard = null;
  /** @type {number|null}         Active debounce timer ID from setTimeout. */
  let debounceTimer = null;
  /** @type {boolean}             Guards against duplicate lookups while one is pending. */
  let inFlightRequest = false;
  /** @type {string}              Cached selected word for display in the popup header. */
  let lastSelection = '';

  // ── Shadow DOM setup ────────────────────────────────────────────────

  /**
   * Lazily creates the shadow host element and its closed shadow root.
   * Called once on first interaction; subsequent calls are no-ops.
   *
   * Uses mode:'closed' so the host page's JS cannot access or manipulate
   * the extension's internal DOM tree.
   */
  function ensureShadowHost() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'context-search-host';
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = getShadowStyles();
    shadow.appendChild(style);

    document.body.appendChild(host);
  }

  // ── Floating icon ──────────────────────────────────────────────────

  /**
   * Positions and displays the floating magnifying-glass icon near a text selection.
   *
   * Creates the icon element on first call and reuses it afterward.
   * Coordinates are absolute (page-level, accounting for scroll) so the icon
   * stays visually anchored to where the selection was made.
   *
   * mousedown is prevented/stopped on the icon to avoid collapsing the
   * browser's native text selection when the user clicks it.
   *
   * @param {number} x - Absolute left position (px) for the icon.
   * @param {number} y - Absolute top position (px) for the icon.
   */
  function showFloatingIcon(x, y) {
    ensureShadowHost();
    removePopup();

    if (!floatingIcon) {
      floatingIcon = document.createElement('button');
      floatingIcon.className = 'cs-float-icon';
      floatingIcon.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>`;
      floatingIcon.setAttribute('aria-label', 'Look up selection');
      floatingIcon.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      floatingIcon.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onIconClick();
      });
    }

    floatingIcon.style.left = `${x}px`;
    floatingIcon.style.top = `${y}px`;

    if (!floatingIcon.parentNode) {
      shadow.appendChild(floatingIcon);
    }

    requestAnimationFrame(() => floatingIcon.classList.add('cs-visible'));
  }

  /**
   * Fades out and removes the floating icon from the shadow DOM.
   * Uses a 150 ms delay to allow the CSS opacity transition to complete.
   */
  function hideFloatingIcon() {
    if (floatingIcon && floatingIcon.parentNode) {
      floatingIcon.classList.remove('cs-visible');
      setTimeout(() => {
        if (floatingIcon?.parentNode) floatingIcon.remove();
      }, 150);
    }
  }

  // ── Context extraction ─────────────────────────────────────────────

  /**
   * Reads the current browser text selection and its surrounding block-level
   * context from the DOM.
   *
   * Walks from the selection's anchor node up to the nearest semantic block
   * element (p, div, article, section, li, td, blockquote, h1-h6) and
   * captures its textContent. Falls back to the selected word itself if no
   * suitable container is found (e.g. in heavily custom-component DOMs).
   *
   * @returns {{word: string, context: string, pageTitle: string}|null}
   *   Null if nothing is selected or selection is collapsed.
   */
  function getSelectionContext() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;

    const word = sel.toString().trim().slice(0, MAX_SELECTED_LEN);
    if (!word) return null;

    let context = '';
    const anchorNode = sel.anchorNode;
    if (anchorNode) {
      const block = anchorNode.nodeType === Node.TEXT_NODE
        ? anchorNode.parentElement
        : anchorNode;

      const container = block?.closest('p, div, article, section, li, td, blockquote, h1, h2, h3, h4, h5, h6')
        || block?.parentElement;

      if (container) {
        context = (container.textContent || '').trim().slice(0, MAX_CONTEXT_LEN);
      }
    }

    if (!context) {
      context = word;
    }

    return {
      word,
      context,
      pageTitle: document.title
    };
  }

  // ── Popup card ─────────────────────────────────────────────────────

  /** @type {DOMRect|null} Viewport-relative bounding rect of the text selection, used for popup positioning. */
  let selectionRect = null;

  /**
   * Creates and displays the popup card with a loading spinner.
   *
   * The card is positioned relative to the selection rect via positionPopup()
   * and uses fixed positioning so it stays visible during minor scrolls.
   * Records scrollAnchor to detect large scroll-away gestures.
   *
   * The loading state is built entirely with createElement + textContent
   * to avoid any innerHTML with interpolated variables.
   *
   * @param {DOMRect} rect - Bounding client rect of the text selection range.
   */
  function showPopup(rect) {
    ensureShadowHost();
    removePopup();

    selectionRect = rect;

    popupCard = document.createElement('div');
    popupCard.className = 'cs-popup';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'cs-popup-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '\u00d7';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removePopup();
    });
    popupCard.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'cs-popup-body';

    const loading = document.createElement('div');
    loading.className = 'cs-loading';

    const spinner = document.createElement('div');
    spinner.className = 'cs-spinner';
    loading.appendChild(spinner);

    const loadingText = document.createElement('span');
    loadingText.textContent = 'Looking up meaning\u2026';
    loading.appendChild(loadingText);

    body.appendChild(loading);
    popupCard.appendChild(body);

    popupCard.addEventListener('mousedown', (e) => e.stopPropagation());
    popupCard.addEventListener('click', (e) => e.stopPropagation());

    shadow.appendChild(popupCard);

    positionPopup();

    requestAnimationFrame(() => popupCard.classList.add('cs-visible'));

    scrollAnchor = window.scrollY;
  }

  /**
   * Replaces the loading spinner with the structured LLM result.
   *
   * All dynamic text from the LLM is rendered via textContent (never
   * innerHTML) to prevent XSS from model output. Builds DOM nodes
   * programmatically for the word header, context/general sections,
   * and example sentence.
   *
   * Appends a subtle footer outside the scrollable body showing the
   * AI provider name and an "AI-generated" disclaimer.
   *
   * Calls positionPopup() again after content is rendered because
   * the card's height may have changed.
   *
   * @param {{contextMeaning: string, generalMeaning: string, partOfSpeech: string, example: string}} result
   * @param {string} [providerName] - Display name of the AI provider, shown in the footer.
   */
  function populatePopup(result, providerName) {
    if (!popupCard) return;
    const body = popupCard.querySelector('.cs-popup-body');
    if (!body) return;

    body.textContent = '';

    const header = document.createElement('div');
    header.className = 'cs-popup-header';

    const wordEl = document.createElement('span');
    wordEl.className = 'cs-popup-word';
    wordEl.textContent = lastSelection;
    header.appendChild(wordEl);

    if (result.partOfSpeech) {
      const pos = document.createElement('span');
      pos.className = 'cs-popup-pos';
      pos.textContent = result.partOfSpeech;
      header.appendChild(pos);
    }

    body.appendChild(header);

    const sections = [
      { icon: '📖', label: 'In This Context', text: result.contextMeaning },
      { icon: '🌐', label: 'General Meaning', text: result.generalMeaning }
    ];

    sections.forEach(({ icon, label, text }) => {
      if (!text) return;
      const sec = document.createElement('div');
      sec.className = 'cs-popup-section';

      const lbl = document.createElement('div');
      lbl.className = 'cs-popup-label';
      lbl.textContent = `${icon} ${label}`;
      sec.appendChild(lbl);

      const txt = document.createElement('div');
      txt.className = 'cs-popup-text';
      txt.textContent = text;
      sec.appendChild(txt);

      body.appendChild(sec);
    });

    if (result.example) {
      const ex = document.createElement('div');
      ex.className = 'cs-popup-example';
      ex.textContent = `"${result.example}"`;
      body.appendChild(ex);
    }

    if (providerName) {
      const footer = document.createElement('div');
      footer.className = 'cs-popup-footer';
      footer.textContent = `AI-generated \u00b7 ${providerName}`;
      popupCard.appendChild(footer);
    }

    positionPopup();
  }

  /**
   * Replaces the popup body with an error message and a Retry button.
   * The retry button re-triggers onIconClick() which will re-read the
   * current selection and attempt a fresh lookup.
   *
   * @param {string} message - User-facing error string.
   */
  function showPopupError(message) {
    if (!popupCard) return;
    const body = popupCard.querySelector('.cs-popup-body');
    if (!body) return;

    body.textContent = '';

    const errDiv = document.createElement('div');
    errDiv.className = 'cs-popup-error';

    const msg = document.createElement('span');
    msg.textContent = message;
    errDiv.appendChild(msg);

    const retry = document.createElement('button');
    retry.className = 'cs-retry-btn';
    retry.textContent = 'Retry';
    retry.addEventListener('click', (e) => {
      e.stopPropagation();
      onIconClick();
    });
    errDiv.appendChild(retry);

    body.appendChild(errDiv);
  }

  /**
   * Fades out and removes the popup card from the shadow DOM.
   * Clears associated state (selectionRect, scrollAnchor) so
   * positioning logic doesn't reference stale data.
   */
  function removePopup() {
    if (popupCard && popupCard.parentNode) {
      popupCard.classList.remove('cs-visible');
      const ref = popupCard;
      setTimeout(() => ref.remove(), 150);
      popupCard = null;
      selectionRect = null;
      scrollAnchor = null;
    }
  }

  /** @constant {number} Minimum gap (px) between popup edges and viewport edges. */
  const POPUP_PAD = 8;

  /** @constant {number} If neither above nor below has enough room, require at least this much (px). */
  const MIN_USABLE_SPACE = 150;

  /**
   * Calculates and applies the popup card's position relative to the
   * text selection rect, keeping it fully within the viewport.
   *
   * Placement priority:
   *  1. Below the selection if full popup height fits.
   *  2. Above the selection if full popup height fits.
   *  3. Below if at least MIN_USABLE_SPACE is available and more than above.
   *  4. Above if at least MIN_USABLE_SPACE is available.
   *  5. Centered vertically as a last resort (very small viewport).
   *
   * Horizontal: left-aligned with selection, clamped to viewport bounds.
   * Sets maxHeight so the popup body scrolls when space is constrained.
   */
  function positionPopup() {
    if (!popupCard || !selectionRect) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popupRect = popupCard.getBoundingClientRect();
    const pw = popupRect.width || 360;
    const ph = popupRect.height || 200;

    const spaceBelow = vh - selectionRect.bottom - POPUP_PAD;
    const spaceAbove = selectionRect.top - POPUP_PAD;

    let top;
    let maxH;

    if (spaceBelow >= ph) {
      top = selectionRect.bottom + POPUP_PAD;
      maxH = spaceBelow - POPUP_PAD;
    } else if (spaceAbove >= ph) {
      top = selectionRect.top - ph - POPUP_PAD;
      maxH = spaceAbove - POPUP_PAD;
    } else if (spaceBelow >= MIN_USABLE_SPACE && spaceBelow >= spaceAbove) {
      top = selectionRect.bottom + POPUP_PAD;
      maxH = spaceBelow - POPUP_PAD;
    } else if (spaceAbove >= MIN_USABLE_SPACE) {
      maxH = spaceAbove - POPUP_PAD;
      top = selectionRect.top - Math.min(ph, maxH) - POPUP_PAD;
    } else {
      maxH = vh - 2 * POPUP_PAD;
      top = POPUP_PAD;
    }

    maxH = Math.max(120, maxH);

    if (top < POPUP_PAD) top = POPUP_PAD;
    const visibleH = Math.min(ph, maxH);
    if (top + visibleH > vh - POPUP_PAD) {
      top = vh - POPUP_PAD - visibleH;
    }
    if (top < POPUP_PAD) top = POPUP_PAD;

    let left = selectionRect.left;
    if (left + pw > vw - POPUP_PAD) {
      left = vw - pw - POPUP_PAD;
    }
    left = Math.max(POPUP_PAD, left);

    popupCard.style.top = `${top}px`;
    popupCard.style.left = `${left}px`;
    popupCard.style.maxHeight = `${maxH}px`;
  }

  // ── Icon click handler ─────────────────────────────────────────────

  /**
   * Handles a click on the floating icon: captures selection context,
   * opens the popup with a loading state, and dispatches a LOOKUP
   * message to the background service worker.
   *
   * Guards:
   *  - Blocks if a request is already in flight (prevents double-submit).
   *  - Checks navigator.onLine before attempting the network call.
   *  - Verifies chrome.runtime.sendMessage exists (catches stale content
   *    scripts after extension reload/update).
   *  - Wraps sendMessage in try/catch for disconnected port errors.
   *
   * The inFlightRequest flag is always cleared in every code path
   * (success, error callback, catch block) to avoid permanent lockout.
   */
  function onIconClick() {
    if (inFlightRequest) return;

    const data = getSelectionContext();
    if (!data) return;

    lastSelection = data.word;
    hideFloatingIcon();

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    showPopup(rect);

    if (!navigator.onLine) {
      showPopupError('You appear to be offline. Check your connection and try again.');
      return;
    }

    inFlightRequest = true;

    if (!chrome?.runtime?.sendMessage) {
      inFlightRequest = false;
      showPopupError('Extension was reloaded. Please refresh this page (Cmd+R / F5).');
      return;
    }

    try {
      chrome.runtime.sendMessage(
        { type: 'LOOKUP', payload: data },
        (response) => {
          inFlightRequest = false;
          if (chrome.runtime.lastError) {
            showPopupError('Extension error. Try reloading the page.');
            return;
          }
          if (!response) {
            showPopupError('No response from the extension. Try again.');
            return;
          }
          if (response.error) {
            showPopupError(response.error);
            return;
          }
          if (response.result) {
            populatePopup(response.result, response.providerName);
          }
        }
      );
    } catch {
      inFlightRequest = false;
      showPopupError('Extension connection lost. Please refresh this page (Cmd+R / F5).');
    }
  }

  // ── Selection listener ─────────────────────────────────────────────

  /**
   * mouseup handler (capture phase).
   *
   * Ignores events originating from the extension's own UI elements.
   * After a DEBOUNCE_MS delay, checks if a non-empty text selection
   * exists and positions the floating icon centered above it.
   *
   * Icon coordinates use page-absolute positioning (viewport rect +
   * window.scrollX/Y) because the shadow host is positioned at (0,0)
   * of the document.
   *
   * @param {MouseEvent} e
   */
  function onMouseUp(e) {
    if (floatingIcon?.contains(e.target) || popupCard?.contains(e.target)) {
      return;
    }
    if (host?.contains(e.target)) {
      return;
    }

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const sel = window.getSelection();
      const text = sel?.toString().trim();

      if (!text || text.length === 0) {
        hideFloatingIcon();
        return;
      }

      if (sel.rangeCount === 0) return;

      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();

      const iconX = rect.left + window.scrollX + rect.width / 2 - 14;
      const iconY = rect.top + window.scrollY - 36;

      showFloatingIcon(iconX, Math.max(4, iconY));
    }, DEBOUNCE_MS);
  }

  /**
   * mousedown handler (capture phase).
   *
   * Dismisses the floating icon and popup when the user clicks outside
   * of the extension's shadow DOM. Uses composedPath() to correctly
   * detect clicks that cross shadow boundaries.
   *
   * @param {MouseEvent} e
   */
  function onMouseDown(e) {
    if (host?.contains(e.target)) return;

    const path = e.composedPath?.() || [];
    if (path.includes(floatingIcon) || path.includes(popupCard)) return;

    hideFloatingIcon();
    removePopup();
  }

  /**
   * Escape key handler: dismisses both the floating icon and popup card.
   * @param {KeyboardEvent} e
   */
  function onKeyDown(e) {
    if (e.key === 'Escape') {
      hideFloatingIcon();
      removePopup();
    }
  }

  /**
   * @type {number|null} The window.scrollY value captured when the popup opened.
   * Used to detect if the user has scrolled away significantly.
   */
  let scrollAnchor = null;

  /**
   * Scroll handler (passive).
   *
   * Always hides the floating icon on any scroll (it's absolutely positioned
   * and would appear detached from the now-moved selection).
   *
   * For the popup (fixed-positioned), tolerates up to 100px of scroll
   * drift before auto-dismissing. This lets users scroll slightly to read
   * the popup without losing it, but closes it if they navigate away.
   */
  function onScroll() {
    hideFloatingIcon();

    if (!popupCard) return;

    if (scrollAnchor === null) {
      scrollAnchor = window.scrollY;
      return;
    }

    if (Math.abs(window.scrollY - scrollAnchor) > 100) {
      removePopup();
      scrollAnchor = null;
    }
  }

  // ── Init ───────────────────────────────────────────────────────────
  // All listeners use capture phase (true) so they fire before the page's
  // own handlers, ensuring the extension can intercept and stopPropagation
  // for its own UI elements. Scroll is passive for performance.

  document.addEventListener('mouseup', onMouseUp, true);
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, { passive: true });

  // ── Shadow DOM styles ──────────────────────────────────────────────

  /**
   * Returns the full CSS stylesheet string injected into the closed shadow root.
   *
   * Styles are scoped via Shadow DOM encapsulation so they cannot be
   * overridden by the host page's CSS. Includes dark mode support via
   * prefers-color-scheme media query. The :host uses `all: initial` to
   * reset any inherited styles from the document.
   *
   * @returns {string} CSS text for the shadow root.
   */
  function getShadowStyles() {
    return `
      :host {
        all: initial;
        position: absolute;
        top: 0;
        left: 0;
        z-index: 2147483647;
        pointer-events: none;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
      }

      *, *::before, *::after {
        box-sizing: border-box;
      }

      .cs-float-icon {
        position: absolute;
        pointer-events: auto;
        width: 28px;
        height: 28px;
        border: none;
        border-radius: 50%;
        background: #4f46e5;
        color: white;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 2px 8px rgba(0,0,0,0.22);
        opacity: 0;
        transform: scale(0.7);
        transition: opacity 0.15s ease, transform 0.15s ease, background 0.15s ease;
        z-index: 2147483647;
        padding: 0;
      }
      .cs-float-icon:hover {
        background: #4338ca;
        transform: scale(1.1);
      }
      .cs-float-icon.cs-visible {
        opacity: 1;
        transform: scale(1);
      }
      .cs-float-icon svg {
        pointer-events: none;
      }

      .cs-popup {
        position: fixed;
        pointer-events: auto;
        width: 360px;
        max-width: calc(100vw - 16px);
        background: #ffffff;
        border: 1px solid #e5e7eb;
        border-radius: 12px;
        box-shadow: 0 8px 30px rgba(0,0,0,0.14), 0 2px 8px rgba(0,0,0,0.08);
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 0.15s ease, transform 0.15s ease;
        z-index: 2147483647;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        color: #1f2937;
        font-size: 14px;
        line-height: 1.5;
      }
      .cs-popup.cs-visible {
        opacity: 1;
        transform: translateY(0);
      }

      .cs-popup-close {
        position: absolute;
        top: 6px;
        right: 8px;
        background: none;
        border: none;
        font-size: 20px;
        color: #9ca3af;
        cursor: pointer;
        width: 28px;
        height: 28px;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 6px;
        transition: background 0.12s, color 0.12s;
        padding: 0;
        pointer-events: auto;
        line-height: 1;
      }
      .cs-popup-close:hover {
        background: #f3f4f6;
        color: #4b5563;
      }

      .cs-popup-body {
        padding: 16px;
        overflow-y: auto;
        flex: 1;
        overscroll-behavior: contain;
      }

      .cs-popup-header {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 12px;
        padding-right: 24px;
      }
      .cs-popup-word {
        font-size: 18px;
        font-weight: 700;
        color: #111827;
      }
      .cs-popup-pos {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #4f46e5;
        background: #eef2ff;
        padding: 2px 8px;
        border-radius: 100px;
      }

      .cs-popup-section {
        margin-bottom: 10px;
      }
      .cs-popup-section:last-of-type {
        margin-bottom: 0;
      }
      .cs-popup-label {
        font-size: 12px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: #6b7280;
        margin-bottom: 3px;
      }
      .cs-popup-text {
        color: #374151;
        font-size: 14px;
      }

      .cs-popup-example {
        margin-top: 12px;
        padding-top: 10px;
        border-top: 1px solid #f3f4f6;
        font-style: italic;
        color: #6b7280;
        font-size: 13px;
      }

      .cs-loading {
        display: flex;
        align-items: center;
        gap: 10px;
        color: #6b7280;
        font-size: 14px;
      }

      .cs-spinner {
        width: 18px;
        height: 18px;
        border: 2.5px solid #e5e7eb;
        border-top-color: #4f46e5;
        border-radius: 50%;
        animation: cs-spin 0.7s linear infinite;
        flex-shrink: 0;
      }
      @keyframes cs-spin {
        to { transform: rotate(360deg); }
      }

      .cs-popup-error {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 10px;
        color: #b91c1c;
        font-size: 13px;
      }

      .cs-retry-btn {
        background: #4f46e5;
        color: #fff;
        border: none;
        padding: 6px 16px;
        border-radius: 6px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.12s;
      }
      .cs-retry-btn:hover {
        background: #4338ca;
      }

      .cs-popup-footer {
        padding: 6px 16px;
        border-top: 1px solid #f3f4f6;
        font-size: 11px;
        color: #9ca3af;
        text-align: right;
      }

      /* Dark mode */
      @media (prefers-color-scheme: dark) {
        .cs-popup {
          background: #1f2937;
          border-color: #374151;
          color: #e5e7eb;
          box-shadow: 0 8px 30px rgba(0,0,0,0.4), 0 2px 8px rgba(0,0,0,0.25);
        }
        .cs-popup-close {
          color: #6b7280;
        }
        .cs-popup-close:hover {
          background: #374151;
          color: #d1d5db;
        }
        .cs-popup-word {
          color: #f9fafb;
        }
        .cs-popup-pos {
          background: #312e81;
          color: #a5b4fc;
        }
        .cs-popup-label {
          color: #9ca3af;
        }
        .cs-popup-text {
          color: #d1d5db;
        }
        .cs-popup-example {
          border-top-color: #374151;
          color: #9ca3af;
        }
        .cs-loading {
          color: #9ca3af;
        }
        .cs-spinner {
          border-color: #374151;
          border-top-color: #818cf8;
        }
        .cs-popup-error {
          color: #fca5a5;
        }
        .cs-popup-footer {
          border-top-color: #374151;
          color: #6b7280;
        }
      }
    `;
  }
})();
