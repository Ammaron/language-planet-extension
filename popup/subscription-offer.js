// What the "no Vocab Pass" notice says in the popup, Settings and the connect page. The trial and the price come from
// the account's own plan (GET_STATUS), so free days are offered only when the server says this account can have them.
(function initLangslySubscriptionOffer(global) {
  const t = (key, substitutions, fallback) => global.LangslyI18n.t(key, substitutions, fallback);

  // The server sends "$5/month"; say it in the reader's language. Anything else is shown as sent.
  function priceText(plan) {
    const shown = plan && typeof plan.priceDisplay === 'string' ? plan.priceDisplay.trim() : '';
    const monthly = /^(\$\d+(?:\.\d{2})?)\/month$/.exec(shown);
    return monthly ? t('pricePerMonth', [monthly[1]], `${monthly[1]} a month`) : shown;
  }

  function offer(plan) {
    const price = priceText(plan);
    const days = plan && !plan.hasAccess && plan.trialAvailable === true && Number.isInteger(plan.trialDays) ? plan.trialDays : 0;
    if (days > 0 && price) {
      return {
        title: t('trialOfferTitle', [days], `Try Vocab Pass free for ${days} days`),
        body: plan.trialRequiresCard === false
          ? t('trialOfferBody', [price], `No card needed. After that, it's ${price}. Start on Langsly, then select Sync now.`)
          : t('trialOfferBodyCard', [price], `After that, it's ${price}. Start on Langsly, then select Sync now.`),
        button: t('startFreeDays', 'Start my free days'),
        trial: true,
      };
    }
    return {
      title: price
        ? t('subscriptionRequiredTitlePriced', [price], `Vocab Pass needs an active subscription (${price})`)
        : t('subscriptionRequiredTitle', 'Vocab Pass needs an active subscription ($5/month)'),
      body: t('subscriptionRequiredBody', 'Highlighting is paused. Subscribe on Langsly, then select Sync now.'),
      button: t('subscribeOnLangsly', 'Subscribe on Langsly'),
      trial: false,
    };
  }

  function render(root, plan) {
    const text = offer(plan);
    for (const [key, value] of [['subscriptionRequiredTitle', text.title], ['subscriptionRequiredBody', text.body], ['subscribeOnLangsly', text.button]]) {
      const element = root.querySelector(`[data-i18n="${key}"]`);
      if (element) element.textContent = value;
    }
  }

  global.LangslySubscriptionOffer = { offer, render };
})(globalThis);
