(function () {
  'use strict';

  const SYNC_DEFAULTS = { replacePlayer: false };
  const LOCAL_DEFAULTS = { volume: 0.75 };

  const broadcast = (syncSettings, localSettings) => {
    window.dispatchEvent(
      new CustomEvent('streamline-settings', {
        detail: {
          replacePlayer: syncSettings.replacePlayer === true,
          ...localSettings
        }
      })
    );
  };

  const loadAndBroadcast = () => {
    chrome.storage.sync.get(SYNC_DEFAULTS, (syncSettings) => {
      chrome.storage.local.get(LOCAL_DEFAULTS, (localSettings) => {
        broadcast(syncSettings, localSettings);
      });
    });
  };

  loadAndBroadcast();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.replacePlayer) {
      loadAndBroadcast();
    }
    if (area === 'local' && changes.volume) {
      loadAndBroadcast();
    }
  });

  window.addEventListener('streamline-volume-change', (e) => {
    const volume = e.detail?.volume;
    if (typeof volume !== 'number' || volume <= 0 || volume > 1) return;
    chrome.storage.local.set({ volume });
  });
})();
