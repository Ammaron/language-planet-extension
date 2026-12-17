# AMO listing copy — Langsly Vocab Pass 0.2.18

Version 0.2.18 is the current source candidate. These instructions do not establish a signed artifact, store submission, publication, or installed-device acceptance.

## Summary

Learn from the websites you already read. Langsly Vocab Pass highlights words and phrases from your synchronized Langsly vocabulary, provides contextual meaning and audio, and records trusted learning interactions.

## Description

Vocab Pass connects to your Langsly account through a short-lived device code. Once connected, it synchronizes your vocabulary, difficulty, and theme, then highlights learned terms on supported websites. Tap a highlight for translation, phrase meaning, contextual disambiguation, audio, and feedback controls. Site controls let you pause or block Vocab Pass, and an offline cache preserves recently synchronized vocabulary.

Vocab Pass automatically avoids browser-internal and Langsly pages, pages with password fields, and baseline authentication, banking, payment, government, health, and legal pages, plus a bundled list of major banks, card issuers, patient portals, webmail, chat and private-document sites. Those baseline protections cannot be disabled.

Automatic processing may send the current domain, matched phrases, or a short bounded piece of visible sentence context to Langsly and, when translation or disambiguation needs it, the AI service Langsly uses, which its privacy policy names. Vocab Pass does not send complete pages, form values, hidden text, or full URLs. See Langsly's privacy policy before connecting.

Vocab Pass is a paid subscription: US$5 per month, billed by Langsly through Stripe after any free trial shown at sign-up, cancel anytime from your Langsly account. Langsly lessons stay free; the extension needs a Langsly account with an active Vocab Pass subscription.

## Compatibility

- Firefox Desktop 140.0 or later
- Firefox for Android 142.0 or later
- One add-on ID: `vocabpass@languageplanet.app`

## Release notes

Firefox release candidate; publication status requires store evidence. Adds desktop/Android parity, device-code account connection, automatic phrase and contextual disambiguation, audio fallback, themes, difficulty controls, per-site controls, encounter tracking, offline synchronization, mobile layouts, and hardened sensitive-page protections.

## Required AMO data declarations

- `authenticationInfo`: short-lived device authorization and Langsly account tokens.
- `browsingActivity`: the current hostname and site-block state used for activation controls and abuse limits.
- `websiteActivity`: trusted taps and automatic highlight exposures used for learning analytics.
- `websiteContent`: matched phrases or bounded visible sentence context used for translation and disambiguation.

The extension does not sell data. A reported sentence is stored for human review only when the user ticks "Include this sentence", and is deleted within 90 days. The privacy policy must name Langsly and its AI service provider as applicable recipients and describe automatic processing before submission.
