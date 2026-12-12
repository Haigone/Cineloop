// CineLoop: watch together on Netflix, Prime Video, AnimeUnity and StreamingCommunity.
(() => {
  const alive = () => Boolean(globalThis.chrome?.runtime?.id);
  if (typeof globalThis.__cineloopParty === "function" && globalThis.__cineloopParty()) return;
  let stopped = false;
  globalThis.__cineloopParty = () => !stopped && alive();
  const SEEK_SECONDS = 2;
  const JUMP_SECONDS = 8;
  const NUDGE_SECONDS = 1;
  const SETTLED_SECONDS = 0.3;
  const JUMP_LEAD = 5;
  const JUMP_KEY = "cineloop-party-jump";
  let applyingUntil = 0, bound = null, boundAt = 0, sent = 0, freshFrom = 0;
  let inStep = false, heard = false, lagging = false, nudging = false;
  const startedAt = Date.now();
  const VIXCLOUD_JOIN_WINDOW_MS = 20_000;
  const isAnimeUnityHost = (hostname) => /(^|\.)animeunity\.(?:co|cv)$/i.test(hostname);
  const isVixCloudPlayerFrame = () =>
    window !== window.top &&
    location.hostname !== "www.netflix.com" &&
    !isAnimeUnityHost(location.hostname) &&
    /^\/playlist\/\d+(?:\/|$)/i.test(location.pathname);
  const onPrime = location.hostname === "www.primevideo.com" || location.hostname === "www.amazon.it";
  const provider = () => {
    if (location.hostname === "www.netflix.com") return "netflix";
    if (onPrime) return "prime-video";
    if (isAnimeUnityHost(location.hostname) || isVixCloudPlayerFrame()) return "animeunity";
    return "streamingcommunity";
  };
  let playerFrameContext = null, playerFrameContextAt = 0;
  async function getPlayerFrameContext() {
    if (!isVixCloudPlayerFrame()) return null;
    if (playerFrameContext && Date.now() - playerFrameContextAt < 3000) return playerFrameContext;
    playerFrameContext = await chrome.runtime.sendMessage({ type: "party-context" }).catch(() => null);
    playerFrameContextAt = Date.now();
    return playerFrameContext;
  }
  const primeNow = () => {
    const now = typeof globalThis.__cineloopPrimeNow === "function" ? globalThis.__cineloopPrimeNow() : null;
    return now && !now.ad ? now : null;
  };
  let offset = 0;
  function primeOffset(now) {
    if (now.shown === null) return offset;
    const seen = now.video.currentTime - now.shown;
    if (Math.abs(seen - offset) > 1.5) offset = Math.round(seen * 10) / 10;
    return offset;
  }
  const watchId = () => {
    if (provider() === "prime-video") return primeNow()?.watchId ?? null;
    if (provider() === "netflix") return /^\/watch\/(\d{1,12})/.exec(location.pathname)?.[1] ?? null;
    if (provider() === "animeunity") {
      const url = new URL(location.href);
      url.searchParams.delete("cineloopResume");
      return url.toString();
    }
    const m = /\/(?:titles?\/(\d{1,9})|(?:[a-z]{2}\/)?watch\/(\d{1,9}))(?:[-/?#]|$)/i.exec(location.pathname);
    return m?.[1] ?? m?.[2] ?? null;
  };
  const video = () => {
    if (onPrime) return primeNow()?.video ?? null;
    return [...document.querySelectorAll("video")]
      .filter((v) => v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0)
      .map((v) => {
        const rect = v.getBoundingClientRect(), style = getComputedStyle(v);
        const visible = rect.width >= 160 && rect.height >= 90 && rect.bottom > 0 && rect.right > 0 &&
          rect.top < window.innerHeight && rect.left < window.innerWidth && style.display !== "none" &&
          style.visibility !== "hidden" && Number(style.opacity || 1) > 0.05;
        const area = Math.max(0, rect.width) * Math.max(0, rect.height);
        const playing = !v.paused && !v.ended && v.readyState >= 2;
        return { video: v, score: (visible ? 1e12 : 0) + (playing ? 1e10 : 0) +
          (v.readyState >= 3 ? 1e8 : 0) + Math.min(area, 5e6) + Math.min(Math.max(0, v.currentTime || 0), 1e5) };
      }).sort((a, b) => b.score - a.score)[0]?.video ?? null;
  };
  const own = () => Date.now() > applyingUntil;
  let asked = 0;
  const waiting = new Map();
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.cineloop !== "player-ack") return;
    waiting.get(e.data.id)?.(e.data.ok === true);
    waiting.delete(e.data.id);
  });
  function netflixPlayer(cmd, ms) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${++asked}`;
      waiting.set(id, resolve);
      window.postMessage({ cineloop: "player", id, cmd, ...(ms === undefined ? {} : { ms }) }, location.origin);
      setTimeout(() => { if (waiting.delete(id)) resolve(false); }, 800);
    });
  }
  function bind(v) {
    if (bound === v) return;
    bound = v; boundAt = Date.now(); inStep = false; heard = false; lagging = false; nudging = false;
    const settled = () => own() && heard && Date.now() - boundAt > 5000;
    v.addEventListener("play", () => settled() && report("play"));
    v.addEventListener("pause", () => settled() && report("pause"));
    v.addEventListener("seeked", () => settled() && inStep && report("seek"));
  }
  async function report(action) {
    const v = video();
    if (!v || !alive()) return;
    const frameContext = isVixCloudPlayerFrame() ? await getPlayerFrameContext() : null;
    const id = frameContext?.externalId ?? watchId();
    if (!id) return;
    const now = onPrime ? primeNow() : null;
    if (onPrime && (!now || now.video !== v)) return;
    const shift = now ? primeOffset(now) : 0;
    const where = now ? { season: now.season ?? null, episode: now.episode ?? null } :
      frameContext ? { season: frameContext.season ?? null, episode: frameContext.episode ?? null } : {};
    const n = ++sent;
    if (action) freshFrom = n;
    const t0 = performance.now();
    const res = await chrome.runtime.sendMessage({
      type: "party-report", externalId: id, ...where,
      position: Math.max(0, Math.round((v.currentTime - shift) * 100) / 100),
      duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null,
      paused: v.paused, following: heard && !lagging,
      ...(isVixCloudPlayerFrame() && !heard && Date.now() - startedAt < VIXCLOUD_JOIN_WINDOW_MS ? { initializing: true } : {}),
      ...(action ? { action } : {}),
    }).catch(() => null);
    if (n < freshFrom) return;
    if (res?.party) apply(res.party, v, (performance.now() - t0) / 1000, shift);
    else relax(v);
  }
  function relax(v) { inStep = false; heard = false; setRate(v, 1); }
  function setRate(v, rate) {
    if (rate === 1 && !nudging) return;
    nudging = rate !== 1;
    try { v.playbackRate = rate; } catch {}
  }
  async function apply(party, v, rtt, shift = 0) {
    if (!party.sameEpisode) return relax(v);
    heard = true;
    if (party.paused !== v.paused) {
      applyingUntil = Date.now() + 1500;
      if (provider() !== "netflix" || !(await netflixPlayer(party.paused ? "pause" : "play"))) {
        if (party.paused) v.pause(); else v.play().catch(() => {});
      }
    }
    const target = party.position + (party.paused ? 0 : rtt / 2);
    const gap = v.currentTime - shift - target;
    inStep = Math.abs(gap) < 3; lagging = Math.abs(gap) >= SEEK_SECONDS;
    if (Math.abs(gap) >= SEEK_SECONDS) {
      setRate(v, 1); applyingUntil = Date.now() + 2500;
      if (provider() === "netflix" && await netflixPlayer("seek", Math.round(target * 1000))) return;
      if (provider() !== "netflix") {
        try { v.currentTime = Math.max(0, target + shift); applyingUntil = Date.now() + 2500; return; } catch {}
      }
      applyingUntil = 0;
      if (provider() === "netflix" && Math.abs(gap) >= JUMP_SECONDS) return jump(v, target + (party.paused ? 0 : JUMP_LEAD));
    }
    if (party.paused) return setRate(v, 1);
    if (Math.abs(gap) >= NUDGE_SECONDS) setRate(v, gap > 0 ? 0.8 : 1.25);
    else if (Math.abs(gap) < SETTLED_SECONDS || !nudging) setRate(v, 1);
  }
  function jump(v, seconds) {
    setRate(v, 1);
    let last = null;
    try { last = JSON.parse(sessionStorage.getItem(JUMP_KEY) ?? "null"); } catch {}
    if (last?.failed) return;
    if (last && Date.now() - last.at < 60_000) {
      if (Math.abs(v.currentTime - last.t) > 60) store({ ...last, failed: true });
      if (Date.now() - last.at < 15_000) return;
    }
    const t = Math.max(0, Math.floor(seconds));
    store({ at: Date.now(), t });
    const url = new URL(location.href); url.searchParams.set("t", String(t)); location.assign(url.toString());
  }
  function store(value) { try { sessionStorage.setItem(JUMP_KEY, JSON.stringify(value)); } catch {} }
  const timer = setInterval(() => {
    if (!alive()) { stopped = true; return clearInterval(timer); }
    const v = video();
    if (!v || (!watchId() && !isVixCloudPlayerFrame())) return;
    bind(v); report(null);
  }, 2000);
})();
