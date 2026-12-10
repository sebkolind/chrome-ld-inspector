// Runs in the page's MAIN world on allowed domains. Hooks fetch and XHR and
// forwards LaunchDarkly JSON responses to the relay content script.
(function() {
  const URL_PATTERNS = ['launchdarkly', 'app.ld.', 'clientstream.launchdarkly'];

  function isLaunchDarklyUrl(url) {
    return !!url && URL_PATTERNS.some((pattern) => url.includes(pattern));
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input?.url;
  }

  function isJson(contentType) {
    return !!contentType && contentType.includes('application/json');
  }

  function forward(data, url) {
    window.postMessage({ type: 'LD_FLAGS_FROM_PAGE', data, url, timestamp: Date.now() }, location.origin);
  }

  const originalFetch = window.fetch;

  window.fetch = async function(...args) {
    const response = await originalFetch.apply(this, args);
    const url = requestUrl(args[0]);

    if (isLaunchDarklyUrl(url) && response.ok && isJson(response.headers.get('content-type'))) {
      response.clone().json().then((data) => forward(data, url), () => {});
    }

    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this._ldUrl = url == null ? '' : String(url);
    return originalOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function(...args) {
    if (isLaunchDarklyUrl(this._ldUrl)) {
      this.addEventListener('load', function() {
        if (this.status < 200 || this.status >= 300) return;
        if (!isJson(this.getResponseHeader('content-type'))) return;
        if (this.responseType !== '' && this.responseType !== 'text') return;
        if (!this.responseText || !this.responseText.trim()) return;
        try {
          forward(JSON.parse(this.responseText), this._ldUrl);
        } catch {
          // Not valid JSON
        }
      }, { once: true });
    }

    return originalSend.apply(this, args);
  };
})();
