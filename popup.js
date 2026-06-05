const statusEl = document.getElementById('status');
const popoutBtn = document.getElementById('popout');
const openAccessibilityBtn = document.getElementById('openAccessibility');
const replacePlayerEl = document.getElementById('replacePlayer');

const DEFAULTS = { replacePlayer: false };

const getSettings = () => ({
  replacePlayer: replacePlayerEl.checked
});

const saveSettings = () => {
  chrome.storage.sync.set(getSettings());
};

const applyToTab = async (tabId, settings) => {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'MAIN',
    files: ['pip.js']
  });

  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'MAIN',
    func: (s) => {
      window.__portalPip?.applySettings(s);
    },
    args: [settings]
  });
};

openAccessibilityBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://settings/accessibility' });
});

chrome.storage.sync.get(DEFAULTS, (stored) => {
  replacePlayerEl.checked = stored.replacePlayer === true;
});

replacePlayerEl.addEventListener('change', async () => {
  saveSettings();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;

  statusEl.textContent = replacePlayerEl.checked
    ? 'Replacing player…'
    : 'Restoring original player…';
  statusEl.className = 'status';

  try {
    await applyToTab(tab.id, getSettings());

    if (!replacePlayerEl.checked) {
      statusEl.textContent = 'Original player restored.';
      statusEl.className = 'status ok';
      return;
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: () => window.__portalPip?.replacePlayer()
    });

    const replaced = results.some((r) => r.result === true);

    statusEl.textContent = replaced
      ? 'StreamLine Player active.'
      : 'No video found yet. Press play on the stream, then try again.';
    statusEl.className = replaced ? 'status ok' : 'status';
  } catch {
    statusEl.textContent = 'Could not access this tab.';
    statusEl.className = 'status';
  }
});

popoutBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;

  saveSettings();
  statusEl.textContent = 'Opening video PiP…';
  statusEl.className = 'status';

  try {
    await applyToTab(tab.id, getSettings());

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: async () => window.__portalPip?.popout()
    });

    const popped = results.some((r) => r.result === true);
    statusEl.textContent = popped
      ? 'Video PiP opened.'
      : 'No video found on this tab.';
    statusEl.className = popped ? 'status ok' : 'status';
  } catch {
    statusEl.textContent = 'Could not access this tab.';
    statusEl.className = 'status';
  }
});
