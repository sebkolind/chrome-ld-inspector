// Runs in the ISOLATED world on allowed domains. Relays flag data posted by
// injected.js (MAIN world) to the background service worker.
(function() {
  let debugMode = false;
  chrome.storage.local.get('ldext_debug').then((result) => {
    debugMode = result.ldext_debug === true;
  }, () => {});

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;

    const message = event.data;
    if (!message || typeof message !== 'object' || message.type !== 'LD_FLAGS_FROM_PAGE') return;
    if (!message.data || typeof message.data !== 'object') return;
    if (typeof message.url !== 'string' || typeof message.timestamp !== 'number') return;

    const ageMs = Date.now() - message.timestamp;
    if (ageMs < 0 || ageMs > 60000) return;

    if (debugMode) console.log('[LD Extension] Received flags from page:', message.url, message.data);

    chrome.runtime.sendMessage({
      type: 'LD_FLAGS_CAPTURED',
      data: message.data,
      url: message.url,
      timestamp: message.timestamp
    }).catch(() => {
      // Extension was reloaded or the service worker is unavailable
    });
  });
})();
