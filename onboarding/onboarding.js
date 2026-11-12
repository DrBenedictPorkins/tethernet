/**
 * Tethernet Onboarding / Consent Script
 */

const checkbox = document.getElementById('consent-checkbox');
const hintsCheckbox = document.getElementById('hints-checkbox');
const enableBtn = document.getElementById('enable-btn');

checkbox.addEventListener('change', () => {
  enableBtn.disabled = !checkbox.checked;
});

enableBtn.addEventListener('click', async () => {
  if (!checkbox.checked) return;

  // Decided here rather than left at 'ask'. A setting nobody is shown is a setting
  // nobody turns on, and this is the one moment the user is already reading the terms.
  await chrome.storage.local.set({
    tethernetConsent: true,
    tethernetHintsMode: hintsCheckbox.checked ? 'on' : 'off',
  });

  enableBtn.textContent = 'Enabled!';
  enableBtn.style.backgroundColor = '#28a745';

  setTimeout(() => window.close(), 800);
});

// User Scripts step. State is read on load; shown as on / not on with the same wording
// as the popup. A failed or empty response leaves the status and button hidden.
const usStatus = document.getElementById('userscripts-status');
const usBtn = document.getElementById('userscripts-btn');
const usUrl = document.getElementById('userscripts-url');

function renderUserScripts(res) {
  usStatus.classList.add('hidden');
  usBtn.classList.add('hidden');
  usUrl.classList.add('hidden');
  if (!res || !res.state) return;
  if (res.state === 'on') {
    usStatus.textContent = 'Allow User Scripts is on.';
    usStatus.classList.remove('hidden');
    return;
  }
  const settingsUrl = `chrome://extensions/?id=${res.extensionId}`;
  if (res.state === 'old') {
    usStatus.textContent = 'Strict-CSP sites need Chrome 135 or later.';
    usStatus.classList.remove('hidden');
    return;
  }
  usStatus.textContent = (res.chromeMajor != null && res.chromeMajor < 138)
    ? 'Strict-CSP sites need Developer mode.'
    : 'Strict-CSP sites need "Allow User Scripts".';
  usStatus.classList.remove('hidden');
  usBtn.classList.remove('hidden');
  usBtn.onclick = () => {
    chrome.tabs.create({ url: settingsUrl }).catch(() => {
      usBtn.classList.add('hidden');
      usUrl.textContent = settingsUrl;
      usUrl.classList.remove('hidden');
    });
  };
}

chrome.runtime.sendMessage({ type: 'get_user_scripts_state' })
  .then(renderUserScripts)
  .catch(() => renderUserScripts(null));

chrome.storage.local.get(['tethernetConsent', 'tethernetHintsMode']).then(({ tethernetConsent, tethernetHintsMode }) => {
  if (tethernetHintsMode) hintsCheckbox.checked = tethernetHintsMode === 'on';
  if (tethernetConsent) {
    checkbox.checked = true;
    enableBtn.disabled = false;
    enableBtn.textContent = 'Already Enabled';
    enableBtn.style.backgroundColor = '#28a745';
  }
});
