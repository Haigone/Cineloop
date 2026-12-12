import { readFileSync } from "node:fs";
// @ts-expect-error jsdom is available as a test dependency but has no installed type declarations.
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const script = readFileSync("extension/player-title.js", "utf8");
type Msg = { watchId: string; title: string; season: number | null; episode: number | null; progress: number | null; position: number | null };

/** A Netflix watch page that moves to the next episode without reloading. */
function setup() {
  const dom = new JSDOM("<!doctype html><html><body><video></video></body></html>", {
    url: "https://www.netflix.com/watch/111",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win = dom.window as any;
  const sent: Msg[] = [];
  Object.defineProperty(win, "chrome", {
    configurable: true,
    value: { runtime: { id: "x", sendMessage: vi.fn(async (m: Msg) => { sent.push(m); }) } },
  });
  const media = (title: string, artist: string) => {
    Object.defineProperty(win.navigator, "mediaSession", { configurable: true, value: { metadata: { title, artist, album: "" } } });
  };
  const video = win.document.querySelector("video");
  const clock = (duration: number, currentTime: number, readyState = 4) => {
    Object.defineProperty(video, "duration", { configurable: true, value: duration });
    Object.defineProperty(video, "currentTime", { configurable: true, value: currentTime });
    Object.defineProperty(video, "readyState", { configurable: true, value: readyState });
  };
  return { win, sent, media, clock, video, dom };
}

describe("player-title: passaggio all'episodio successivo (SPA)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("non riporta episodio e posizione vecchi sul nuovo id, poi li aggiorna", () => {
    const { win, sent, media, clock, video, dom } = setup();
    media("Dark", "S1:E1");
    clock(3000, 1500);
    win.eval(script);
    expect(sent.at(-1)).toMatchObject({ watchId: "111", episode: 1, progress: 0.5 });

    // Netflix cambia solo l'indirizzo: etichette e <video> restano quelle vecchie.
    win.history.pushState({}, "", "/watch/222");
    vi.advanceTimersByTime(1000);
    video.dispatchEvent(new win.Event("pause"));
    vi.advanceTimersByTime(1000);
    const stale = sent.filter((m) => m.watchId === "222");
    for (const m of stale) {
      expect(m.episode).toBeNull();
      expect(m.progress).toBeNull();
      expect(m.position).toBeNull();
    }

    // Il nuovo episodio carica: etichetta e durata nuove.
    media("Dark", "S1:E2");
    clock(2700, 30);
    video.dispatchEvent(new win.Event("loadedmetadata"));
    const last = sent.at(-1)!;
    expect(last).toMatchObject({ watchId: "222", season: 1, episode: 2 });
    expect(last.progress).toBeCloseTo(30 / 2700, 4);
    dom.window.close();
  });

  it("senza ricaricare la pagina un id nuovo viene letto subito, senza attendere i 5 secondi", () => {
    const { win, sent, media, clock, dom } = setup();
    media("Dark", "S1:E1");
    clock(3000, 10);
    win.eval(script);
    win.history.pushState({}, "", "/watch/333");
    media("Dark", "S1:E3");
    clock(2600, 5);
    vi.advanceTimersByTime(500);
    expect(sent.some((m) => m.watchId === "333" && m.episode === 3)).toBe(true);
    dom.window.close();
  });
});
