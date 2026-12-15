import { describe, expect, it } from "vitest";
import { getAdapter, resolveContinueUrl } from "@/integrations/providers/registry";
import { animeUnityPartSeason, animeUnityReZeroEdition } from "@/integrations/providers/adapters/anime-unity";
import type { SyncObservation } from "@/integrations/providers/types";

const observation: SyncObservation = {
  providerId: "animeunity",
  url: "https://www.animeunity.cv/anime/123-example",
  documentTitle: "Example Anime - Anime Unity",
  hints: { title: "Example Anime", season: 1, episode: 4, progress: 0.42 },
  observedAt: "2026-10-09T12:00:00Z",
};

describe("Re:Zero AnimeUnity edition ID mapping", () => {
  it("recognizes verified page IDs on the current and previous domains", () => {
    expect(animeUnityReZeroEdition("https://www.animeunity.cv/anime/48-rezero-starting-life-in-another-world/2585")).toBe("2016");
    expect(animeUnityReZeroEdition("https://www.animeunity.co/anime/1973-rezero-kara-hajimeru-isekai-seikatsu-shin-henshuu-ban/36049")).toBe("directors-cut");
    expect(animeUnityReZeroEdition("https://animeunity.co.evil.test/anime/48-rezero-starting-life-in-another-world/2585")).toBeNull();
  });
});

describe("Anime Unity part-to-season mapping", () => {
  it("maps Bleach TYBW parts to canonical seasons", () => {
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/1-bleach-the-blood-warfare/1", "Bleach: The Blood Warfare")).toBe(1);
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/2-bleach-the-separation/2", "Bleach: The Separation")).toBe(2);
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/5663-bleach-thousand-year-blood-war-the-conflict/87224", "Bleach: Thousand-Year Blood War - The Conflict")).toBe(3);
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/4-bleach-the-calamity/4", "Bleach: The Calamity")).toBe(4);
  });
  it("maps Re:ZERO Shin Henshuu-ban to season one", () => {
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/1973-rezero-kara-hajimeru-isekai-seikatsu-shin-henshuu-ban/36049?cineloopResume=0", "Re:Zero kara Hajimeru Isekai Seikatsu: Shin Henshuu-ban")).toBe(1);
  });
  it("maps both original Re:Zero and Director's Cut pages to season one", () => {
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/1973-rezero-kara-hajimeru-isekai-seikatsu-shin-henshuu-ban/36049", "Re:Zero kara Hajimeru Isekai Seikatsu: Shin Henshuu-ban")).toBe(1);
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/123-rezero-kara-hajimeru-isekai-seikatsu/36383", "Re:Zero kara Hajimeru Isekai Seikatsu")).toBe(1);
  });
  it("recognizes an explicit later Re:Zero season", () => {
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/123-rezero-kara-hajimeru-isekai-seikatsu-2nd-season/50000", "Re:Zero 2nd Season")).toBe(2);
  });
  it("does not infer a season without an explicit part marker", () => {
    expect(animeUnityPartSeason("https://www.animeunity.co/anime/123-example", "Example Anime")).toBeNull();
  });
});

describe("Anime Unity page links", () => {
  const adapter = getAdapter("animeunity");
  const context = (latestObservation: SyncObservation | null) => ({ userId: "test-user", latestObservation });
  it("normalizes the new AnimeUnity episode URL and keeps its explicit episode/progress", async () => {
    const page: SyncObservation = {
      ...observation,
      url: "https://animeunity.cv/anime/7616-bleach-thousand-year-blood-war-the-calamity/109804",
      documentTitle: "Bleach: Thousand-Year Blood War - The Calamity Episodio 6 Streaming SUB ITA/ITA & Download - AnimeUnity",
      hints: {
        title: "Bleach: Thousand-Year Blood War - The Calamity",
        season: 4,
        episode: 6,
        episodeId: "109804",
        progress: 0.36,
        position: 518,
        duration: 1438,
      },
    };
    const current = await adapter.getCurrentContent(context(page));
    expect(current).toMatchObject({
      externalId: page.url,
      title: "Bleach: Thousand-Year Blood War - The Calamity",
      season: 4,
      episode: 6,
    });
    expect(await adapter.getWatchProgress(context(page))).toMatchObject({ fraction: 0.36 });
  });

  it("recognizes the current domain, legacy domain, episode and playback progress", async () => {
    const current = await adapter.getCurrentContent(context(observation));
    expect(current).toMatchObject({ providerId: "animeunity", externalId: observation.url, url: observation.url, title: "Example Anime", type: "anime", season: 1, episode: 4 });
    expect(await adapter.getWatchProgress(context(observation))).toMatchObject({ fraction: 0.42 });
    const legacy = await adapter.getCurrentContent(context({ ...observation, url: "https://www.animeunity.co/anime/123-example" }));
    expect(legacy).not.toBeNull();
    expect(adapter.capabilities).toEqual({ detectCurrentContent: true, deepLinks: true, progress: true });
  });
  it("rejects lookalike domains, HTTP and non-anime pages", async () => {
    expect(await adapter.getCurrentContent(context({ ...observation, url: "http://www.animeunity.cv/anime/1" }))).toBeNull();
    expect(await adapter.getCurrentContent(context({ ...observation, url: "https://evil.example/animeunity/anime/1" }))).toBeNull();
    expect(await adapter.getCurrentContent(context({ ...observation, url: "https://animeunity.cv.evil.test/anime/1" }))).toBeNull();
    expect(await adapter.getCurrentContent(context({ ...observation, url: "https://www.animeunity.cv/search?q=x" }))).toBeNull();
    expect(await adapter.getCurrentContent(context({ ...observation, providerId: "netflix" }))).toBeNull();
  });
  it("reopens only the saved HTTPS page URL", () => {
    const content = { providerId: "animeunity" as const, externalId: observation.url, title: "Example Anime", type: "anime" as const, season: 1, episode: 4, titleId: null };
    expect(resolveContinueUrl(content, null)).toBe(observation.url);
    expect(adapter.getContentUrl({ ...content, externalId: "https://evil.example/" })).toBeNull();
    expect(adapter.getContentUrl({ ...content, externalId: "javascript:alert(1)" })).toBeNull();
  });
});
