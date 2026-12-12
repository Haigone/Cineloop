// CineLoop: what is playing in this Netflix tab.
//
// Runs only on www.netflix.com, and only after the user granted that site to
// the extension. On a /watch page it reads what names the thing on screen:
// the title line of the player (shown while the controls are visible) and the
// media metadata the page gives the browser, plus how far the video is. Nothing
// else on the page is read, nothing is changed, and no request is made: the
// result goes to the extension's own background worker.
(() => {
  // A copy left behind by an earlier version of the extension can no longer
  // talk to it (its context is gone): only a live copy stops this one.
  const alive = () => Boolean(globalThis.chrome?.runtime?.id);
  if (typeof globalThis.__cineloopPlayerTitle === "function" && globalThis.__cineloopPlayerTitle()) return;
  let stopped = false;
  globalThis.__cineloopPlayerTitle = () => !stopped && alive();

  /** "S4:E3", "St. 4 Ep. 3", "Stagione 4: Episodio 3", "T4:E3", "Season 4 Episode 3". */
  const SEASON_EPISODE = /(?:\bS|\bSt\.?|\bStagione|\bSeason|\bT|\bTemporada)\s*(\d{1,3})\s*[:,.·-]?\s*(?:E|Ep\.?|Episodio|Episode|Episodi)\s*(\d{1,4})/i;
  /** An episode on its own: "E3", "Ep. 3", "Episodio 3", "Episode 3". */
  const EPISODE_ONLY = /^(?:E|Ep\.?|Episodio|Episode)\s*(\d{1,4})\b/i;
  const watchIdNow = () => /^\/watch\/(\d{1,12})/.exec(location.pathname)?.[1] ?? null;

  /** What the player last named, kept until the episode changes. */
  let known = { watchId: null, title: "", season: null, episode: null };
  let lastSent = "";
  let lastProgressSentAt = 0;
  let boundVideo = null;
  const PROGRESS_SEND_INTERVAL_MS = 5_000;
  // Netflix moves to the next episode without reloading the page (only the URL
  // changes), so the title line, the media metadata and the <video> can still
  // describe the episode just left for a moment. What the old episode showed
  // is remembered here, so it is not taken for the new one.
  const SETTLE_AFTER_CHANGE_MS = 4_000;
  let staleSignatures = { player: null, session: null };
  let lastSignatures = { player: null, session: null };
  let lastVideo = { duration: null };
  let staleDuration = null;
  let changedAt = 0;
  let videoFresh = true;

  function bindVideo(video) {
    if (!video || boundVideo === video) return;
    boundVideo = video;
    video.addEventListener("timeupdate", () => {
      if (Date.now() - lastProgressSentAt >= PROGRESS_SEND_INTERVAL_MS) read();
    });
    video.addEventListener("pause", () => read(true));
    video.addEventListener("ended", () => read(true, 1));
    video.addEventListener("loadedmetadata", () => { videoFresh = true; read(true); });
    video.addEventListener("emptied", () => { if (changedAt) videoFresh = false; });
    video.addEventListener("seeked", () => read(true));
  }

  function parseEpisode(texts) {
    for (const t of texts) {
      const both = SEASON_EPISODE.exec(t);
      if (both) return { season: Number(both[1]), episode: Number(both[2]) };
    }
    for (const t of texts) {
      const only = EPISODE_ONLY.exec(t.trim());
      if (only) return { season: null, episode: Number(only[1]) };
    }
    return { season: null, episode: null };
  }

  const isEpisodeMarker = (t) => SEASON_EPISODE.test(t) || EPISODE_ONLY.test(t.trim());

  /** The texts of the title line, one per element that holds text of its own. */
  function lines(box) {
    const out = [];
    for (const el of box.querySelectorAll("*")) {
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ");
      const text = own.replace(/\s+/g, " ").trim();
      if (text) out.push(text);
    }
    return out.length ? out : [(box.textContent ?? "").replace(/\s+/g, " ").trim()].filter(Boolean);
  }

  function fromPlayer() {
    const box = document.querySelector('[data-uia="video-title"]');
    if (!box) return null;
    const texts = lines(box);
    // The show is the heading when there is one, else the first line that is not
    // "S4:E3" (a film has just its name). The episode's own name comes after it.
    const heading = box.querySelector("h1, h2, h3, h4, h5, h6")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    let title = heading || texts.find((t) => !isEpisodeMarker(t)) || "";
    // "Stranger Things S4:E3 Capitolo tre" written as a single line.
    const inline = SEASON_EPISODE.exec(title) ?? /\s(?:E|Ep\.?|Episodio|Episode)\s*\d{1,4}\b/i.exec(title);
    if (inline && inline.index > 0) title = title.slice(0, inline.index).trim();
    return { title, ...parseEpisode(texts) };
  }

  function fromMediaSession() {
    const m = navigator.mediaSession?.metadata;
    if (!m?.title) return null;
    const fields = [m.title, m.artist, m.album].filter(Boolean);
    const show = fields.find((f) => !isEpisodeMarker(f)) ?? "";
    return { title: show, ...parseEpisode(fields) };
  }

  const signature = (f) => (f ? `${f.title}|${f.season}|${f.episode}` : null);

  /** The episode changed without a page load: forget what the old one said. */
  function startNewEpisode(id) {
    const hadEpisode = known.watchId !== null;
    known = { watchId: id, title: "", season: null, episode: null };
    lastSent = "";
    lastProgressSentAt = 0;
    changedAt = Date.now();
    if (hadEpisode) {
      staleSignatures = { ...lastSignatures };
      staleDuration = lastVideo.duration;
      videoFresh = false;
    } else {
      staleSignatures = { player: null, session: null };
      staleDuration = null;
      videoFresh = true;
    }
    // The new episode's labels and video arrive over the next seconds.
    for (const ms of [300, 1_000, 2_500, 5_000]) setTimeout(() => read(true), ms);
  }

  function read(force = false, forcedProgress = null) {
    if (!alive()) return stop();
    const id = watchIdNow();
    if (!id) return;
    if (known.watchId !== id) startNewEpisode(id);
    const sources = { player: fromPlayer(), session: fromMediaSession() };
    for (const [name, found] of Object.entries(sources)) {
      if (!found) continue;
      const sig = signature(found);
      if (staleSignatures[name] !== null) {
        // Still the old episode's label: wait for the player to update it.
        if (sig === staleSignatures[name] && Date.now() - changedAt < SETTLE_AFTER_CHANGE_MS) continue;
        staleSignatures[name] = null;
      }
      lastSignatures[name] = sig;
      if (found.title && !known.title) known.title = found.title.replace(/\s+/g, " ").slice(0, 200);
      // Netflix can update the episode label after the watch page is already open.
      if (found.episode !== null && found.episode !== undefined) known.episode = found.episode;
      if (found.season !== null && found.season !== undefined) known.season = found.season;
    }
    const video = document.querySelector("video");
    bindVideo(video);
    let duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
    let position = video && Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : null;
    // Right after a change the <video> may still hold the old episode's clock.
    if (!videoFresh && duration !== null) {
      if (duration !== staleDuration || (video.readyState >= 1 && Date.now() - changedAt >= SETTLE_AFTER_CHANGE_MS)) videoFresh = true;
    }
    if (!videoFresh && forcedProgress === null) { duration = null; position = null; }
    if (videoFresh && duration !== null) lastVideo = { duration };
    const rawProgress = forcedProgress !== null ? Math.min(0.99, Math.max(0, forcedProgress)) : duration && position !== null
      ? Math.min(0.99, Math.max(0, position / duration))
      : null;
    const progress = rawProgress === null ? null : Math.round(rawProgress * 100000) / 100000;
    const message = {
      type: "player-title",
      ...known,
      pageUrl: location.href,
      progress,
      position,
      duration,
      force,
      ended: forcedProgress === 1,
    };
    const key = JSON.stringify(known);
    const now = Date.now();
    const identityChanged = key !== lastSent;
    if (!force && !identityChanged && now - lastProgressSentAt < PROGRESS_SEND_INTERVAL_MS) return;
    if (!known.title && progress === null) return;
    lastSent = key;
    lastProgressSentAt = now;
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      stop();
    }
  }

  // The title line appears only while the player's controls are showing (mouse
  // moved, video paused): catch it when it does, and look again every few seconds.
  let pending = null;
  const observer = new MutationObserver(() => {
    pending ??= setTimeout(() => {
      pending = null;
      if (document.querySelector('[data-uia="video-title"]')) read();
    }, 500);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  const timer = setInterval(read, PROGRESS_SEND_INTERVAL_MS);
  // The address changes with no page load: look at it often (cheap) instead of
  // waiting for the next 5-second read.
  const urlTimer = setInterval(() => {
    if (!alive()) return stop();
    const id = watchIdNow();
    if (id && id !== known.watchId) read(true);
  }, 400);
  function stop() {
    stopped = true;
    observer.disconnect();
    clearInterval(timer);
    clearInterval(urlTimer);
  }
  read();
})();
