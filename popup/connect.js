/* global browser, LangslySubscriptionOffer */
const views = Object.fromEntries(['loading', 'pending', 'success', 'subscription', 'error'].map(name => [name, document.getElementById(`${name}-view`)]));
const t = (key, fallback) => window.LangslyI18n?.t(key, fallback) || fallback;
const send = (type, extra = {}) => browser.runtime.sendMessage({ type, ...extra });
let state;
let busy = false;
// Which of the three steps on the left is current for a given panel state.
const STEP_FOR_VIEW = { loading: 1, pending: 2, error: 1, subscription: 3, success: 3 };
function show(name) {
  Object.entries(views).forEach(([key, node]) => node.classList.toggle('hidden', key !== name));
  const current = STEP_FOR_VIEW[name] || 1;
  document.querySelectorAll('.connect-step').forEach((step) => {
    const n = Number(step.dataset.step);
    step.classList.toggle('is-current', n === current);
    step.classList.toggle('is-done', n < current || (name === 'success' && n === 3));
  });
}
browser.storage.local.get('themeTokens').then(({ themeTokens }) => {
  if (window.LangslyTheme) window.LangslyTheme.applyThemeTokensToDocument(document.documentElement, themeTokens);
});
let subscribeUrl = '';
async function showConnected() {
  const account = await send('GET_STATUS');
  subscribeUrl = account?.subscribeUrl || subscribeUrl;
  LangslySubscriptionOffer.render(views.subscription, account?.plan);
  show(account?.subscriptionRequired ? 'subscription' : 'success');
}
function render(next) {
  state = next;
  if (state.status === 'connected') { void showConnected(); return; }
  if (['expired', 'denied', 'idle', 'cancelled'].includes(state.status)) {
    document.getElementById('error-message').textContent = state.status === 'denied'
      ? t('connectDenied', 'Connection declined. You can start again when you are ready.')
      : t('connectExpired', 'This connection expired. Restart to continue with your signed-in account.');
    show('error'); return;
  }
  document.getElementById('user-code').textContent = state.userCode || '';
  const link = document.getElementById('approval-url');
  link.href = state.verificationUri;
  link.textContent = (state.verificationUri || '').replace(/^https?:\/\//, '');
  document.getElementById('pending-message').textContent = state.status === 'offline'
    ? t('connectOffline', 'Connection interrupted. We will retry automatically.')
    : t('connectWaiting', 'Continue on Langsly to sign in and approve. Connection finishes automatically.');
  show('pending');
}
async function run(action) {
  if (busy) return;
  busy = true;
  try { await action(); }
  catch {
    document.getElementById('error-message').textContent = t('accountConnectionFailed', 'Could not connect your Langsly account. Please try again.');
    show('error');
  } finally { busy = false; }
}
async function start(restart = false) {
  show('loading');
  const account = await send('GET_STATUS');
  if (account?.isLoggedIn && !restart) { render({ status: 'connected' }); return; }
  const ua = navigator.userAgent;
  const platform = /Firefox/i.test(ua) ? (/Android/i.test(ua) ? 'firefox_android' : 'firefox_desktop') : 'chrome_desktop';
  render(await send('DEVICE_CONNECTION_BEGIN', { platform, locale: navigator.language || 'en', restart }));
  await send('DEVICE_CONNECTION_OPEN');
}
document.getElementById('open-approval').addEventListener('click', () => void run(() => send('DEVICE_CONNECTION_OPEN')));
document.getElementById('copy-approval-url').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.verificationUri);
    document.getElementById('copy-status').textContent = t('connectUrlCopied', 'Link copied.');
  } catch { document.getElementById('copy-status').textContent = t('connectUrlCopyFallback', 'Press and hold the link to copy it.'); }
});
document.getElementById('retry-connect').addEventListener('click', () => void run(() => start(true)));
document.getElementById('cancel-connect').addEventListener('click', () => void run(async () => {
  await send('DEVICE_CONNECTION_CANCEL');
  window.location.href = browser.runtime.getURL('popup/options.html');
}));
document.getElementById('subscribe-connect').addEventListener('click', async () => {
  if (!subscribeUrl) subscribeUrl = (await send('GET_STATUS'))?.subscribeUrl || 'https://langsly.com/vocab-pass/subscribe';
  browser.tabs.create({ url: subscribeUrl });
});
document.getElementById('recheck-connect').addEventListener('click', () => void run(async () => {
  show('loading');
  await send('SYNC_NOW');
  await showConnected();
}));
document.getElementById('close-connect').addEventListener('click', () => {
  window.location.href = browser.runtime.getURL('popup/popup.html');
});
// A stable, text-rich article in the language of the pages the user reads.
const SAMPLE_ARTICLES = {
  en: 'https://en.wikipedia.org/wiki/Barcelona',
  es: 'https://es.wikipedia.org/wiki/Barcelona',
  zh: 'https://zh.wikipedia.org/wiki/%E5%B7%B4%E5%A1%9E%E7%BD%97%E9%82%A3',
};
document.getElementById('try-article').addEventListener('click', async () => {
  const account = await send('GET_STATUS').catch(() => null);
  const language = String(account?.pageTextLanguage || account?.extensionSourceLanguage || 'en').toLowerCase();
  browser.tabs.create({ url: SAMPLE_ARTICLES[language] || SAMPLE_ARTICLES.en });
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.extensionDeviceAuthorization) void send('DEVICE_CONNECTION_STATUS').then(render);
  if (area === 'local' && (changes.subscriptionRequired || changes.vocabPassPlan) && state?.status === 'connected') void showConnected();
});
window.addEventListener('focus', () => void send('DEVICE_CONNECTION_STATUS').then(render));
browser.storage.local.get('frontendUrl').then(({ frontendUrl }) => {
  document.getElementById('privacy-link').href = `${frontendUrl || 'https://langsly.com'}/privacy-policy`;
});
void run(() => start());
