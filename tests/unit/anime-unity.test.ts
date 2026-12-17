import { describe, expect, it } from "vitest";
import { AnimeUnityAdapter, animeUnityEpisodeNumber, animeUnityPartSeason, animeUnityReZeroEdition } from "@/integrations/providers/adapters/anime-unity";

const pages = [
  ["https://animeunity.cv/anime/48-rezero-starting-life-in-another-world", 1],
  ["https://animeunity.cv/anime/1973-rezero-kara-hajimeru-isekai-seikatsu-shin-henshuu-ban", 1],
  ["https://animeunity.cv/anime/2458-rezero-starting-life-in-another-world-2", 2],
  ["https://animeunity.cv/anime/2903-rezero-starting-life-in-another-world-2-part-2", 2],
  ["https://animeunity.cv/anime/5659-rezero-starting-life-in-another-world-3", 3],
  ["https://animeunity.cv/anime/7438-rezero-starting-life-in-another-world-4", 4],
] as const;

describe("AnimeUnity Re:ZERO mapping", () => {
  it.each(pages)("maps %s to season %i", (url, season) => {
    expect(animeUnityPartSeason(url, "Re:ZERO -Starting Life in Another World-")).toBe(season);
  });

  it("keeps the original and Director's Cut editions distinct", () => {
    expect(animeUnityReZeroEdition(pages[0][0])).toBe("2016");
    expect(animeUnityReZeroEdition(pages[1][0])).toBe("directors-cut");
    expect(animeUnityReZeroEdition(pages[2][0])).toBeNull();
  });

  it("converts Season 2 Part 2 local episode numbers to the full season sequence", () => {
    expect(animeUnityEpisodeNumber(pages[3][0], 1)).toBe(14);
    expect(animeUnityEpisodeNumber(pages[3][0], 12)).toBe(25);
    expect(animeUnityEpisodeNumber(pages[3][0], 14)).toBe(14);
    expect(animeUnityEpisodeNumber(pages[2][0], 1)).toBe(1);
    expect(animeUnityEpisodeNumber(pages[3][0], null)).toBeNull();
  });

  it("lets a manually confirmed season override the page-derived season", async () => {
    const adapter = new AnimeUnityAdapter();
    const url = pages[2][0];
    const content = await adapter.getCurrentContent({
      userId: "test",
      latestObservation: {
        providerId: "animeunity",
        url,
        documentTitle: "Re:ZERO -Starting Life in Another World-",
        hints: { title: "Re:ZERO -Starting Life in Another World-", season: 4, episode: 7, manual: true },
        observedAt: new Date().toISOString(),
      },
    });
    expect(content).toMatchObject({ season: 4, episode: 7 });
  });
});
