import "./compat.js";
import { api, getSettings } from "./api.js";
import { browseId, hasNetflixAccess, watchId } from "./netflix.js";
import { getResolved, hasDirectoryAccess, hasStreamingAccess, isStreamingUrl, rememberObservedStreamingUrl, resolveStreamingUrl, scWatchId, SC_VIXCLOUD_ORIGINS } from "./sc.js";
import { auWatchId, getAnimeOrigins, hasAnimeAccess, isAnimeUrl, VIXCLOUD_ORIGINS } from "./au.js";
import { hasPrimeAccess, isPrimeUrl, PRIME_ORIGINS } from "./prime.js";

/*
 * CineLoop background worker.
 *
 * Mentre e' aperta una scheda di riproduzione di Netflix, Prime Video o
 * StreamingCommunity, manda un heartbeat a CineLoop una volta al minuto con
 * l'URL e il titolo di quella scheda, piu' cio' che sta riproducendo il
 * player (serie, stagione, episodio), letto da player-title.js, prime-page.js
 * o sc-page.js.
 * Legge solo questo: niente cookie, niente altro contenuto delle pagine,
 * nessun altro sito. StreamingCommunity cambia dominio di continuo: il link
 * aggiornato viene letto dal pulsante "StreamingCommunity" di
 * https://www.streaming-community.how/ (sc.js), dopo che l'utente ha
 * concesso quei siti dal popup.
 */

const HEARTBEAT = "heartbeat";
/** Un player in pausa e' silenzioso; dopo cosi' tempo senza audio smette di segnalare. */
const SILENT_LIMIT_MS = 10 * 60 * 1000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(HEARTBEAT, { periodInMinutes: 1 });
  enablePlayerTitle();
  enablePrimeTabs();
  enableAnimePage();
  enableScPage();
  rememberOpenTabs();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(HEARTBEAT, { periodInMinutes: 1 });
  enablePlayerTitle();
  enableAnimePage();
  enableScPage();
  rememberOpenTabs();
});
chrome.permissions.onAdded.addListener(() => {
  enablePlayerTitle();
  enableAnimePage();
  enableScPage();
});
chrome.permissions.onRemoved.addListener(() => {
  disableUnauthorizedScripts();
});

/** Detect a valid SC watch tab already open when the extension starts. */
async function rememberOpenTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => remember(tab).catch(() => {})));
}

async function disableUnauthorizedScripts() {
  const removals = [];
  if (!(await hasNetflixAccess())) removals.push("player-title", NETFLIX_PLAYER_SCRIPT);
  if (!(await hasAnimeAccess())) removals.push("au-page");
  if (!(await hasStreamingAccess())) removals.push("sc-page");
  if (removals.length) {
    await chrome.scripting.unregisterContentScripts({ ids: removals }).catch(() => {});
  }
}

const PLAYER_SCRIPT = "player-title";
const SC_SCRIPT = "sc-page";
const AU_SCRIPT = "au-page";
const PAGE_SCRIPTS = ["compat.js", "player-title.js", "party-sync.js"];
/** Runs in the page itself, where Netflix's player lives: seeks for watching together. */
const NETFLIX_PLAYER_SCRIPT = "netflix-player";

/**
 * Una volta concesso netflix.com, fa girare player-title.js sulle sue pagine
 * (anche nelle schede gia' aperte), cosi' serie ed episodio vengono riconosciuti.
 */
async function enablePlayerTitle() {
  if (!(await hasNetflixAccess())) return;
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [PLAYER_SCRIPT] });
  if (registered.length > 0) await chrome.scripting.unregisterContentScripts({ ids: [PLAYER_SCRIPT] });
  await chrome.scripting.registerContentScripts([
    { id: PLAYER_SCRIPT, matches: ["https://www.netflix.com/*"], js: PAGE_SCRIPTS, runAt: "document_idle", persistAcrossSessions: true },
  ]);
  const main = await chrome.scripting.getRegisteredContentScripts({ ids: [NETFLIX_PLAYER_SCRIPT] });
  if (main.length > 0) await chrome.scripting.unregisterContentScripts({ ids: [NETFLIX_PLAYER_SCRIPT] });
  await chrome.scripting
    .registerContentScripts([
      { id: NETFLIX_PLAYER_SCRIPT, matches: ["https://www.netflix.com/*"], js: ["netflix-player.js"], world: "MAIN", runAt: "document_idle", persistAcrossSessions: true },
    ])
    .catch(() => {});
  for (const tab of await chrome.tabs.query({ url: "https://www.netflix.com/*" })) {
    if (!tab.id) continue;
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: PAGE_SCRIPTS }).catch(() => {});
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["netflix-player.js"], world: "MAIN" }).catch(() => {});
  }
}

/**
 * prime-page.js e' dichiarato nel manifest e parte da solo sulle pagine nuove;
 * le schede di Prime Video gia' aperte quando l'estensione viene installata o
 * aggiornata lo ricevono qui.
 */
async function enablePrimeTabs() {
  if (!(await hasPrimeAccess())) return;
  for (const tab of await chrome.tabs.query({ url: PRIME_ORIGINS })) {
    if (tab.id) chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["compat.js", "prime-page.js", "party-sync.js"] }).catch(() => {});
  }
}

/**
 * Sul dominio StreamingCommunity risolto fa girare sc-page.js, che legge
 * serie, stagione, episodio e avanzamento del video.
 */
async function enableScPage() {
  const resolved = await getResolved();
  if (!resolved?.origin) return;
  if (!(await hasStreamingAccess())) return;
  const match = `${resolved.origin}/*`;
  // Dynamic registration is not reliable on every Firefox version/state.
  // Never let it block direct injection into tabs that are already open.
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [SC_SCRIPT] });
    if (registered.length > 0) await chrome.scripting.unregisterContentScripts({ ids: [SC_SCRIPT] });
    await chrome.scripting.registerContentScripts([
      { id: SC_SCRIPT, matches: [match], js: ["compat.js", "sc-page.js", "party-sync.js"], allFrames: true, runAt: "document_idle", persistAcrossSessions: true },
    ]);
  } catch {
    // The direct injection below is the fallback for existing StreamingCommunity tabs.
  }
  for (const tab of await chrome.tabs.query({ url: match })) {
    if (tab.id) chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["compat.js", "sc-page.js", "party-sync.js"] }).catch(() => {});
  }
  // The actual video is often cross-origin in a VixCloud iframe. Register the
  // same lightweight progress reader on supported VixCloud hosts under the
  // StreamingCommunity permission bundle, without a second consent prompt.
  for (const pattern of SC_VIXCLOUD_ORIGINS) {
    await enableScFrameOrigin(pattern.replace(/\/\*$/, ""));
  }
  const { scFrameOrigins = [] } = await chrome.storage.session.get("scFrameOrigins");
  for (const origin of scFrameOrigins) await enableScFrameOrigin(origin);
}

/** Ricorda un host iframe osservato da una scheda StreamingCommunity autorizzata. */
async function rememberScFrameOrigin(tabId, senderUrl, origin) {
  if (!tabId || !(await isStreamingUrl(senderUrl))) return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || await isStreamingUrl(origin)) return false;
  const { scFrameOrigins = [] } = await chrome.storage.session.get("scFrameOrigins");
  await chrome.storage.session.set({ scFrameOrigins: [...new Set([...scFrameOrigins, parsed.origin])].slice(-15) });
  if (await chrome.permissions.contains({ origins: ["https://*/*"] }) ||
      await chrome.permissions.contains({ origins: [parsed.origin + "/*"] })) {
    await enableScFrameOrigin(parsed.origin);
  }
  return true;
}

/** Inject progress tracking into VixCloud frames embedded by StreamingCommunity. */
async function enableScFrameOrigin(origin) {
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.hostname === "www.streaming-community.how") return false;
  if (!(await chrome.permissions.contains({ origins: [parsed.origin + "/*"] }))) return false;
  const id = "sc-frame-" + parsed.hostname.replace(/[^a-z0-9_-]/gi, "-");
  try {
    const old = await chrome.scripting.getRegisteredContentScripts({ ids: [id] }).catch(() => []);
    if (old.length) await chrome.scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
    await chrome.scripting.registerContentScripts([{
      id, matches: [parsed.origin + "/*"], js: ["compat.js", "sc-page.js", "party-sync.js"],
      allFrames: true, runAt: "document_idle", persistAcrossSessions: true,
    }]);
  } catch {
    // A registration error on one VixCloud host must not stop the other hosts.
  }
  const resolved = await getResolved();
  if (resolved?.origin) {
    const tabs = await chrome.tabs.query({ url: `${resolved.origin}/*` }).catch(() => []);
    await Promise.all(tabs.filter((tab) => tab.id).map((tab) =>
      chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["compat.js", "sc-page.js", "party-sync.js"] }).catch(() => {})
    ));
  }
  return true;
}

/** Sui domini AnimeUnity autorizzati fa girare au-page.js: titolo, episodio e avanzamento del video. */
async function enableAnimePage() {
  if (!(await hasAnimeAccess())) return;
  // Derive concrete origins from open AnimeUnity tabs as well as stored grants.
  // Firefox may report a broad HTTPS grant differently in permissions.getAll().
  const animeOrigins = await getAnimeOrigins();
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [AU_SCRIPT] });
    if (registered.length > 0) await chrome.scripting.unregisterContentScripts({ ids: [AU_SCRIPT] });
    if (animeOrigins.length > 0) {
      await chrome.scripting.registerContentScripts([
        { id: AU_SCRIPT, matches: animeOrigins, js: ["compat.js", "au-page.js", "party-sync.js"], allFrames: true, runAt: "document_idle", persistAcrossSessions: true },
      ]);
    }
  } catch {
    // Explicit injection below also covers Firefox builds where registration fails.
  }
  // Query/filter tabs directly instead of relying on URL patterns that may be
  // missing when the browser reports only the broad HTTPS permission.
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const animeTabs = allTabs.filter((tab) => isAnimeUrl(tab.url ?? ""));
  for (const tab of animeTabs) {
    if (tab.id) chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["compat.js", "au-page.js", "party-sync.js"] }).catch(() => {});
  }
  // Register each supported VixCloud host under the same AnimeUnity permission
  // grant and inject into currently open embedded players without another prompt.
  for (const pattern of VIXCLOUD_ORIGINS) {
    const origin = pattern.replace(/\/\*$/, "");
    await enableAnimeFrameOrigin(origin);
  }
}


/** Store HTTPS iframe origins discovered from an authorized AnimeUnity tab. */
async function rememberAnimeFrameOrigin(tabId, senderUrl, origin) {
  if (!isAnimeUrl(senderUrl)) return;
  let parsed;
  try { parsed = new URL(origin); } catch { return; }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || isAnimeUrl(parsed.origin)) return;
  const { auFrameOrigins = [] } = await chrome.storage.session.get("auFrameOrigins");
  await chrome.storage.session.set({
    auFrameOrigins: [...new Set([...auFrameOrigins, parsed.origin])].slice(-10),
    auFrameTabId: tabId,
  });
  // A one-time HTTPS grant also covers newly discovered embedded player hosts.
  if (await chrome.permissions.contains({ origins: ["https://*/*"] })) {
    await enableAnimeFrameOrigin(parsed.origin);
  }
}

/** Inject the reader into the video iframe after the user grants its host. */
async function enableAnimeFrameOrigin(origin) {
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || isAnimeUrl(parsed.origin)) return false;
  if (!(await chrome.permissions.contains({ origins: [parsed.origin + "/*"] }))) return false;
  const id = "au-frame-" + parsed.hostname.replace(/[^a-z0-9_-]/gi, "-");
  // Registration may fail in Firefox; still inject into already-open frames.
  try {
    const old = await chrome.scripting.getRegisteredContentScripts({ ids: [id] }).catch(() => []);
    if (old.length) await chrome.scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
    await chrome.scripting.registerContentScripts([{
      id, matches: [parsed.origin + "/*"], js: ["compat.js", "au-page.js", "party-sync.js"], allFrames: true,
      runAt: "document_idle", persistAcrossSessions: true,
    }]);
  } catch {
    // Existing tabs are handled by the explicit injection below.
  }
  // Inject into every currently open AnimeUnity tab. A single remembered tab ID
  // caused the last opened tab to steal progress/watch-party updates from others.
  const animeTabs = (await chrome.tabs.query({}).catch(() => [])).filter((tab) => isAnimeUrl(tab.url ?? ""));
  await Promise.all(animeTabs.filter((tab) => tab.id).map((tab) =>
    chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ["compat.js", "au-page.js", "party-sync.js"],
    }).catch(() => {})
  ));
  return true;
}

chrome.alarms.onAlarm.addListener((alarm) => alarm.name === HEARTBEAT && tick());

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  // When a provider page is replaced by CineLoop in the same tab, capture the
  // old provider state before remember() overwrites its stored URL.
  if (change.url && tab.url) {
    const { server } = await getSettings().catch(() => ({ server: "" }));
    try {
      if (server && new URL(tab.url).origin === new URL(server).origin) {
        await queueCompletionConfirmation(tabId).catch(() => {});
      }
    } catch {}
  }
  if (change.url || change.title || "audible" in change) {
    await remember(tab).catch(() => {});
    if (change.url || change.title) tick();
  }
  if (change.status === "complete" || change.url) await showCompletionPrompt(tabId).catch(() => {});
  // Reliable Firefox fallback: inject after AnimeUnity finishes loading, even
  // if the dynamic content-script registration was rejected or not persisted.
  if (change.status === "complete" && isAnimeUrl(tab.url)) {
    hasAnimeAccess().then((allowed) => {
      if (allowed) {
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ["compat.js", "au-page.js", "party-sync.js"],
        }).catch(() => {});
      }
    }).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  // Closing a provider tab is not proof of completion: ask on the next CineLoop visit.
  queueCompletionConfirmation(tabId).then(async () => {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (active?.id) await showCompletionPrompt(active.id).catch(() => {});
  }).catch(() => {});
  tick();
});
chrome.tabs.onActivated.addListener(async ({ tabId, previousTabId }) => {
  if (Number.isInteger(previousTabId)) await queueCompletionConfirmation(previousTabId).catch(() => {});
  await showCompletionPrompt(tabId).catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.scResolved) enableScPage();
  if (changes.paused || changes.token) tick();
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type === "tick") {
    tick().then(reply, () => reply(null));
    return true;
  }
  if (message?.type === "resolve-sc") {
    resolveStreamingUrl({ force: Boolean(message.force) }).then(reply, () => reply(null));
    return true;
  }
  if (message?.type === "enable-anime") {
    enableAnimePage().then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "enable-sc") {
    enableScPage().then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "sc-origin") {
    getResolved().then((r) => reply(r?.origin ?? null), () => reply(null));
    return true;
  }
  if (message?.type === "manual-progress") {
    manualProgress(message).then((ok) => reply(ok), () => reply(false));
    return true;
  }
  if (message?.type === "completion-pending") {
    chrome.storage.local.get("pendingCompletion").then(({ pendingCompletion }) => reply(pendingCompletion ?? null), () => reply(null));
    return true;
  }
  if (message?.type === "completion-decision" && typeof message.key === "string" && ["confirm", "dismiss"].includes(message.action)) {
    finishPendingCompletion(message.key, message.action === "confirm").then(reply, () => reply(false));
    return true;
  }
  if (message?.type === "rezero-choice" && sender.tab?.id && isAnimeUrl(sender.url ?? "")) {
    api("/api/extension/status").then((status) => reply(status?.rezeroChoice ?? null), () => reply(null));
    return true;
  }
  if (message?.type === "au-frame-origin" && sender.tab?.id && typeof message.origin === "string") {
    rememberAnimeFrameOrigin(sender.tab.id, sender.url, message.origin).then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "enable-au-frame" && typeof message.origin === "string") {
    enableAnimeFrameOrigin(message.origin).then(reply, () => reply(false));
    return true;
  }
  if (message?.type === "sc-frame-origin" && sender.tab?.id &&
      typeof message.origin === "string") {
    rememberScFrameOrigin(sender.tab.id, sender.url ?? sender.tab.url, message.origin).then(reply, () => reply(false));
    return true;
  }
  if (message?.type === "au-debug" && sender.tab?.id &&
      message.snapshot && typeof message.snapshot === "object") {
    (async () => {
      if (!isAnimeUrl(sender.tab.url ?? "")) return;
      const s = message.snapshot;
      const safe = {
        at: typeof s.at === "string" ? s.at.slice(0, 40) : new Date().toISOString(),
        host: typeof s.host === "string" ? s.host.slice(0, 120) : "",
        frameUrl: typeof sender.url === "string" ? sender.url.slice(0, 400) : "",
        frameId: Number.isInteger(sender.frameId) ? sender.frameId : 0,
        pageUrl: typeof s.pageUrl === "string" ? s.pageUrl.slice(0, 500) : "",
        path: typeof s.path === "string" ? s.path.slice(0, 300) : "",
        document: s.document && typeof s.document === "object" ? {
          title: String(s.document.title ?? "").slice(0, 200),
          readyState: String(s.document.readyState ?? "").slice(0, 20),
          h1: String(s.document.h1 ?? "").slice(0, 200),
          bodyText: String(s.document.bodyText ?? "").slice(0, 1200),
        } : null,
        extracted: s.extracted && typeof s.extracted === "object" ? s.extracted : {},
        pageMetadata: s.pageMetadata && typeof s.pageMetadata === "object" ? s.pageMetadata : null,
        player: s.player && typeof s.player === "object" ? s.player : null,
        video: s.video && typeof s.video === "object" ? s.video : null,
        route: s.route && typeof s.route === "object" ? s.route : null,
      };
      const { auDebug = {} } = await chrome.storage.session.get("auDebug");
      const records = Array.isArray(auDebug[sender.tab.id]) ? auDebug[sender.tab.id] : [];
      const fingerprint = JSON.stringify(safe);
      if (records.length && records[records.length - 1].fingerprint === fingerprint) return;
      records.push({ ...safe, fingerprint });
      await chrome.storage.session.set({ auDebug: { ...auDebug, [sender.tab.id]: records.slice(-50) } });
    })().then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "sc-debug" && sender.tab?.id &&
      message.snapshot && typeof message.snapshot === "object") {
    (async () => {
      if (!(await isStreamingUrl(sender.tab.url ?? ""))) return;
      const snapshot = message.snapshot;
      const safe = {
        at: typeof snapshot.at === "string" ? snapshot.at.slice(0, 40) : new Date().toISOString(),
        host: typeof snapshot.host === "string" ? snapshot.host.slice(0, 120) : "",
        frameUrl: typeof sender.url === "string" ? sender.url.slice(0, 300) : "",
        frameId: Number.isInteger(sender.frameId) ? sender.frameId : 0,
        path: typeof snapshot.path === "string" ? snapshot.path.slice(0, 300) : "",
        episodeId: typeof snapshot.episodeId === "string" && /^\d{1,12}$/.test(snapshot.episodeId) ? snapshot.episodeId : null,
        extracted: snapshot.extracted && typeof snapshot.extracted === "object" ? snapshot.extracted : {},
        documentState: snapshot.documentState && typeof snapshot.documentState === "object" ? {
          readyState: typeof snapshot.documentState.readyState === "string" ? snapshot.documentState.readyState.slice(0, 20) : null,
          title: typeof snapshot.documentState.title === "string" ? snapshot.documentState.title.slice(0, 180) : "",
          bodyText: typeof snapshot.documentState.bodyText === "string" ? snapshot.documentState.bodyText.slice(0, 600) : "",
          bodyChildTags: Array.isArray(snapshot.documentState.bodyChildTags) ? snapshot.documentState.bodyChildTags.slice(0, 30) : [],
          appTree: Array.isArray(snapshot.documentState.appTree) ? snapshot.documentState.appTree.slice(0, 20) : [],
          globalSignals: Array.isArray(snapshot.documentState.globalSignals) ? snapshot.documentState.globalSignals.slice(0, 80) : [],
          inlineScriptSignals: Array.isArray(snapshot.documentState.inlineScriptSignals) ? snapshot.documentState.inlineScriptSignals.slice(0, 12) : [],
          scriptCount: Number.isInteger(snapshot.documentState.scriptCount) ? snapshot.documentState.scriptCount : 0,
          scripts: Array.isArray(snapshot.documentState.scripts) ? snapshot.documentState.scripts.slice(0, 40) : [],
          resources: Array.isArray(snapshot.documentState.resources) ? snapshot.documentState.resources.slice(0, 50) : [],
          shadowHosts: Array.isArray(snapshot.documentState.shadowHosts) ? snapshot.documentState.shadowHosts.slice(0, 20) : [],
        } : null,
        inertia: snapshot.inertia && typeof snapshot.inertia === "object" ? {
          present: Boolean(snapshot.inertia.present),
          dataPageLength: Number.isFinite(snapshot.inertia.dataPageLength) ? snapshot.inertia.dataPageLength : 0,
          component: typeof snapshot.inertia.component === "string" ? snapshot.inertia.component.slice(0, 100) : null,
          propKeys: Array.isArray(snapshot.inertia.propKeys) ? snapshot.inertia.propKeys.filter((v) => typeof v === "string").slice(0, 60) : [],
          titleKeys: Array.isArray(snapshot.inertia.titleKeys) ? snapshot.inertia.titleKeys.filter((v) => typeof v === "string").slice(0, 40) : [],
          titleValue: typeof snapshot.inertia.titleValue === "string" ? snapshot.inertia.titleValue.slice(0, 160) : null,
          episodeKeys: Array.isArray(snapshot.inertia.episodeKeys) ? snapshot.inertia.episodeKeys.filter((v) => typeof v === "string").slice(0, 40) : [],
          episodeId: snapshot.inertia.episodeId != null ? String(snapshot.inertia.episodeId).slice(0, 32) : null,
          season: Number.isInteger(snapshot.inertia.season) ? snapshot.inertia.season : null,
          episode: Number.isInteger(snapshot.inertia.episode) ? snapshot.inertia.episode : null,
        } : null,
        titleCandidates: Array.isArray(snapshot.titleCandidates) ? snapshot.titleCandidates.slice(0, 8) : [],
        episodeTexts: Array.isArray(snapshot.episodeTexts) ? snapshot.episodeTexts.slice(0, 35) : [],
        counts: snapshot.counts && typeof snapshot.counts === "object" ? snapshot.counts : {},
        frames: Array.isArray(snapshot.frames) ? snapshot.frames.slice(0, 15) : [],
        playerVideo: snapshot.playerVideo ?? null,
      };
      const { scDebug = {} } = await chrome.storage.session.get("scDebug");
      const records = Array.isArray(scDebug[sender.tab.id]) ? scDebug[sender.tab.id] : [];
      const fingerprint = JSON.stringify(safe);
      if (records.length && records[records.length - 1].fingerprint === fingerprint) return;
      records.push({ ...safe, fingerprint });
      await chrome.storage.session.set({ scDebug: { ...scDebug, [sender.tab.id]: records.slice(-50) } });
    })().then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "player-title" && sender.tab?.id) {
    playerTitle(sender.tab.id, message).then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "prime-player" && sender.tab?.id) {
    primePlayer(sender.tab.id, message).then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "player-progress" && sender.tab?.id && typeof message.progress === "number" && Number.isFinite(message.progress) && message.progress >= 0 && message.progress <= 1) {
    frameProgress(sender.tab.id, message).then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === "party-context" && sender.tab?.id) {
    partyContext(sender.tab).then(reply, () => reply(null));
    return true;
  }
  if (message?.type === "party-report" && sender.tab?.id) {
    partyReport(message).then(reply, () => reply(null));
    return true;
  }
  if (message?.type === "current") {
    current().then(reply, () => reply(null));
    return true;
  }
  return false;
});

/**
 * Cambia la voce di una scheda. Gli aggiornamenti avvengono uno alla volta,
 * cosi' il resoconto del player e un evento della scheda non si sovrascrivono.
 */
let tabsQueue = Promise.resolve();
function updateTab(tabId, change) {
  const run = tabsQueue.then(async () => {
    const { tabs = {} } = await chrome.storage.session.get("tabs");
    const entry = tabs[tabId] ?? {};
    const result = change(entry);
    tabs[tabId] = entry;
    await chrome.storage.session.set({ tabs });
    return result;
  });
  tabsQueue = run.catch(() => {});
  return run;
}

/** Per scheda: l'ultimo id serie visto prima della riproduzione e l'ultimo audio. */
async function remember(tab) {
  if (!tab?.id || !tab.url) return;
  const onNetflix = Boolean(watchId(tab.url) || browseId(tab.url));
  const onAnime = isAnimeUrl(tab.url);
  const onPrime = isPrimeUrl(tab.url);
  // If the user opened a watch URL on a new SC hostname, remember that origin.
  // Content access still waits for the browser permission prompt.
  const observedOrigin = await rememberObservedStreamingUrl(tab.url);
  const onStreaming = Boolean(observedOrigin) || await isStreamingUrl(tab.url);
  if (!onNetflix && !onAnime && !onPrime && !onStreaming) return;
  await updateTab(tab.id, (entry) => {
    entry.url = tab.url;
    entry.documentTitle = tab.title ?? "";
    if (onNetflix && !watchId(tab.url)) entry.parentId = browseId(tab.url);
    if (tab.audible || !entry.audibleAt) entry.audibleAt = Date.now();
  });
}

/**
 * A nearly-finished episode creates a pending question, never an automatic completion.
 * The decision is shown only when the user returns to the configured CineLoop origin.
 */
async function queueCompletionConfirmation(tabId) {
  const { token, paused } = await getSettings();
  if (!token || paused) return false;
  const { tabs = {} } = await chrome.storage.session.get("tabs");
  const entry = tabs[tabId];
  const player = entry?.player;
  const url = typeof entry?.url === "string" ? entry.url : "";
  const providerId = isAnimeUrl(url) ? "animeunity"
    : (await isStreamingUrl(url)) ? "streamingcommunity"
    : watchId(url) ? "netflix" : null;
  if (!providerId || !player || Date.now() - (player.at ?? 0) > 20_000) return false;
  const position = player.position;
  const duration = player.duration;
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0 || position < 0 || position > duration) return false;
  const threshold = Math.max(30, Math.min(120, duration * 0.03));
  if (duration - position > threshold) return false;

  const episodeKey = [
    providerId, player.watchId ?? "", player.season ?? "", player.episode ?? "",
    player.episodeId ?? "", (() => { try { return new URL(url).pathname; } catch { return url; } })(),
  ].join("|");
  const { completionDecisions = {}, pendingCompletion: existing } = await chrome.storage.local.get(["completionDecisions", "pendingCompletion"]);
  const decision = completionDecisions[episodeKey];
  const decisionCooldown = decision?.decision === "confirmed" ? 30 * 24 * 60 * 60 * 1000 : 10 * 60 * 1000;
  if (decision && Date.now() - decision.at < decisionCooldown) return false;
  if (existing?.key === episodeKey && Date.now() - existing.createdAt < 24 * 60 * 60 * 1000) return true;

  const nextUrl = player.nextEpisodeUrl
    ? await validatedNextEpisodeUrl(url, player.nextEpisodeUrl)
    : null;
  const pending = {
    key: episodeKey, providerId, url, documentTitle: entry.documentTitle ?? "",
    player: {
      watchId: player.watchId ?? "",
      title: typeof player.title === "string" ? player.title.slice(0, 200) : "",
      season: Number.isInteger(player.season) ? player.season : null,
      episode: Number.isInteger(player.episode) ? player.episode : null,
      episodeId: typeof player.episodeId === "string" ? player.episodeId : null,
      position, duration,
      nextEpisode: Number.isInteger(player.nextEpisode) ? player.nextEpisode : null,
    },
    nextUrl, createdAt: Date.now(),
  };
  await chrome.storage.local.set({ pendingCompletion: pending });
  return true;
}

async function showCompletionPrompt(tabId) {
  const { pendingCompletion: pending } = await chrome.storage.local.get("pendingCompletion");
  if (!pending || Date.now() - pending.createdAt > 24 * 60 * 60 * 1000) return false;
  const { server, token, paused } = await getSettings();
  if (!server || !token || paused) return false;
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return false; }
  let serverOrigin, tabOrigin;
  try { serverOrigin = new URL(server).origin; tabOrigin = new URL(tab.url ?? "").origin; } catch { return false; }
  if (tabOrigin !== serverOrigin) return false;
  const allowed = await chrome.permissions.contains({ origins: [serverOrigin + "/*"] }).catch(() => false);
  if (!allowed) return false;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["completion-confirm.js"] }).catch(() => {});
  return true;
}

async function finishPendingCompletion(key, confirmed) {
  const { pendingCompletion: pending, completionDecisions = {} } = await chrome.storage.local.get(["pendingCompletion", "completionDecisions"]);
  if (!pending || pending.key !== key || Date.now() - pending.createdAt > 24 * 60 * 60 * 1000) return false;
  completionDecisions[key] = { decision: confirmed ? "confirmed" : "dismissed", at: Date.now() };
  const recent = Object.entries(completionDecisions).sort((a, b) => b[1].at - a[1].at).slice(0, 100);
  if (!confirmed) {
    await chrome.storage.local.set({ completionDecisions: Object.fromEntries(recent), pendingCompletion: null });
    return true;
  }

  const player = pending.player;
  const commonHints = {
    completionConfirmed: true,
    ...(player.title ? { title: player.title } : {}),
    ...(Number.isInteger(player.season) && player.season > 0 ? { season: player.season } : {}),
    ...(Number.isInteger(player.episode) && player.episode > 0 ? { episode: player.episode } : {}),
    ...(player.episodeId ? { episodeId: player.episodeId } : {}),
    position: Math.round(player.duration * 10) / 10,
    duration: Math.round(player.duration * 10) / 10,
    progress: 1,
  };
  try {
    await api("/api/extension/observe", {
      method: "POST",
      body: {
        providerId: pending.providerId, url: pending.url,
        documentTitle: pending.documentTitle, hints: commonHints,
        observedAt: new Date().toISOString(),
      },
    });
    // Advance only when the provider exposed a verified next-episode URL.
    if (pending.nextUrl && Number.isInteger(player.nextEpisode)) {
      await api("/api/extension/observe", {
        method: "POST",
        body: {
          providerId: pending.providerId, url: pending.nextUrl,
          documentTitle: pending.documentTitle,
          hints: {
            ...(player.title ? { title: player.title } : {}),
            ...(Number.isInteger(player.season) && player.season > 0 ? { season: player.season } : {}),
            episode: player.nextEpisode, progress: 0, position: 0,
          },
          observedAt: new Date().toISOString(),
        },
      });
    }
  } catch {
    return false;
  }
  await chrome.storage.local.set({ completionDecisions: Object.fromEntries(recent), pendingCompletion: null });
  await tick().catch(() => {});
  return true;
}

/** Validate the page URL against the URL already observed for this tab. */
async function validatedCurrentProviderUrl(reportedValue, knownValue) {
  if (typeof reportedValue !== "string" || typeof knownValue !== "string") return knownValue;
  let reported, known;
  try { reported = new URL(reportedValue); known = new URL(knownValue); } catch { return knownValue; }
  if (reported.protocol !== "https:" || reported.origin !== known.origin) return knownValue;
  if (isAnimeUrl(knownValue)) {
    return /^\/anime\/\d{1,9}(?:[-/?#]|$)/i.test(reported.pathname) ? reported.toString() : knownValue;
  }
  if (!(await isStreamingUrl(knownValue))) return knownValue;
  const validPath = /^\/(?:[a-z]{2}\/)?watch\/\d{1,9}(?:\/|$)|^\/titles?\/\d{1,9}(?:[-/?#]|$)/i;
  return validPath.test(reported.pathname) && reported.pathname === known.pathname ? reported.toString() : knownValue;
}

/** Accept only a next-episode link on the same provider title/page. */
async function validatedNextEpisodeUrl(currentValue, candidateValue) {
  if (typeof currentValue !== "string" || typeof candidateValue !== "string") return null;
  let currentUrl, candidate;
  try {
    currentUrl = new URL(currentValue);
    candidate = new URL(candidateValue);
  } catch { return null; }
  if (currentUrl.protocol !== "https:" || candidate.protocol !== "https:" || candidate.origin !== currentUrl.origin) return null;
  candidate.hash = "";
  candidate.searchParams.delete("cineloopResume");
  if (isAnimeUrl(currentValue)) {
    const currentMatch = /^\/anime\/(\d{1,9})(?:[-/]|$)/i.exec(currentUrl.pathname);
    const nextMatch = /^\/anime\/(\d{1,9})[-/][^/]+\/(\d{1,12})(?:\/$|$)/i.exec(candidate.pathname);
    if (!currentMatch || !nextMatch || currentMatch[1] !== nextMatch[1]) return null;
    return candidate.toString();
  }
  if (!(await isStreamingUrl(currentValue))) return null;
  const validPath = /^\/(?:[a-z]{2}\/)?watch\/\d{1,9}(?:\/|$)|^\/titles?\/\d{1,9}(?:[-/?#]|$)/i;
  const currentEpisodeId = currentUrl.searchParams.get("e");
  const nextEpisodeId = candidate.searchParams.get("e");
  if (!validPath.test(currentUrl.pathname) || !validPath.test(candidate.pathname) ||
      candidate.pathname !== currentUrl.pathname || !currentEpisodeId ||
      !/^\d{1,12}$/.test(currentEpisodeId) || !nextEpisodeId ||
      !/^\d{1,12}$/.test(nextEpisodeId) || nextEpisodeId === currentEpisodeId) return null;
  return candidate.toString();
}

/** Cio' che il player dice essere sullo schermo, per scheda, finche' non cambia episodio. */
async function playerTitle(tabId, m) {
  if (typeof m.watchId !== "string" || typeof m.title !== "string") return;
  const reportedSeason = Number.isInteger(m.season) ? m.season : null;
  const reportedEpisode = Number.isInteger(m.episode) ? m.episode : null;
  const episodeId = typeof m.episodeId === "string" && /^\d{1,12}$/.test(m.episodeId) ? m.episodeId : null;
  const now = Date.now();
  const progress = typeof m.progress === "number" && m.progress >= 0 && m.progress <= 1 ? m.progress : null;
  const sequence = Number.isSafeInteger(m.sequence) && m.sequence >= 0 ? m.sequence : null;
  const { tabs: knownTabs = {} } = await chrome.storage.session.get("tabs");
  const reportedPageUrl = typeof m.pageUrl === "string" ? m.pageUrl : knownTabs[tabId]?.url ?? "";
  const pageUrl = await validatedCurrentProviderUrl(reportedPageUrl, knownTabs[tabId]?.url ?? "");
  const nextEpisodeUrl = await validatedNextEpisodeUrl(pageUrl, m.nextEpisodeUrl);
  const nextEpisode = Number.isInteger(m.nextEpisode) && reportedEpisode !== null && m.nextEpisode === reportedEpisode + 1
    ? m.nextEpisode
    : null;
  let effectiveProgressForFlush = null;
  let accepted = true;
  let previousPlayer = null;
  const shouldFlush = await updateTab(tabId, (entry) => {
    const was = entry.player;
    previousPlayer = was ?? null;
    const manual = entry.manualCoordinate;
    const manualMatches = Boolean(manual && manual.watchId === m.watchId &&
      (manual.episodeId ? manual.episodeId === episodeId : manual.pageUrl === pageUrl));
    if (manual && !manualMatches) delete entry.manualCoordinate;
    const season = manualMatches && Number.isInteger(manual.season) ? manual.season : reportedSeason;
    const episode = manualMatches && Number.isInteger(manual.episode) ? manual.episode : reportedEpisode;
    if (sequence !== null && Number.isSafeInteger(was?.sequence) && sequence < was.sequence) {
      accepted = false;
      return false;
    }
    const identityChanged = was?.watchId !== m.watchId || was?.title !== m.title || was?.episode !== episode || was?.episodeId !== episodeId || was?.season !== season;
    const frameMatchesEpisode = entry.frameProgress &&
      entry.frameProgress.watchId === m.watchId &&
      entry.frameProgress.episodeId === episodeId;
    const freshFrame = frameMatchesEpisode && now - entry.frameProgress.at < 15_000
      ? entry.frameProgress
      : null;
    const freshFrameProgress = freshFrame?.progress ?? null;
    // A new episode starts with no inherited clock. Late samples from the
    // previous episode are rejected by their watchId + episodeId pair.
    const effectiveProgress = progress ?? freshFrameProgress ?? (identityChanged ? null : was?.progress ?? null);
    effectiveProgressForFlush = effectiveProgress;
    const progressChanged = effectiveProgress !== null && (was?.progress === null || was?.progress === undefined || Math.abs(was.progress - effectiveProgress) >= 0.02);
    const flush = m.force === true || identityChanged || progressChanged || (effectiveProgress !== null && effectiveProgress >= 0.995) || m.ended === true || now - (was?.lastFlushAt ?? 0) >= 10_000;
    if (identityChanged) entry.frameProgress = null;
    entry.player = {
      watchId: m.watchId,
      title: m.title.slice(0, 200),
      season,
      episode,
      episodeId,
      ...(sequence !== null ? { sequence } : {}),
      ...(manualMatches ? { manual: true } : {}),
      progress: effectiveProgress,
      position: typeof m.position === "number" && Number.isFinite(m.position) && m.position >= 0
        ? m.position
        : freshFrame ? freshFrame.position ?? null : identityChanged ? null : was?.position ?? null,
      duration: typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0
        ? m.duration
        : freshFrame ? freshFrame.duration ?? null : identityChanged ? null : was?.duration ?? null,
      ...(pageUrl ? { url: pageUrl } : {}),
      nextEpisodeUrl: nextEpisodeUrl && nextEpisode !== null ? nextEpisodeUrl : null,
      nextEpisode,
      at: now,
      lastFlushAt: flush ? now : (was?.lastFlushAt ?? now),
    };
    return flush;
  });
  // If SC has already switched to another episode of the same title page, a
  // queued end-of-episode question for the previous ?e= is obsolete.
  if (accepted && previousPlayer?.watchId === m.watchId &&
      previousPlayer?.episodeId && episodeId && previousPlayer.episodeId !== episodeId &&
      await isStreamingUrl(pageUrl)) {
    const { pendingCompletion } = await chrome.storage.local.get("pendingCompletion");
    let sameTitlePage = false;
    try {
      sameTitlePage = new URL(pendingCompletion?.url ?? "").pathname === new URL(pageUrl).pathname;
    } catch {}
    if (pendingCompletion?.providerId === "streamingcommunity" &&
        pendingCompletion.player?.watchId === m.watchId &&
        pendingCompletion.player?.episodeId === previousPlayer.episodeId &&
        sameTitlePage) {
      await chrome.storage.local.set({ pendingCompletion: null });
    }
  }
  // Capture the episode before a provider auto-advances and overwrites its player state.
  if (accepted && (m.ended === true || (shouldFlush && effectiveProgressForFlush !== null && effectiveProgressForFlush >= 0.995))) {
    await queueCompletionConfirmation(tabId).catch(() => {});
  }
  if (shouldFlush) await tick();
}

/**
 * Il player di Prime Video, aperto o chiuso, come lo vede prime-page.js. Il
 * player non ha un indirizzo suo: l'id e' quello della pagina del titolo
 * oppure, se manca, il nome letto nel player.
 */
async function primePlayer(tabId, m) {
  const open = m.open === true && typeof m.watchId === "string" && m.watchId.length <= 240 && typeof m.title === "string";
  const changed = await updateTab(tabId, (entry) => {
    const was = entry.prime ? entry.player : null;
    if (!open) {
      entry.prime = null;
      return Boolean(was);
    }
    const season = Number.isInteger(m.season) ? m.season : null;
    const episode = Number.isInteger(m.episode) ? m.episode : null;
    entry.prime = { at: Date.now() };
    entry.player = {
      watchId: m.watchId,
      title: m.title.slice(0, 200),
      season,
      episode,
      episodeId: null,
      progress: typeof m.progress === "number" && m.progress >= 0 && m.progress <= 1 ? m.progress : null,
      at: Date.now(),
    };
    // Il video che va conta come audio per la pausa lunga (vedi pickPlaying).
    if (m.playing === true) entry.audibleAt = Date.now();
    return !was || was.watchId !== m.watchId || was.title !== entry.player.title || was.season !== season || was.episode !== episode;
  });
  if (changed) await tick();
}

/** Aggiornamento manuale di stagione, episodio e posizione, dal popup. */
async function manualProgress(m) {
  const found = await current();
  if (!found || !found.tab?.id) return false;
  const season = Number.isInteger(m.season) ? m.season : null;
  const episode = Number.isInteger(m.episode) ? m.episode : null;
  const progress = typeof m.progress === "number" && m.progress >= 0 && m.progress <= 100 ? m.progress / 100 : null;
  const episodeId = typeof m.episodeId === "string" && /^[0-9]{1,12}$/.test(m.episodeId.trim())
    ? m.episodeId.trim()
    : null;
  if (season === null && episode === null && progress === null && episodeId === null) return false;
  await updateTab(found.tab.id, (entry) => {
    const was = entry.player ?? { watchId: "", title: "" };
    entry.player = {
      ...was,
      ...(season !== null ? { season } : {}),
      ...(episode !== null ? { episode } : {}),
      ...(progress !== null ? { progress } : {}),
      ...(episodeId !== null ? { episodeId } : {}),
      manual: true,
      at: Date.now(),
    };
    entry.manualCoordinate = {
      watchId: was.watchId,
      episodeId: episodeId !== null ? episodeId : was.episodeId ?? null,
      pageUrl: typeof was.url === "string" ? was.url : found.tab.url,
      season,
      episode,
    };
  });
  await tick();
  return true;
}

/** Aggiorna la posizione usando il video letto da un iframe accessibile. */
async function frameProgress(tabId, m) {
  // Untagged iframe samples cannot be safely assigned to an episode: a late
  // event from the previous VixCloud player must never overwrite the next one.
  if (typeof m.watchId !== "string" || typeof m.episodeId !== "string" ||
      !/^\d{1,12}$/.test(m.episodeId) || !Number.isSafeInteger(m.sequence) || m.sequence < 0) return;
  const now = Date.now();
  const normalized = Math.round(m.progress * 100000) / 100000;
  const flush = await updateTab(tabId, (entry) => {
    const player = entry.player;
    if (!player || player.watchId !== m.watchId || player.episodeId !== m.episodeId ||
        (Number.isSafeInteger(player.sequence) && m.sequence < player.sequence)) return false;
    const sample = {
      watchId: m.watchId,
      episodeId: m.episodeId,
      sequence: m.sequence,
      progress: normalized,
      position: typeof m.position === "number" && Number.isFinite(m.position) && m.position >= 0 ? m.position : null,
      duration: typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0 ? m.duration : null,
      at: now,
    };
    entry.frameProgress = sample;
    const changed = m.force === true || player.progress === null || player.progress === undefined ||
      Math.abs(player.progress - normalized) >= 0.00001;
    if (changed) {
      entry.player = {
        ...player,
        sequence: m.sequence,
        progress: normalized,
        position: sample.position ?? player.position ?? null,
        duration: sample.duration ?? player.duration ?? null,
        at: now,
        lastFlushAt: now,
      };
    }
    if (now - (entry.lastFrameFlushAt ?? 0) < 10_000 && !m.force) return false;
    entry.lastFrameFlushAt = now;
    return true;
  });
  if (flush) await tick();
}

/** Context for an authorized VixCloud frame, anchored to its parent provider tab. */
async function partyContext(tab) {
  const url = typeof tab?.url === "string" ? tab.url : "";
  const { tabs = {} } = await chrome.storage.session.get("tabs");
  const player = tabs[tab.id]?.player ?? null;

  if (isAnimeUrl(url) && auWatchId(url)) {
    const canonicalUrl = new URL(url);
    canonicalUrl.searchParams.delete("cineloopResume");
    return {
      providerId: "animeunity",
      externalId: canonicalUrl.toString(),
      title: player?.title ?? tab.title ?? "",
      season: player?.season ?? null,
      episode: player?.episode ?? null,
      watchId: player?.watchId ?? null,
      episodeId: player?.episodeId ?? null,
    };
  }

  const resolved = await getResolved();
  const id = scWatchId(url);
  if (!resolved?.origin || !id || !isStreamingUrl(url)) return null;
  let canonicalUrl;
  try {
    canonicalUrl = new URL(url);
    if (canonicalUrl.origin !== resolved.origin) return null;
    canonicalUrl.hash = "";
  } catch { return null; }
  return {
    providerId: "streamingcommunity",
    externalId: id,
    title: player?.title ?? tab.title ?? "",
    season: player?.season ?? null,
    episode: player?.episode ?? null,
  };
}

/** Suggerimenti dal player, quando appartengono all'episodio dell'URL. */
function playerHints(player, id) {
  if (!player || player.watchId !== id) return {};
  return {
    ...(player.title ? { title: player.title } : {}),
    ...(player.season !== null ? { season: player.season } : {}),
    ...(player.episode !== null ? { episode: player.episode } : {}),
    ...(player.episodeId ? { episodeId: player.episodeId } : {}),
    ...(player.manual === true ? { manual: true } : {}),
    ...(player.progress !== null && player.progress !== undefined ? { progress: player.progress } : {}),
    ...(Number.isFinite(player.position) && player.position >= 0 ? { position: player.position } : {}),
    ...(Number.isFinite(player.duration) && player.duration > 0 ? { duration: player.duration } : {}),
  };
}

/** Fuori da una stanza, chiedi al server al massimo ogni tanto se ne e' partita una. */
const SOLO_CHECK_MS = 10_000;
/** Con il guarda insieme spento sul server, riprova solo ogni 30 minuti. */
const PARTY_OFF_MS = 30 * 60_000;
let soloCheckedAt = 0;

/**
 * Inoltra il resoconto del player alla stanza (guarda insieme) e ne restituisce
 * lo stato, per la pagina. Solo mentre CineLoop e' attivo e non in pausa.
 */
async function partyReport(m) {
  const { token, paused } = await getSettings();
  if (!token || paused || typeof m.externalId !== "string" || typeof m.position !== "number" || typeof m.paused !== "boolean") return null;
  const { party: known = null } = await chrome.storage.session.get("party");
  if (!known && !m.action && !m.initializing && Date.now() - soloCheckedAt < SOLO_CHECK_MS) return null;
  // Il server ha spento il guarda insieme: niente chiamate per un po'.
  const { partyOffUntil = 0 } = await chrome.storage.session.get("partyOffUntil");
  if (Date.now() < partyOffUntil) return { party: null };
  soloCheckedAt = Date.now();
  // Prime Video: the id names the whole show, the season and episode tell the episodes apart.
  const where = Object.fromEntries(["season", "episode"].filter((k) => Number.isInteger(m[k])).map((k) => [k, m[k]]));
  const body = { externalId: m.externalId, ...where, position: Math.max(0, m.position), ...(typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0 ? { duration: m.duration } : {}), paused: m.paused, ...(["play", "pause", "seek"].includes(m.action) ? { action: m.action } : {}), ...(typeof m.following === "boolean" ? { following: m.following } : {}) };
  const { party, disabled } = await api("/api/extension/party", { method: "POST", body }).catch(() => ({ party: null }));
  if (disabled) await chrome.storage.session.set({ partyOffUntil: Date.now() + PARTY_OFF_MS });
  await chrome.storage.session.set({ party: party ?? null });
  return { party };
}

/** Restituito da current() quando la scheda di riproduzione e' ferma da troppo (pausa e abbandono). */
const SILENT = { tab: { url: "" }, parentId: null };

/** Il player di Prime Video si e' fatto sentire da poco (prime-page.js scrive ogni 20 secondi). */
const PRIME_FRESH_MS = 75_000;

async function primeTabs() {
  if (!(await hasPrimeAccess())) return [];
  return chrome.tabs.query({ url: PRIME_ORIGINS }).catch(() => []);
}

async function primeOpen() {
  return (await primeTabs()).length > 0;
}

/** La scheda di Prime Video con il player aperto, se c'e'. */
async function primeCurrent() {
  const { tabs: seen = {} } = await chrome.storage.session.get("tabs");
  const playing = (await primeTabs()).filter((t) => {
    const info = seen[t.id];
    return info?.prime && Date.now() - info.prime.at < PRIME_FRESH_MS && info.player?.watchId;
  });
  if (playing.length === 0) return null;
  const found = await pickPlaying(playing, () => null);
  if (found === SILENT) return SILENT;
  return { ...found, id: found.player.watchId };
}

async function netflixOpen() {
  return (await chrome.tabs.query({ url: "https://www.netflix.com/*" })).length > 0;
}

/** C'e' almeno una scheda aperta su AnimeUnity? */
async function animeOpen() {
  if (!(await hasAnimeAccess())) return false;
  return (await chrome.tabs.query({}).catch(() => [])).some((tab) => isAnimeUrl(tab.url ?? ""));
}

/** C'e' almeno una scheda aperta sul dominio StreamingCommunity risolto? */
async function streamingOpen() {
  return (await streamingTabs()).length > 0;
}

async function streamingTabs() {
  if (!(await hasStreamingAccess())) return [];
  const resolved = await getResolved();
  if (!resolved?.origin) return [];
  try {
    return await chrome.tabs.query({ url: `${resolved.origin}/*` });
  } catch {
    return [];
  }
}

/** La scheda di riproduzione tra i provider attivi, preferendo quella attiva. */
async function current() {
  // Follow the provider the user is actually viewing. Without this check, an
  // inactive AnimeUnity tab always wins over an actively watched SC title.
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const activeUrl = active?.url ?? "";
  if (isAnimeUrl(activeUrl) && auWatchId(activeUrl) && await hasAnimeAccess()) {
    const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => isAnimeUrl(t.url ?? "") && auWatchId(t.url ?? ""));
    if (tabs.length > 0) return pickPlaying(tabs, auWatchId);
  }
  if (scWatchId(activeUrl) && await hasStreamingAccess()) {
    const found = await streamingCurrent();
    if (found) return found;
  }
  if (watchId(activeUrl) && await hasNetflixAccess()) {
    const tabs = await chrome.tabs.query({ url: "https://www.netflix.com/watch/*" });
    if (tabs.length > 0) return pickPlaying(tabs, watchId);
  }
  if (isPrimeUrl(activeUrl)) {
    const prime = await primeCurrent();
    if (prime) return prime;
  }

  // No active provider player: retain the existing fallback order.
  if (await hasAnimeAccess()) {
    const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => isAnimeUrl(t.url ?? "") && auWatchId(t.url ?? ""));
    if (tabs.length > 0) return pickPlaying(tabs, auWatchId);
  }
  if (await hasNetflixAccess()) {
    const tabs = await chrome.tabs.query({ url: "https://www.netflix.com/watch/*" });
    if (tabs.length > 0) return pickPlaying(tabs, watchId);
  }
  const prime = await primeCurrent();
  if (prime) return prime;
  return streamingCurrent();
}

/** La scheda StreamingCommunity con la pagina di un titolo, se c'e'. */
async function streamingCurrent() {
  const tabs = (await streamingTabs()).filter((t) => scWatchId(t.url ?? ""));
  if (tabs.length === 0) return null;
  return pickPlaying(tabs, scWatchId);
}

/** Sceglie la scheda attiva (o la piu' recente) e verifica che non sia ferma da troppo. */
async function pickPlaying(tabs, idOf) {
  const { tabs: seen = {} } = await chrome.storage.session.get("tabs");
  const tab = tabs.find((t) => t.active) ?? tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  const info = seen[tab.id] ?? {};
  if (!tab.audible && info.audibleAt && Date.now() - info.audibleAt > SILENT_LIMIT_MS) return SILENT;
  return { tab, parentId: info.parentId ?? null, player: info.player ?? null, frameProgress: info.frameProgress ?? null, id: idOf(tab.url ?? "") };
}

let running = null;

/** Manda un heartbeat, oppure chiude la sessione quando non c'e' nulla in riproduzione. */
async function tick() {
  // Riduce a una richiesta i picchi di eventi delle schede.
  running ??= (async () => {
    try {
      // Tieni il dominio StreamingCommunity fresco (sc.js lo mette in cache per ore).
      if (await hasDirectoryAccess()) resolveStreamingUrl().catch(() => {});

      const { token, paused } = await getSettings();
      if (!token) {
        await setLive(false);
        return null;
      }
      const found = paused ? null : await current();
      const { live = false } = await chrome.storage.session.get("live");

      const id = found && found !== SILENT ? found.id ?? watchId(found.tab.url) : null;
      if (!found || !id) {
        // Di nuovo nel catalogo tra un episodio e l'altro: una pausa breve tiene
        // la sessione (e gli amici con te); il server la lascia scadere dopo
        // qualche minuto senza heartbeat.
        if (!paused && found !== SILENT && ((await netflixOpen()) || (await animeOpen()) || (await primeOpen()) || (await streamingOpen()))) {
          // La sessione CineLoop può restare valida durante la navigazione nel catalogo,
          // ma Discord deve sapere subito che il player non è più attivo.
          await sendDiscordPresence(null);
          await chrome.action.setBadgeText({ text: "" });
          return null;
        }
        if (live) await api("/api/extension/presence", { method: "DELETE" }).catch(() => {});
        await chrome.storage.session.set({ party: null });
        await setLive(false);
        return null;
      }

      await remember(found.tab);
      const providerId = /^https:\/\/www\.netflix\.com\//.test(found.tab.url)
        ? "netflix"
        : isAnimeUrl(found.tab.url)
          ? "animeunity"
          : isPrimeUrl(found.tab.url)
            ? "prime-video"
            : "streamingcommunity";
      const frame = found.frameProgress &&
        found.frameProgress.watchId === found.player?.watchId &&
        found.frameProgress.episodeId === found.player?.episodeId &&
        Date.now() - found.frameProgress.at <= 15_000 ? found.frameProgress : null;
      const frameHints = frame ? {
        ...(typeof frame.progress === "number" ? { progress: frame.progress } : {}),
        ...(Number.isFinite(frame.position) && frame.position >= 0 ? { position: frame.position } : {}),
        ...(Number.isFinite(frame.duration) && frame.duration > 0 ? { duration: frame.duration } : {}),
      } : {};
      const hints = {
        ...playerHints(found.player, id),
        ...frameHints,
        ...(found.parentId ? { parentId: found.parentId } : {}),
      };
      const status = await api("/api/extension/observe", {
        method: "POST",
        body: {
          providerId,
          url: found.tab.url,
          documentTitle: found.tab.title ?? "",
          ...(Object.keys(hints).length ? { hints } : {}),
          observedAt: new Date().toISOString(),
        },
      });
      await setLive(Boolean(status.watching), status);
      return status;
    } finally {
      running = null;
    }
  })();
  return running;
}

async function sendDiscordPresence(watching) {
  const title = watching?.title;
  const posterUrl = title?.artwork?.posterUrl ?? title?.posterUrl ?? watching?.posterUrl ?? null;
  fetch("http://127.0.0.1:32145/presence", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      watching: watching ? { ...watching, ...(posterUrl ? { posterUrl } : {}) } : null,
    }),
  }).catch(() => {});
}

async function setLive(live, status = null) {
  await chrome.storage.session.set({ live, status });
  // Optional local Discord bridge: title, episode and poster URL only.
  await sendDiscordPresence(live ? status?.watching ?? null : null);
  const needsTitle = live && status?.watching && !status.watching.title;
  await chrome.action.setBadgeText({ text: live ? (needsTitle ? "?" : "●") : "" });
  await chrome.action.setBadgeBackgroundColor({ color: needsTitle ? "#7c6cf0" : "#d4294a" });
  await chrome.action.setTitle({
    title: !live ? "CineLoop" : needsTitle ? "CineLoop: dimmi cosa stai guardando" : `CineLoop: stai guardando ${status.watching.title.title}`,
  });
}
