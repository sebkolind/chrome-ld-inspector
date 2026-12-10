// Background service worker: registers the capture scripts on allowed domains
// and stores the flags they report.

const DEBUG_KEY = 'ldext_debug';
const SCRIPT_IDS = ['ld-main', 'ld-relay'];
const MAX_FLAGS = 2000;
const HOSTNAME_RE = /^[a-z0-9.-]+$/i;

let debugEnabled = null;
let trackedDomainsCache = null;

async function isDebugEnabled() {
  if (debugEnabled === null) {
    const result = await chrome.storage.local.get(DEBUG_KEY);
    debugEnabled = result[DEBUG_KEY] === true;
  }
  return debugEnabled;
}

async function log(level, ...args) {
  if (await isDebugEnabled()) console[level]('[LD Extension]', ...args);
}

// Runs async tasks one at a time so storage read-modify-writes don't overlap.
function createQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

const enqueueFlags = createQueue();
const enqueueDomains = createQueue();
const enqueueSync = createQueue();

function originPattern(hostname) {
  return `*://${hostname}/*`;
}

function hostnameFromOrigin(origin) {
  const match = /^\*:\/\/([^/]+)\/\*$/.exec(origin);
  return match && HOSTNAME_RE.test(match[1]) ? match[1].toLowerCase() : null;
}

async function getTrackedDomains() {
  if (!trackedDomainsCache) {
    const { config } = await chrome.storage.sync.get('config');
    const domains = Array.isArray(config?.trackedDomains) ? config.trackedDomains : [];
    trackedDomainsCache = domains.filter((d) => typeof d === 'string' && HOSTNAME_RE.test(d));
  }
  return trackedDomainsCache;
}

function updateTrackedDomains(update) {
  return enqueueDomains(async () => {
    const { config } = await chrome.storage.sync.get('config');
    const current = Array.isArray(config?.trackedDomains) ? config.trackedDomains : [];
    const next = update(current);
    if (next.length === current.length && next.every((d, i) => d === current[i])) return;
    await chrome.storage.sync.set({ config: { ...config, trackedDomains: next, version: 2 } });
    trackedDomainsCache = null;
  });
}

// Register the MAIN-world hook and the ISOLATED-world relay only on domains
// that are both tracked and granted host permission.
function syncContentScripts() {
  return enqueueSync(async () => {
    const domains = await getTrackedDomains();
    const granted = [];
    for (const domain of domains) {
      if (await chrome.permissions.contains({ origins: [originPattern(domain)] })) {
        granted.push(domain);
      }
    }

    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
    if (registered.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
    }

    if (granted.length === 0) {
      await log('log', 'No permitted domains, capture scripts unregistered');
      return;
    }

    const matches = granted.map(originPattern);
    await chrome.scripting.registerContentScripts([
      { id: 'ld-main', js: ['injected.js'], matches, runAt: 'document_start', world: 'MAIN' },
      { id: 'ld-relay', js: ['content.js'], matches, runAt: 'document_start' }
    ]);
    await log('log', 'Capture scripts registered for', granted);
  }).catch((error) => log('error', 'Failed to sync content scripts:', error));
}

function isExtensionPage(sender) {
  return sender.id === chrome.runtime.id && !sender.tab && !!sender.url?.startsWith(chrome.runtime.getURL(''));
}

async function isTrackedSender(sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 || !sender.url) return false;
  try {
    const { hostname } = new URL(sender.url);
    return (await getTrackedDomains()).includes(hostname);
  } catch {
    return false;
  }
}

function extractFlags(data) {
  let flagsData = data;
  if (!Array.isArray(data) && data.flags && typeof data.flags === 'object') {
    flagsData = data.flags;
  }

  const flags = [];
  if (Array.isArray(flagsData)) {
    for (const flag of flagsData) {
      if (flag && typeof flag.key === 'string') {
        flags.push({ key: flag.key, value: flag.value !== undefined ? flag.value : flag });
      }
    }
  } else {
    for (const [key, flagData] of Object.entries(flagsData)) {
      const flag = { key };
      if (flagData && typeof flagData === 'object') {
        if ('value' in flagData) {
          flag.value = flagData.value;
          flag.version = flagData.version;
          flag.variation = flagData.variation;
          flag.trackEvents = flagData.trackEvents;
        } else {
          flag.value = flagData.current ?? flagData.default ?? flagData;
        }
      } else {
        flag.value = flagData;
      }
      flags.push(flag);
    }
  }

  return flags.slice(0, MAX_FLAGS);
}

function processLaunchDarklyData(data) {
  return enqueueFlags(async () => {
    const timestamp = Date.now();
    const flags = extractFlags(data);
    if (flags.length === 0) {
      await log('warn', 'No flags extracted from data structure');
      return;
    }

    const existing = await chrome.storage.local.get(['ldFlags', 'flagTimestamps']);
    const previousValues = new Map((existing.ldFlags || []).map((f) => [f.key, JSON.stringify(f.value)]));
    const previousTimestamps = existing.flagTimestamps || {};
    const flagTimestamps = {};

    for (const flag of flags) {
      const unchanged = previousValues.get(flag.key) === JSON.stringify(flag.value);
      flagTimestamps[flag.key] = unchanged && previousTimestamps[flag.key] ? previousTimestamps[flag.key] : timestamp;
      flag.lastChanged = flagTimestamps[flag.key];
    }

    try {
      await chrome.storage.local.set({ ldFlags: flags, lastUpdated: timestamp, flagTimestamps });
      await log('log', `Stored ${flags.length} LaunchDarkly flags`);
    } catch (error) {
      await log('error', 'Storage error:', error);
      if (error.message?.includes('QUOTA_EXCEEDED')) {
        await chrome.storage.local.set({ ldFlags: flags.slice(0, 100), lastUpdated: timestamp, flagTimestamps });
      }
    }
  }).catch((error) => log('error', 'Error processing LaunchDarkly data:', error));
}

// Listeners are registered synchronously at top level so they survive
// service worker restarts.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'LD_FLAGS_CAPTURED') {
    if (!message.data || typeof message.data !== 'object') return false;
    isTrackedSender(sender).then((trusted) => {
      if (trusted) processLaunchDarklyData(message.data);
      else log('warn', 'Ignored flags from untrusted sender:', sender.url);
    });
    return false;
  }

  if ((message.type === 'TRACK_DOMAIN' || message.type === 'UNTRACK_DOMAIN') && isExtensionPage(sender)) {
    const hostname = typeof message.hostname === 'string' ? message.hostname.toLowerCase() : '';
    if (!HOSTNAME_RE.test(hostname)) {
      sendResponse({ ok: false });
      return false;
    }
    const update = message.type === 'TRACK_DOMAIN'
      ? (domains) => (domains.includes(hostname) ? domains : [...domains, hostname])
      : (domains) => domains.filter((d) => d !== hostname);
    updateTrackedDomains(update)
      .then(syncContentScripts)
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.sync.set({ config: { trackedDomains: [], version: 2 } });
  } else if (details.reason === 'update') {
    // Keys written by older versions that are no longer used.
    await chrome.storage.local.remove(['ldProjectKey', 'ldEnvironmentKey']);
  }
  syncContentScripts();
});

chrome.runtime.onStartup.addListener(syncContentScripts);

// Track the domain here too, in case the popup closed while Chrome's
// permission prompt was open.
chrome.permissions.onAdded.addListener(({ origins = [] }) => {
  const hosts = origins.map(hostnameFromOrigin).filter(Boolean);
  if (hosts.length === 0) return syncContentScripts();
  updateTrackedDomains((domains) => [...new Set([...domains, ...hosts])]).then(syncContentScripts);
});

chrome.permissions.onRemoved.addListener(({ origins = [] }) => {
  const hosts = origins.map(hostnameFromOrigin).filter(Boolean);
  if (hosts.length === 0) return syncContentScripts();
  updateTrackedDomains((domains) => domains.filter((d) => !hosts.includes(d))).then(syncContentScripts);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[DEBUG_KEY]) {
    debugEnabled = changes[DEBUG_KEY].newValue === true;
  }
  if (area === 'sync' && changes.config) {
    trackedDomainsCache = null;
    syncContentScripts();
  }
});
