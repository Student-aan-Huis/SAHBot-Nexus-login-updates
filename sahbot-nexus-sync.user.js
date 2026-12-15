// ==UserScript==
// @name         SAHBot Nexus-cookie Sync
// @namespace    https://github.com/Student-aan-Huis/SAHBot-Nexus-login
// @version      1.6.4
// @description  Stuurt de Student aan Huis Nexus-cookie naar het SAHBot-dashboard, zonder browserextensie.
// @updateURL    https://addon.sahbot.koend.nl/sahbot-nexus-sync.meta.js
// @downloadURL  https://addon.sahbot.koend.nl/sahbot-nexus-sync.user.js
// @match        https://app.studentaanhuis.nl/*
// @match        https://bramdebot.nl/*
// @run-at       document-idle
// @noframes
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.registerMenuCommand
// @grant        GM_registerMenuCommand
// @grant        GM_cookie
// ==/UserScript==

// Userscript-variant van de extensie, bedoeld voor Safari via Tampermonkey,
// zodat er geen niet-ondertekende extensie nodig is. Werkt in twee helften die via de opslag van de userscript-manager
// communiceren (die opslag is per script en geldt voor alle sites):
//
// 1. Op app.studentaanhuis.nl leest het script de Nexus-cookie en bewaart die.
// 2. Op het SAHBot-dashboard stuurt het de bewaarde cookie met een gewone
//    same-origin POST naar /api/nexus/cookie. Het sessiecookie van het dashboard
//    gaat daardoor gewoon mee, ook in Safari.
//
// Extra dashboards (bijv. een testomgeving) voeg je toe in Tampermonkey via de
// scriptinstellingen → *Gebruikers-matches* (User matches). Een extra
// `// @match`-regel hierboven werkt ook, maar gaat bij een automatische update
// verloren. Elk dashboard krijgt de cookie zodra je het opent (of als het al
// openstaat).
//
// Versie en updates: de release-build (build-extension.yml) zet @version gelijk
// aan het versienummer van de extensie en publiceert het script naar de
// publieke updates-repo (addon.sahbot.koend.nl). Tampermonkey werkt het via
// @updateURL/@downloadURL automatisch bij. De @version hier in git is alleen de
// basisversie; pas die niet met de hand aan.
//
// De Nexus-cookie is HttpOnly en staat dus niet in document.cookie. Het script
// leest hem via GM_cookie, en dat heeft alleen Tampermonkey. Managers zonder
// GM_cookie (zoals de app "Userscripts") kunnen de cookie niet lezen.

(function () {
  'use strict';

  const NEXUS_HOST = 'app.studentaanhuis.nl';
  const NEXUS_COOKIE_NAME = '_student_aan_huis_key_v2';

  // Hoe vaak een open tabblad opnieuw kijkt (Nexus: is de cookie veranderd?
  // dashboard: is er een nieuwe cookie om te versturen?).
  const POLL_MS = 60 * 1000;
  // Ook zonder wijziging de cookie periodiek opnieuw sturen, net als het
  // alarm van de extensie (standaard elk uur).
  const RESEND_MS = 60 * 60 * 1000;
  // Na een mislukte poging (bijv. niet ingelogd) niet elke minuut opnieuw.
  const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
  const FETCH_TIMEOUT_MS = 15000;

  const KEY_COOKIE = 'nexusCookie'; // { value, at }
  const keySent = (origin) => `sent:${origin}`; // { value, at, ok }

  // --- Kleine laag over de verschillende GM-API's -------------------------
  // "Userscripts" (Safari) en Greasemonkey 4 kennen GM.* (promises),
  // Tampermonkey kent beide. We proberen GM.* eerst.

  async function getValue(key, fallback) {
    if (typeof GM !== 'undefined' && GM.getValue) return GM.getValue(key, fallback);
    if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
    throw new Error('geen GM.getValue/GM_getValue beschikbaar');
  }

  async function setValue(key, value) {
    if (typeof GM !== 'undefined' && GM.setValue) return GM.setValue(key, value);
    if (typeof GM_setValue === 'function') return GM_setValue(key, value);
    throw new Error('geen GM.setValue/GM_setValue beschikbaar');
  }

  function registerMenu(label, fn) {
    try {
      if (typeof GM !== 'undefined' && GM.registerMenuCommand) GM.registerMenuCommand(label, fn);
      else if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand(label, fn);
    } catch {
      // Menu is optioneel; niet elke manager ondersteunt het.
    }
  }

  // --- Melding rechtsonder ------------------------------------------------

  function toast(text, ok) {
    const el = document.createElement('div');
    el.textContent = `SAHBot-sync: ${text}`;
    el.style.cssText = [
      'position:fixed',
      'right:16px',
      'bottom:16px',
      'z-index:2147483647',
      'max-width:360px',
      'padding:10px 14px',
      'border-radius:8px',
      'font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif',
      'color:#fff',
      `background:${ok ? '#2e7d32' : '#c62828'}`,
      'box-shadow:0 4px 12px rgba(0,0,0,.25)',
      'cursor:pointer',
    ].join(';');
    el.addEventListener('click', () => el.remove());
    (document.body || document.documentElement).appendChild(el);
    setTimeout(() => el.remove(), ok ? 4000 : 10000);
  }

  // --- Nexus: cookie lezen en bewaren -------------------------------------

  function readFromDocumentCookie() {
    for (const part of document.cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      if (part.slice(0, idx).trim() === NEXUS_COOKIE_NAME) return part.slice(idx + 1).trim();
    }
    return null;
  }

  // Tampermonkey: GM_cookie kan ook HttpOnly-cookies lezen (indien toegestaan).
  function readFromGmCookie() {
    return new Promise((resolve) => {
      if (typeof GM_cookie === 'undefined' || !GM_cookie.list) return resolve(null);
      try {
        GM_cookie.list({ url: `https://${NEXUS_HOST}/`, name: NEXUS_COOKIE_NAME }, (cookies, error) => {
          if (error || !cookies || !cookies.length) return resolve(null);
          resolve(cookies[0].value || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function readNexusCookie() {
    return readFromDocumentCookie() || (await readFromGmCookie());
  }

  async function captureCookie(manual) {
    const value = await readNexusCookie();
    if (!value) {
      // Op de loginpagina is er nog geen cookie; alleen bij een handmatige
      // poging melden, anders krijg je bij elke paginalaad een foutmelding.
      if (manual) {
        toast(
          'Kon de Nexus-cookie niet lezen. Ben je ingelogd? Gebruik Tampermonkey en sta ' +
            'GM_cookie toe; andere userscript-managers kunnen deze HttpOnly-cookie niet lezen.',
          false,
        );
      }
      return;
    }
    const stored = await getValue(KEY_COOKIE, null);
    if (!stored || stored.value !== value) {
      await setValue(KEY_COOKIE, { value, at: Date.now() });
      if (manual || !stored) toast('Nexus-cookie opgeslagen. Open het SAHBot-dashboard om te versturen.', true);
    } else if (manual) {
      toast('Nexus-cookie is ongewijzigd en al opgeslagen.', true);
    }
  }

  function runOnNexus() {
    captureCookie(false);
    setInterval(() => captureCookie(false), POLL_MS);
    registerMenu('Nexus-cookie nu opslaan', () => captureCookie(true));
  }

  // --- Dashboard: bewaarde cookie versturen -------------------------------

  async function postCookie(value) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${location.origin}/api/nexus/cookie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ cookie: value }),
        signal: controller.signal,
      });
      let body = {};
      try {
        body = await res.json();
      } catch {
        // Geen JSON-antwoord; val terug op de HTTP-status
      }
      if (res.status === 401) {
        return { ok: false, error: 'Niet ingelogd op SAHBot. Log in op het dashboard; daarna gaat het vanzelf.' };
      }
      if (!res.ok || body.ok === false) {
        return { ok: false, error: body.error || `SAHBot antwoordde met HTTP ${res.status}` };
      }
      return { ok: true };
    } catch (err) {
      const error =
        err.name === 'AbortError'
          ? `Verbinden met SAHBot duurde te lang (meer dan ${FETCH_TIMEOUT_MS / 1000}s).`
          : `Verbinden met SAHBot mislukt: ${err.message}`;
      return { ok: false, error };
    } finally {
      clearTimeout(timeout);
    }
  }

  let busy = false;

  // `onLoad`: bij het laden van de pagina een eerdere mislukking meteen opnieuw
  // proberen, want meestal heb je dan net ingelogd op het dashboard.
  async function syncToDashboard(manual, onLoad = false) {
    if (busy) return;
    busy = true;
    try {
      const stored = await getValue(KEY_COOKIE, null);
      if (!stored || !stored.value) {
        if (manual) toast(`Nog geen Nexus-cookie opgeslagen. Open eerst ${NEXUS_HOST} en log in.`, false);
        return;
      }

      const key = keySent(location.origin);
      const sent = await getValue(key, null);
      const now = Date.now();
      if (!manual && sent && sent.value === stored.value) {
        const wait = sent.ok ? RESEND_MS : onLoad ? 0 : RETRY_AFTER_FAILURE_MS;
        if (now - sent.at < wait) return;
      }

      const result = await postCookie(stored.value);
      await setValue(key, { value: stored.value, at: now, ok: result.ok });

      // Alleen melden als er iets verandert (nieuwe cookie, of de uitkomst
      // draait om) of bij een handmatige poging. De stille herhaling elk uur,
      // of elke 10 minuten opnieuw dezelfde fout, hoeft geen melding.
      const changed = !sent || sent.value !== stored.value || sent.ok !== result.ok;
      if (manual || changed) {
        toast(result.ok ? 'Nexus-cookie verstuurd naar SAHBot.' : result.error, result.ok);
      }
    } finally {
      busy = false;
    }
  }

  function runOnDashboard() {
    syncToDashboard(false, true);
    setInterval(() => syncToDashboard(false), POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncToDashboard(false);
    });
    registerMenu('Nexus-cookie nu naar SAHBot sturen', () => syncToDashboard(true));
  }

  if (location.hostname === NEXUS_HOST) runOnNexus();
  else runOnDashboard();
})();
