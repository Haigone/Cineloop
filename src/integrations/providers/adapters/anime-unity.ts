import type { ProviderCapabilities, CurrentContent, SyncObservation, Content, AdapterWatchProgress, AdapterContext } from "../types";
import { ObservationAdapter } from "./base";
import { ANIMEUNITY_ORIGIN, isAnimeUnityHost } from "@/domain/provider-domains";

const AU_HOME = ANIMEUNITY_ORIGIN;

export type AnimeUnityReZeroEdition = "directors-cut" | "2016";

export function animeUnityReZeroEdition(url: string): AnimeUnityReZeroEdition | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !isAnimeUnityHost(parsed.hostname)) return null;
    if (/^\\/anime\\/48-rezero-starting-life-in-another-world(?:\\/\\d{1,12})?\\/?$/i.test(parsed.pathname)) return "2016";
    if (/^\\/anime\\/1973-rezero-kara-hajimeru-isekai-seikatsu-shin-henshuu-ban(?:\\/\\d{1,12})?\\/?$/i.test(parsed.pathname)) return "directors-cut";
    return null;
  } catch { return null; }
}

export function animeUnityEpisodeNumber(url: string, episode: number | null): number | null {
  if (!Number.isInteger(episode) || episode === null || episode < 1) return null;
  try {
    const id = /^\/anime\/(\d{1,9})(?:[-/]|$)/i.exec(new URL(url).pathname)?.[1];
    // AnimeUnity lists Season 2 Part 2 independently (12 episodes), while
    // CineLoop stores the full season (25 episodes) as one sequence.
    if (id === "2903" && episode <= 12) return episode + 13;
  } catch {}
  return episode;
}

export function animeUnityPartSeason(url: string, title: string): number | null {
  // Re:ZERO is split into six distinct AnimeUnity catalogue pages. The URL ID
  // is authoritative: titles/player labels often omit the season or say only
  // "Re:ZERO", which previously collapsed every page into season one.
  try {
    const id = /^\/anime\/(\d{1,9})(?:[-/]|$)/i.exec(new URL(url).pathname)?.[1];
    const reZeroSeason: Record<string, number> = {
      "48": 1, "1973": 1, "2458": 2, "2903": 2, "5659": 3, "7438": 4,
    };
    if (id && reZeroSeason[id] !== undefined) return reZeroSeason[id];
  } catch {}
  const text = (url + " " + title).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (/re\s*:?\s*zero/.test(text) && /shin[-_\s]+henshuu(?:[-_\s]+ban)?/.test(text)) return 1;
  if (/the[-_\s]+blood[-_\s]+warfare|blood[-_\s]+warfare/.test(text)) return 1;
  if (/the[-_\s]+separation|\bseparation\b/.test(text)) return 2;
  if (/the[-_\s]+conflict|\bconflict\b/.test(text)) return 3;
  if (/the[-_\s]+calamity|\bcalamity\b/.test(text)) return 4;
  const numbered = /(?:season|stagione|part|parte|cour)\s*[-:]?\s*([1-9]\d?)/i.exec(text);
  if (numbered) return Number(numbered[1]);
  const ordinalSeason = /(?:^|[-_\s])([2-9])(?:st|nd|rd|th)[-_\s]*season/i.exec(text);
  if (ordinalSeason) return Number(ordinalSeason[1]);
  if (/re\s*:?\s*zero/.test(text)) return 1;
  return null;
}

/** Anime Unity adapter for page URLs and playback progress observed by the user's extension. */
export class AnimeUnityAdapter extends ObservationAdapter {
  readonly id = "animeunity" as const;
  readonly capabilities: ProviderCapabilities = { detectCurrentContent: true, deepLinks: true, progress: true };

  protected parse(obs: SyncObservation): CurrentContent | null {
    const url = this.parsePageUrl(obs.url);
    if (!url || !/^\/anime\/\d{1,9}(?:[-/?#]|$)/i.test(new URL(url).pathname)) return null;
    const fromPage = obs.hints?.title?.trim() || obs.documentTitle.replace(/\s*[-|–]\s*anime\s*unity.*$/i, "").trim();
    const canonicalSeason = animeUnityPartSeason(url, fromPage);
    const hintedSeason = Number.isInteger(obs.hints?.season) && (obs.hints?.season ?? 0) > 0 ? obs.hints!.season! : null;
    const season = obs.hints?.manual === true && hintedSeason !== null
      ? hintedSeason
      : canonicalSeason ?? hintedSeason;
    const rawEpisode = Number.isInteger(obs.hints?.episode) && (obs.hints?.episode ?? 0) > 0 ? obs.hints!.episode! : null;
    const episode = animeUnityEpisodeNumber(url, rawEpisode);
    return {
      providerId: this.id, externalId: url, title: fromPage, type: "anime", season, episode,
      titleId: null, url, detectedAt: obs.observedAt,
    };
  }

  override async getWatchProgress(ctx: AdapterContext): Promise<AdapterWatchProgress | null> {
    const content = await this.getCurrentContent(ctx);
    if (!content) return null;
    const raw = ctx.latestObservation?.hints?.progress;
    const fraction = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
    return { content, fraction, updatedAt: content.detectedAt };
  }

  override getContentUrl(content: Content): string | null {
    if (content.providerId !== this.id) return null;
    if (!content.externalId) return AU_HOME;
    return this.parsePageUrl(content.externalId);
  }

  private parsePageUrl(value: string): string | null {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !isAnimeUnityHost(url.hostname) || url.username || url.password) return null;
      url.searchParams.delete("cineloopResume");
      return url.toString();
    } catch { return null; }
  }
}
