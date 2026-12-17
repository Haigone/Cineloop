import "server-only";
import { applyReport, driftBetween, episodeKey, hostPosition, IN_SYNC_SECONDS, isSyncedProvider, roomPosition, sameEpisodeAs, watchAt, type PlaybackReport } from "@/domain/party";
import { inferSeason, isLive, seasonFromLabel, nextPresence, normalizePartyUrl, remainingMinutes, type Detected } from "@/domain/presence";
import { CONSENT_PROVIDERS, isConsentProvider, type ConsentProvider, type Presence, type PublicUser, type Title } from "@/domain/types";
import { getCatalog } from "@/integrations/catalog";
import { getAdapter } from "@/integrations/providers/registry";
import { animeUnityReZeroEdition } from "@/integrations/providers/adapters/anime-unity";
import type { SyncObservation } from "@/integrations/providers/types";
import { plainQuotes, searchKey } from "@/lib/text";
import { italianDay } from "@/lib/dates";
import { finishesTitle } from "@/domain/library";
import { getRepository, type Repository } from "@/server/data";
import { cacheTitles, canonical, ensureTitle } from "./explore";
import { toPublicUser } from "./shared";
import { shareProgress } from "./shared-watch";

/**
 * Everything the browser extension drives: turning the page a user is on
 * into "watching now", matching it to the catalog, recording watch time, and
 * letting friends join. Every function takes the user id resolved from the
 * extension's own token, never from the request body.
 */

export interface ExtensionStatus {
  user: { displayName: string; username: string };
  /** Saved Re:Zero season-one edition, used by the extension to verify AnimeUnity page IDs. */
  rezeroChoice: "directors-cut" | "2016" | null;
  watching: null | {
    label: string | null;
    title: { id: string; title: string; year: number; artwork?: { posterUrl: string | null } } | null;
    /** Actual provider detected from the active browser tab, not catalog availability. */
    providerId: Presence["providerId"];
    season: number | null;
    episode: number | null;
    /** The series' season numbers, for asking which one when the player does not say. */
    seasons: number[];
    partyUrl: string | null;
    guests: string[];
    /** The host, when the user joined a friend from CineLoop and is on the same title. */
    with: string[];
  };
  /** A service waiting for the user to answer its notice on the site; the popup points there. */
  consent: ConsentProvider | null;
  /** Shortcuts for confirming an unrecognised title: what the user is watching or planned. */
  suggestions: { id: string; title: string; year: number }[];
  /** The user's list for the popup: in progress first (with the episode), then the wishlist. */
  list: { id: string; title: string; year: number; status: "watching" | "wishlist"; season: number | null; episode: number | null }[];
  /** Whether friends see this user live, with "Guarda insieme". */
  visible: boolean;
}

const brief = (t: Title) => ({ id: t.id, title: t.title, year: t.year });

export async function handleObservation(userId: string, obs: SyncObservation): Promise<ExtensionStatus> {
  const repo = getRepository();
  // Unlicensed streaming sites are read only after the user accepted the notice on the site.
  // The first sighting makes the notice appear; nothing from the page is kept meanwhile.
  if (isConsentProvider(obs.providerId)) {
    const prefs = await repo.getPreferences(userId);
    const answer = prefs.providerConsent[obs.providerId];
    if (answer !== "accepted") {
      if (!answer) await repo.updatePreferences(userId, { providerConsent: { ...prefs.providerConsent, [obs.providerId]: "pending" } });
      await endPresence(userId);
      return getExtensionStatus(userId);
    }
  }
  const content = await getAdapter(obs.providerId).getCurrentContent({ userId, latestObservation: obs });
  if (!content?.externalId || !content.url) {
    await endPresence(userId);
    return getExtensionStatus(userId);
  }

  const seen: Detected = {
    providerId: content.providerId,
    externalId: content.externalId,
    label: content.title || null,
    season: content.season,
    episode: content.episode,
    url: content.url,
  };
  const fraction = obs.hints?.progress ?? null;
  const now = new Date();
  const before = await repo.getPresence(userId);
  // Same episode, same position as the last saved one: the player is paused, so no viewing time.
  const position = obs.hints?.position;
  let playing = true;
  if (before?.titleId && typeof position === "number" && Number.isFinite(position)) {
    const saved = (await repo.listLibrary(userId)).find((e) => e.titleId === before.titleId)?.progress;
    if (saved?.positionSeconds !== undefined && saved.season === (content.season ?? before.season) && saved.episode === (content.episode ?? before.episode)) {
      playing = Math.abs(position - saved.positionSeconds) >= 10;
    }
  }
  const step = nextPresence(userId, before, seen, now, playing);
  if (step.ended) await storeMinutes(repo, step.ended, remainingMinutes(step.ended), now);

  const presence = step.presence;
  if (step.flushMinutes) await storeMinutes(repo, presence, step.flushMinutes, now);
  // A new session with nobody in it starts without an old room.
  if (step.started && presence.guestIds.length === 0) await repo.saveParty(userId, null);
  if (!presence.titleId) {
    const recognised = await recognise(repo, presence, content.parentId ?? null);
    const titleId = recognised && (await inYourNight(repo, userId, recognised));
    if (titleId) {
      presence.titleId = titleId;
      await startWatching(repo, presence, fraction, obs.hints?.position, obs.hints?.duration, obs.hints?.episodeId);
    }
  } else {
    // A session may already carry a stale AnimeUnity -> movie link from before
    // this guard shipped. Repair it even on the first observation of a session:
    // nextPresence can preserve a stale titleId while marking that session started.
    const [currentTitle] = presence.titleId ? await repo.getTitlesByIds([presence.titleId]) : [];
    const wrongAnimeMovie = presence.providerId === "animeunity" && currentTitle?.type === "movie";
    // The player's name arrived after the session was matched (by the show page,
    // which can be out of date): the player wins. Also repair any stale movie match.
    const label = wrongAnimeMovie || (!step.started && presence.label !== before?.label)
      ? await matchLabel(repo, presence, null)
      : null;
    const named = label && (await inYourNight(repo, userId, label));
    if (named && named !== presence.titleId) {
      presence.titleId = named;
      await startWatching(repo, presence, fraction, obs.hints?.position, obs.hints?.duration, obs.hints?.episodeId);
    } else if (!step.started) {
      // Episode and position as the player reports them, every heartbeat.
      await syncProgress(repo, presence, fraction, obs.hints?.position, obs.hints?.duration, obs.hints?.episodeId);
    }
  }
  // If StreamingCommunity (or another provider) exposes only its episode ID,
  // recover the local S/E from an exact link or a verified +1 anchor. Never
  // guess from the ID alone when the sequence has not been verified.
  const observedEpisodeId = obs.hints?.episodeId;
  if (presence.titleId && observedEpisodeId && (presence.episode === null || presence.season === null)) {
    const coordinate = await repo.resolveEpisodeCoordinate({
      providerId: presence.providerId,
      titleId: presence.titleId,
      externalId: observedEpisodeId,
    });
    // nextPresence intentionally carries the previous episode across heartbeats;
    // the provider episode ID is authoritative when the player switches episodes.
    if (coordinate && (presence.season !== coordinate.seasonNumber || presence.episode !== coordinate.episodeNumber)) {
      presence.season = coordinate.seasonNumber;
      presence.episode = coordinate.episodeNumber;
      await syncProgress(repo, presence, fraction, obs.hints?.position, obs.hints?.duration, obs.hints?.episodeId);
    }
  }

  // Learn provider episode IDs only when both the local season/episode and provider episode ID are explicit.
  // The repository stores one anchor per season and enables arithmetic only after adjacent IDs verify a +1 sequence.
  // Parent season/show IDs are kept separately and never treated as episode IDs.
  if (presence.titleId && content.parentId && /^\d{1,12}$/.test(content.parentId) &&
      Number.isSafeInteger(presence.season) && (presence.season ?? 0) > 0) {
    const isReZeroTitle = presence.providerId === "animeunity" &&
      (presence.titleId === "anime-ann-17360" || /re\s*:?\s*zero/i.test(presence.label ?? ""));
    const observedCut = isReZeroTitle ? animeUnityReZeroEdition(presence.url) : null;
    const libraryEntry = isReZeroTitle ? (await repo.listLibrary(userId)).find((entry) => entry.titleId === presence.titleId) : null;
    const overrides = libraryEntry?.partOverrides ?? {};
    const selectedCut = overrides["rezero-directors-cut"] === true && overrides["rezero-original-2016"] !== true
      ? "directors-cut"
      : overrides["rezero-original-2016"] === true && overrides["rezero-directors-cut"] !== true
        ? "2016"
        : typeof overrides["rezero-version"] === "boolean" ? (overrides["rezero-version"] ? "directors-cut" : "2016") : null;
    const seasonKey = isReZeroTitle && presence.season === 1 &&
      (observedCut === "2016" || (!observedCut && selectedCut === "2016")) ? 101 : presence.season!;
    await repo.saveObservedSeasonLink({
      providerId: presence.providerId, titleId: presence.titleId, seasonNumber: seasonKey, externalId: content.parentId,
    });
  }

  if (
    presence.titleId &&
    observedEpisodeId &&
    Number.isSafeInteger(presence.season) && (presence.season ?? 0) > 0 &&
    Number.isSafeInteger(presence.episode) && (presence.episode ?? 0) > 0
  ) {
    const reZero = presence.providerId === "animeunity" &&
      (presence.titleId === "anime-ann-17360" || /re\s*:?\s*zero/i.test(presence.label ?? ""));
    const libraryEntry = reZero ? (await repo.listLibrary(userId)).find((entry) => entry.titleId === presence.titleId) : null;
    // Identify the cut from the actual AnimeUnity page first. A saved choice is
    // only a fallback for older observations whose URL cannot distinguish the edition.
    const observedCut = reZero ? animeUnityReZeroEdition(presence.url) : null;
    const cutOverrides = libraryEntry?.partOverrides ?? {};
    const selectedCut = cutOverrides["rezero-directors-cut"] === true && cutOverrides["rezero-original-2016"] !== true
      ? "directors-cut"
      : cutOverrides["rezero-original-2016"] === true && cutOverrides["rezero-directors-cut"] !== true
        ? "2016"
        : typeof cutOverrides["rezero-version"] === "boolean"
          ? cutOverrides["rezero-version"] ? "directors-cut" : "2016"
          : null;
    const mappingSeason = reZero && presence.season === 1 &&
      (observedCut === "2016" || (!observedCut && selectedCut === "2016"))
      ? 101
      : presence.season!;
    await repo.saveObservedEpisodeLink({
      providerId: presence.providerId,
      titleId: presence.titleId,
      seasonNumber: mappingSeason,
      episodeNumber: presence.episode!,
      externalId: observedEpisodeId,
    });
  }
  await repo.savePresence(presence);
  return getExtensionStatus(userId);
}

/** The user picked the title in the popup: remember the match for everyone, then carry on. */
export async function confirmTitle(userId: string, titleId: string, parentId: string | null): Promise<ExtensionStatus | null> {
  const repo = getRepository();
  const presence = await repo.getPresence(userId);
  if (!presence || !isLive(presence, new Date())) return null;
  const found = await ensureTitle(titleId);
  if (!found) return null;
  const { asFranchise } = await import("./anime-migration");
  const title = found.type === "anime" ? await asFranchise(found) : found;
  if (title.id !== found.id) await repo.replaceTitle(found.id, title);
  const canonicalId = title.id;

  // Series episodes have their own ids; the show id covers the episodes not seen yet.
  const ids = [presence.externalId, ...(parentId && title.type !== "movie" ? [parentId] : [])];
  for (const externalId of ids) await repo.saveProviderLink({ providerId: presence.providerId, externalId, titleId: canonicalId, userId });

  const changed = presence.titleId !== canonicalId;
  presence.titleId = canonicalId;
  if (changed) await startWatching(repo, presence);
  await repo.savePresence(presence);
  return getExtensionStatus(userId);
}

/**
 * The user said which season the episode on screen belongs to (Netflix's
 * player often shows only "E4"). Later episodes follow on from it.
 */
export async function setSeason(userId: string, season: number): Promise<ExtensionStatus | null> {
  const repo = getRepository();
  const presence = await repo.getPresence(userId);
  if (!presence?.titleId || !isLive(presence, new Date())) return null;
  const [title] = await repo.getTitlesByIds([presence.titleId]);
  if (!title || title.type === "movie" || !Number.isInteger(season) || season < 1 || season > 200) return null;
  presence.season = season;
  await syncProgress(repo, presence, null);
  await repo.savePresence(presence);
  return getExtensionStatus(userId);
}

export async function endPresence(userId: string): Promise<void> {
  const repo = getRepository();
  const presence = await repo.getPresence(userId);
  if (!presence) return;
  const now = new Date();
  const gap = isLive(presence, now) ? Math.min((now.getTime() - Date.parse(presence.updatedAt)) / 60_000, 2) : 0;
  await storeMinutes(repo, presence, remainingMinutes({ ...presence, pendingMinutes: presence.pendingMinutes + gap }), now);
  await repo.clearPresence(userId);
  await repo.saveParty(userId, null);
}

/** Shares (or clears) a watch-together room link with friends who join. */
export async function setPartyUrl(userId: string, input: string | null): Promise<{ ok: boolean }> {
  const repo = getRepository();
  const presence = await repo.getPresence(userId);
  if (!presence || !isLive(presence, new Date())) return { ok: false };
  const partyUrl = input ? normalizePartyUrl(input) : null;
  if (input && !partyUrl) return { ok: false };
  await repo.savePresence({ ...presence, partyUrl });
  return { ok: true };
}

export async function getExtensionStatus(userId: string): Promise<ExtensionStatus> {
  const repo = getRepository();
  const [user, presence, library, wishlist, prefs] = await Promise.all([
    repo.getUserById(userId),
    repo.getPresence(userId),
    repo.listLibrary(userId),
    repo.listWishlist(userId),
    repo.getPreferences(userId),
  ]);
  if (!user) throw new Error("User not found");

  const inProgress = library
    .filter((e) => e.status === "watching")
    .sort((a, b) => Date.parse(b.lastWatchedAt ?? "") - Date.parse(a.lastWatchedAt ?? ""));
  const candidateIds = [...inProgress.map((e) => e.titleId), ...wishlist.map((w) => w.titleId)].slice(0, 6);
  const listEntries = [
    ...inProgress.slice(0, 6).map((e) => ({ id: e.titleId, status: "watching" as const, season: e.progress?.season ?? null, episode: e.progress?.episode ?? null })),
    // The popup's Watchlist tab shows the whole wishlist, in the user's order.
    ...wishlist.slice(0, 60).map((w) => ({ id: w.titleId, status: "wishlist" as const, season: null, episode: null })),
  ];
  const live = presence && isLive(presence, new Date()) ? presence : null;
  const titleIds = [...new Set([...candidateIds, ...listEntries.map((e) => e.id), ...(live?.titleId ? [live.titleId] : [])])];
  const titles = new Map((await repo.getTitlesByIds(titleIds)).map((t) => [t.id, t]));

  let watching: ExtensionStatus["watching"] = null;
  if (live) {
    const people = await Promise.all(live.guestIds.map((id) => repo.getUserById(id)));
    // Joined a friend who is still on the same title: show who you are with.
    const hosts = live.titleId ? await hostsWatching(repo, userId, live.titleId) : [];
    const title = live.titleId ? titles.get(live.titleId) : undefined;
    watching = {
      label: live.label,
      title: title ? { ...brief(title), artwork: { posterUrl: title.artwork.posterUrl } } : null,
      providerId: live.providerId,
      season: live.season,
      episode: live.episode,
      seasons: title && title.type !== "movie" ? title.seasons.map((x) => x.number) : [],
      partyUrl: live.partyUrl,
      guests: people.filter((p) => p !== null).map((p) => p.displayName),
      with: hosts,
    };
  }

  const reZeroEntry = library.find((entry) => entry.titleId === "anime-ann-17360");
  const reZeroOverrides = reZeroEntry?.partOverrides ?? {};
  const rezeroChoice: ExtensionStatus["rezeroChoice"] =
    reZeroOverrides["rezero-directors-cut"] === true && reZeroOverrides["rezero-original-2016"] !== true
      ? "directors-cut"
      : reZeroOverrides["rezero-original-2016"] === true && reZeroOverrides["rezero-directors-cut"] !== true
        ? "2016"
        : typeof reZeroOverrides["rezero-version"] === "boolean"
          ? reZeroOverrides["rezero-version"] ? "directors-cut" : "2016"
          : null;

  return {
    user: { displayName: user.displayName, username: user.username },
    rezeroChoice,
    watching,
    consent: CONSENT_PROVIDERS.find((id) => prefs.providerConsent[id] === "pending") ?? null,
    suggestions: candidateIds.map((id) => titles.get(id)).filter((t): t is Title => Boolean(t)).map(brief),
    list: listEntries.flatMap((e) => {
      const t = titles.get(e.id);
      return t ? [{ ...brief(t), status: e.status, season: e.season, episode: e.episode }] : [];
    }),
    visible: prefs.liveVisible,
  };
}

/** The popup's "Visibile agli amici" switch. */
export async function setLiveVisible(userId: string, visible: boolean): Promise<void> {
  await getRepository().updatePreferences(userId, { liveVisible: visible });
}

export interface PartyView {
  hostName: string;
  isHost: boolean;
  /** Everyone else in the room. */
  members: string[];
  /** Where every player should be: the room's clock, now, in seconds. */
  position: number;
  /** Whether the room is paused, and how many play/pause/seek there were. */
  paused: boolean;
  seq: number;
  byYou: boolean;
  byName: string;
  lastAction: "play" | "pause" | "seek" | null;
  /** False when you are on a different episode than the host: nothing is applied. */
  sameEpisode: boolean;
  /** Who is noticeably ahead (+ seconds) or behind (−) you. */
  offsets: { name: string; seconds: number }[];
}

/**
 * A member's player report, every couple of seconds while they are watching.
 * Returns the room they are in (hosting, or a friend's they joined), or null.
 */
export async function reportPlayback(userId: string, report: PlaybackReport): Promise<{ party: PartyView | null }> {
  const repo = getRepository();
  const now = new Date();
  const me = await repo.getPresence(userId);
  if (!me || !isLive(me, now)) return { party: null };

  let host: Presence | null = me.guestIds.length > 0 ? me : null;
  if (!host) {
    const friends = await repo.listFriends(userId);
    const presences = await repo.listPresence(friends.map((f) => f.user.id));
    host = presences.find((p) => isLive(p, now) && p.guestIds.includes(userId)) ?? null;
  }
  // The extension reports the active HTML5 player for supported providers.
  // Never synchronize different services just because their numeric IDs match.
  if (!host || me.providerId !== host.providerId || !isSyncedProvider(host.providerId)) return { party: null };

  // Prime Video's id names the whole show: members are told apart by episode too.
  const prime = host.providerId === "prime-video";
  const sameEpisode = prime ? sameEpisodeAs(host, report) : report.externalId === host.externalId;
  const keyed = prime ? { ...report, externalId: episodeKey(report.externalId, report.season, report.episode) } : report;
  const party = applyReport(await repo.getParty(host.userId), userId, keyed, now, host.userId);
  await repo.saveParty(host.userId, party);

  const memberIds = [host.userId, ...host.guestIds];
  const users = new Map((await Promise.all(memberIds.map((id) => repo.getUserById(id)))).flatMap((u) => (u ? [[u.id, u] as const] : [])));
  const name = (id: string) => users.get(id)?.displayName ?? "Un amico";
  const offsets = memberIds
    .filter((id) => id !== userId)
    .map((id) => ({ name: name(id), seconds: driftBetween(party, id, userId, now) }))
    .filter((o): o is { name: string; seconds: number } => o.seconds !== null && Math.abs(o.seconds) >= IN_SYNC_SECONDS);

  return {
    party: {
      hostName: name(host.userId),
      isHost: host.userId === userId,
      members: memberIds.filter((id) => id !== userId).map(name),
      position: roomPosition(party, now),
      paused: party.paused,
      seq: party.seq,
      byYou: party.by === userId,
      byName: name(party.by),
      lastAction: party.last ?? null,
      sameEpisode,
      offsets,
    },
  };
}

/** Catalog search for the popup's "Che cosa stai guardando?" box. */
export async function searchForExtension(query: string): Promise<{ id: string; title: string; year: number }[]> {
  const q = query.trim().slice(0, 80);
  if (q.length < 2) return [];
  const repo = getRepository();
  const local = await repo.searchTitles(q, 8);
  let titles = local;
  if (local.length < 8 && getCatalog().complete) {
    const remote = await getCatalog().search(q, 8).catch(() => []);
    await cacheTitles(repo, remote);
    const seen = new Set(local.map((t) => t.id));
    titles = [...local, ...remote.filter((t) => !seen.has(t.id))].slice(0, 8);
  }
  return titles.map(brief);
}

// Watch together -------------------------------------------------------------

export interface LiveFriend {
  user: PublicUser;
  title: Title | null;
  label: string | null;
  season: number | null;
  episode: number | null;
  providerId: Presence["providerId"];
  url: string;
  partyUrl: string | null;
  guestCount: number;
  joined: boolean;
  since: string;
}

/** Friends watching something right now, for the dashboard. Respects "share activity". */
export async function listLiveFriends(repo: Repository, viewerId: string, friendIds: readonly string[]): Promise<LiveFriend[]> {
  if (friendIds.length === 0) return [];
  const now = new Date();
  const [presences, prefs] = await Promise.all([
    repo.listPresence(friendIds),
    Promise.all(friendIds.map((id) => repo.getPreferences(id))),
  ]);
  const sharing = new Set(prefs.filter((p) => p.shareActivity && p.liveVisible).map((p) => p.userId));
  const live = presences.filter((p) => sharing.has(p.userId) && isLive(p, now));
  if (live.length === 0) return [];

  const [users, titles] = await Promise.all([
    Promise.all(live.map((p) => repo.getUserById(p.userId))),
    repo.getTitlesByIds(live.flatMap((p) => (p.titleId ? [p.titleId] : []))),
  ]);
  const byId = new Map(titles.map((t) => [t.id, t]));
  return live
    .map((p, i): LiveFriend | null => {
      const user = users[i];
      if (!user) return null;
      return {
        user: toPublicUser(user),
        title: p.titleId ? (byId.get(p.titleId) ?? null) : null,
        label: p.label,
        season: p.season,
        episode: p.episode,
        providerId: p.providerId,
        url: p.url,
        partyUrl: p.partyUrl,
        guestCount: p.guestIds.length,
        joined: p.guestIds.includes(viewerId),
        since: p.startedAt,
      };
    })
    .filter((x): x is LiveFriend => x !== null)
    .sort((a, b) => Date.parse(b.since) - Date.parse(a.since));
}

export type JoinResult =
  | { ok: true; url: string; partyUrl: string | null; hostName: string }
  | { ok: false; error: string };

/** Joins a friend's session: they see you in their extension and get a notification. */
export async function joinFriend(viewer: PublicUser, hostId: string): Promise<JoinResult> {
  const repo = getRepository();
  const friends = await repo.listFriends(viewer.id);
  const host = friends.find((f) => f.user.id === hostId)?.user;
  if (!host) return { ok: false, error: "Puoi unirti solo ai tuoi amici." };
  const presence = await repo.getPresence(hostId);
  if (!presence || !isLive(presence, new Date()) || !(await repo.getPreferences(hostId)).liveVisible) {
    return { ok: false, error: `${host.displayName} ha appena smesso di guardare.` };
  }

  if (!presence.guestIds.includes(viewer.id)) {
    await repo.savePresence({ ...presence, guestIds: [...presence.guestIds, viewer.id] });
    if ((await repo.getPreferences(hostId)).notifyWatchParty) {
      const [title] = presence.titleId ? await repo.getTitlesByIds([presence.titleId]) : [];
      const what = title?.title ?? presence.label;
      await repo.createNotification({
        userId: hostId,
        kind: "watch-party",
        message: what ? `${viewer.displayName} si è unito a te per ${what}.` : `${viewer.displayName} si è unito a te.`,
        href: `/friends/${viewer.username}`,
        at: new Date().toISOString(),
      });
    }
  }
  // On Netflix the link starts where the host is now; the extension keeps you there.
  const url = presence.providerId === "netflix" ? watchAt(presence.url, hostPosition(await repo.getParty(hostId), hostId, presence.externalId, new Date())) : presence.url;
  return { ok: true, url, partyUrl: presence.partyUrl, hostName: host.displayName };
}

// Internals ------------------------------------------------------------------

/**
 * A title the user follows in a "Serata insieme" is that one, even when the
 * player's name matched another copy of it (another language, another
 * catalogue entry): otherwise it would be tracked twice, together and alone.
 */
async function inYourNight(repo: Repository, userId: string, titleId: string): Promise<string> {
  const groups = await repo.listSharedWatches(userId);
  if (groups.length === 0 || groups.some((g) => g.titleId === titleId)) return titleId;
  const titles = await repo.getTitlesByIds([titleId, ...groups.map((g) => g.titleId)]);
  const found = titles.find((t) => t.id === titleId);
  if (!found) return titleId;
  const key = searchKey(found.title);
  const same = titles.find((t) => t.id !== titleId && searchKey(t.title) === key && (t.type === "movie") === (found.type === "movie"));
  return same?.id ?? titleId;
}

/**
 * This episode's learned link first, then the name the player shows, then the
 * show's learned link (it covers episodes nobody has watched yet, but the
 * show page the user came from can be out of date; the player is not).
 */
async function recognise(repo: Repository, presence: Presence, parentId: string | null): Promise<string | null> {
  const linked = await repo.findProviderLink(presence.providerId, [presence.externalId]);
  const [linkedTitle] = linked ? await repo.getTitlesByIds([linked]) : [];
  // AnimeUnity may reuse a show URL for a sequel/part. If the player label is
  // more specific than an old saved link, resolve the player label and repair it.
  const animeUnityLabel = presence.providerId === "animeunity" ? animeUnityBaseLabel(presence.label ?? "") : "";
  const linkedKey = linkedTitle ? searchKey(linkedTitle.title) : "";
  const playerKey = animeUnityLabel ? searchKey(animeUnityLabel) : "";
  const staleAnimeLink = presence.providerId === "animeunity" && linkedTitle?.type !== "movie" &&
    Boolean(playerKey && linkedKey && playerKey !== linkedKey);
  if (linked && !(presence.providerId === "animeunity" && linkedTitle?.type === "movie") && !staleAnimeLink) {
    return canonicalizeLinkedAnime(repo, linked);
  }
  if (presence.providerId === "animeunity") {
    const labelKey = searchKey(animeUnityLabel || presence.label || "");
    const sameNameSeries = labelKey
      ? (await repo.findTitlesBySearchKey(labelKey))
          .filter((title) => title.type !== "movie")
          .sort((a, b) => a.year - b.year)[0]
      : undefined;
    if (sameNameSeries) {
      const canonicalId = await canonicalizeLinkedAnime(repo, sameNameSeries.id);
      await repo.saveProviderLink({
        providerId: presence.providerId,
        externalId: presence.externalId,
        titleId: canonicalId,
        userId: presence.userId,
      });
      return canonicalId;
    }
  }
  const named = presence.label ? await matchLabel(repo, presence, parentId) : null;
  if (named) {
    if (presence.providerId === "animeunity" && linked && staleAnimeLink) {
      await repo.saveProviderLink({ providerId: presence.providerId, externalId: presence.externalId, titleId: named, userId: presence.userId });
    }
    return named;
  }
  const parent = parentId ? await repo.findProviderLink(presence.providerId, [parentId]) : null;
  if (!parent) return null;
  const [parentTitle] = await repo.getTitlesByIds([parent]);
  if (presence.providerId === "animeunity" && parentTitle?.type === "movie") return null;
  return canonicalizeLinkedAnime(repo, parent);
}

/** Old provider links may point at a TMDB anime ID saved before cross-catalog canonicalization. */
async function canonicalizeLinkedAnime(repo: Repository, id: string): Promise<string> {
  const [title] = await repo.getTitlesByIds([id]);
  if (!title || title.type !== "anime") return id;
  const { asFranchise } = await import("./anime-migration");
  const kept = await asFranchise(title);
  if (kept.id === title.id) return id;
  await repo.replaceTitle(title.id, kept);
  return kept.id;
}

/** Remove AnimeUnity's arc/part suffix from a series name before catalogue matching. */
function animeUnityBaseLabel(label: string): string {
  return label
    .replace(/\s*[-–—:]\s*(?:the\s+)?(?:blood\s+warfare|separation|conflict|calamity)\s*$/i, "")
    .trim();
}

async function matchLabel(repo: Repository, presence: Presence, parentId: string | null): Promise<string | null> {
  if (!presence.label) return null;

  // Anime services often publish each season as a separate entry. A player
  // label such as "Frieren: Beyond Journey's End 2" should first resolve the
  // base series title, then use the trailing number as a season hint if valid.
  const seasonSuffix = /(?:\s+|[:：]\s*)(?:season\s*)?(\d{1,2})\s*$/i.exec(presence.label);
  const seasonStripped = seasonSuffix ? presence.label.slice(0, seasonSuffix.index).trim() : presence.label;
  const rawBaseLabel = plainQuotes(presence.providerId === "animeunity" ? animeUnityBaseLabel(seasonStripped) : seasonStripped);
  // AnimeUnity labels Re:ZERO's director's-cut edition with its Japanese title,
  // while CineLoop's catalogue uses the English franchise title. Treat both as
  // the same work so episode/progress updates land on the existing S1 entry.
  const baseLabel = presence.providerId === "animeunity" &&
    /^re\s*:?\s*zero kara hajimeru isekai seikatsu(?:\s*:\s*shin henshuu-ban)?$/i.test(rawBaseLabel)
      ? "Re:ZERO -Starting Life in Another World-"
      : rawBaseLabel;
  const key = searchKey(baseLabel);
  const local = await repo.searchTitles(baseLabel, 12);
  // With an episode number it is a series: never a film of the same name.
  // AnimeUnity's URL identifies an episode page even before player metadata
  // supplies season/episode, so a same-name movie is never a valid match.
  const fits = (t: Title) => searchKey(t.title) === key &&
    (presence.providerId !== "animeunity" && presence.season === null && presence.episode === null && !seasonSuffix || t.type !== "movie");
  const exactLocal = local.filter(fits);
  // AnimeUnity commonly exposes the original long-running anime as one page
  // with absolute episode numbers. When multiple catalog entries share the
  // exact same name, don't accidentally select a recent sequel/part (e.g.
  // Bleach: Thousand-Year Blood War) just because it sorts first.
  exactLocal.sort((a, b) => {
    if (presence.providerId === "animeunity" && a.type !== "movie" && b.type !== "movie") {
      return a.year - b.year;
    }
    return 0;
  });
  // Namesakes already in the catalogue ("Lupin"): the one on this service wins, never just the first cached.
  let hit: Title | undefined = exactLocal.find((t) => t.providers?.includes(presence.providerId)) ?? exactLocal[0];
  if (hit && exactLocal.length && !hit.providers?.includes(presence.providerId) && presence.providerId !== "animeunity") {
    // Nothing cached is known to be on this service: ask the catalogue for the namesake that is.
    const series = presence.season !== null || presence.episode !== null || Boolean(seasonSuffix);
    const remote = await getCatalog().findByName(baseLabel, { series, provider: presence.providerId }).catch(() => null);
    if (remote && remote.providers?.includes(presence.providerId) && remote.id !== hit.id && searchKey(remote.title) === key) {
      hit = undefined;
    }
  }
  if (!hit) {
    const catalog = getCatalog();
    const series = presence.season !== null || presence.episode !== null || Boolean(seasonSuffix);
    // Prefer an exact provider-aware match, but don't let a provider availability
    // lookup prevent recognition when the title itself exists in the catalogue.
    const remote = await catalog
      .findByName(baseLabel, { series, provider: presence.providerId })
      .catch(() => null);
    let candidates: Title[] = remote ? [remote] : [];
    if (!candidates.length) {
      candidates = await catalog.search(baseLabel, 12).catch(() => []);
    }
    const exactMatches = candidates.filter((t) => searchKey(t.title) === key && (!series || t.type !== "movie"));
    exactMatches.sort((a, b) => {
      if (presence.providerId === "animeunity" && a.type !== "movie" && b.type !== "movie") {
        return a.year - b.year;
      }
      return 0;
    });
    const exact = exactMatches[0];
    const startsWith = candidates.find((t) => {
      const candidate = searchKey(t.title);
      return (!series || t.type !== "movie") && (candidate.startsWith(key) || key.startsWith(candidate));
    });
    const candidate = exact ?? startsWith ?? (series ? candidates.find((t) => t.type !== "movie") : undefined);
    hit = candidate ? (await canonical(repo, [candidate]))[0] : undefined;
    if (hit) {
      await cacheTitles(repo, [hit]);
      // Search results carry no seasons: fetch details so season numbers are accurate.
      hit = (await ensureTitle(hit.id)) ?? hit;
    }
  }
  if (!hit) return null;
  if (hit.type === "anime") {
    const original = hit;
    const { asFranchise } = await import("./anime-migration");
    hit = await asFranchise(hit);
    if (hit.id !== original.id) await repo.replaceTitle(original.id, hit);
  }
  // A trailing number in the player title is an explicit season hint (for example,
  // "Frieren: Beyond Journey's End 2"). Prefer it over inferSeason's single-season
  // default: catalogues can lag behind a newly released season or omit its metadata.
  const reZeroAnimeUnity = presence.providerId === "animeunity" && /re\\s*:?\\s*zero/i.test(presence.label ?? "");
  // Re:ZERO's page ID already determines its season, and a manual popup
  // correction must win over the trailing number in the player title.
  if (seasonSuffix && hit.type !== "movie" && (!reZeroAnimeUnity || presence.season === null)) {
    presence.season = Number(seasonSuffix[1]);
  }
  await repo.saveProviderLink({ providerId: presence.providerId, externalId: presence.externalId, titleId: hit.id, userId: presence.userId });
  // The show page the user came from may be stale: only teach it when nothing is known about it yet.
  if (parentId && hit.type !== "movie" && !(await repo.findProviderLink(presence.providerId, [parentId]))) {
    await repo.saveProviderLink({ providerId: presence.providerId, externalId: parentId, titleId: hit.id, userId: presence.userId });
  }
  return hit.id;
}

/** First time a session is matched to a title: it goes to "In corso" (even if seen before) and friends see it. */
async function startWatching(
  repo: Repository,
  presence: Presence,
  fraction: number | null = null,
  position?: number,
  duration?: number,
  episodeId?: string,
): Promise<void> {
  const titleId = presence.titleId!;
  await syncProgress(repo, presence, fraction, position, duration, episodeId);
  await repo.removeFromWishlist(presence.userId, titleId);
  await repo.recordActivity({
    userId: presence.userId,
    kind: "watching",
    titleId,
    at: new Date().toISOString(),
    season: presence.season,
    episode: presence.episode,
    rating: null,
  });
}

/** Netflix's /watch/{id} names the episode; autoplay changes it without a page reload. */
function netflixWatchId(value: string | null): string | null {
  if (!value) return null;
  try {
    return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?watch\/(\d{1,12})/i.exec(new URL(value).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Keeps the library in step with the player: "In corso", season, episode and
 * how far into it. Watching a title marked as seen (a rewatch, a new season)
 * puts it back in progress. Writes only when something changed.
 */
function providerEpisodeId(providerId: Presence["providerId"], value: string | null, hint?: string): string | null {
  // The SC URL is authoritative: a late iframe hint can still belong to the
  // previous episode while the title page has already moved to the next ?e=.
  if (providerId === "streamingcommunity" && value) {
    try {
      const id = new URL(value).searchParams.get("e");
      if (id && /^\d{1,12}$/.test(id)) return id;
    } catch {}
  }
  if (hint && /^\d{1,12}$/.test(hint)) return hint;
  if (!value) return null;
  try {
    const url = new URL(value);
    if (providerId === "streamingcommunity") {
      const id = url.searchParams.get("e");
      return id && /^\d{1,12}$/.test(id) ? id : null;
    }
    if (providerId === "animeunity") {
      return /\/(\d{1,12})\/?$/.exec(url.pathname)?.[1] ?? null;
    }
  } catch {}
  return null;
}

async function syncProgress(
  repo: Repository,
  presence: Presence,
  fraction: number | null,
  position?: number,
  duration?: number,
  episodeId?: string,
): Promise<void> {
  const titleId = presence.titleId!;
  const [entry, title] = await Promise.all([
    repo.listLibrary(presence.userId).then((l) => l.find((e) => e.titleId === titleId)),
    // With its seasons: a series recognised from a search result gets them here.
    ensureTitle(titleId),
  ]);
  const prev = entry?.progress ?? null;
  // A series episode the player has not named yet: keep the last known
  // coordinate only while the provider episode ID is unchanged. If the URL
  // already points to a different episode, clear stale progress and its prompt
  // immediately; the next observation can fill in the new S/E coordinate.
  if (title && title.type !== "movie" && presence.episode === null && prev) {
    const previousEpisodeId = providerEpisodeId(presence.providerId, prev.url);
    const currentEpisodeId = providerEpisodeId(presence.providerId, presence.url, episodeId);
    const providerEpisodeChanged = previousEpisodeId !== null && currentEpisodeId !== null &&
      previousEpisodeId !== currentEpisodeId;
    if (providerEpisodeChanged) {
      const withoutOldEpisodeData = { ...prev, completionPrompt: undefined, positionSeconds: undefined, durationSeconds: undefined };
      await repo.saveProgress(presence.userId, {
        ...withoutOldEpisodeData,
        providerId: presence.providerId,
        season: presence.season,
        episode: null,
        fraction: 0,
        url: presence.url,
        updatedAt: new Date().toISOString(),
      });
    } else if (presence.providerId === "netflix" && netflixWatchId(presence.url) !== null && (Number.isFinite(position) || fraction !== null)) {
      const watchChanged = netflixWatchId(prev.url) !== netflixWatchId(presence.url);
      // The player has not named the new episode yet, but its clock still moves:
      // keep minute and percentage following it instead of freezing on the old one.
      const measured = fraction !== null && Number.isFinite(fraction)
        ? Math.max(0, Math.min(1, fraction))
        : Number.isFinite(position) && Number.isFinite(duration) && duration! > 0
          ? Math.max(0, Math.min(1, position! / duration!))
          : prev.fraction;
      const pos = Number.isFinite(position) && position! >= 0 ? Math.round(position! * 10) / 10 : prev.positionSeconds;
      const dur = Number.isFinite(duration) && duration! > 0 ? Math.round(duration! * 10) / 10 : prev.durationSeconds;
      const moved = watchChanged || entry?.status !== "watching" || prev.url !== presence.url || Math.abs(prev.fraction - measured) >= 0.01 ||
        (pos !== undefined && (prev.positionSeconds === undefined || Math.abs(prev.positionSeconds - pos) >= 10));
      if (moved) {
        await repo.saveProgress(presence.userId, {
          ...prev, completionPrompt: watchChanged ? undefined : prev.completionPrompt,
          providerId: presence.providerId, url: presence.url, fraction: measured,
          positionSeconds: pos, durationSeconds: dur, updatedAt: new Date().toISOString(),
        });
      }
    } else if (entry?.status !== "watching" || prev.url !== presence.url) {
      await repo.saveProgress(presence.userId, { ...prev, providerId: presence.providerId, url: presence.url, updatedAt: new Date().toISOString() });
    }
    return;
  }
  // AnimeUnity's Re:Zero "Shin Henshuu-ban" is the 13-episode Director's Cut
  // of season 1, not a new season. The player exposes only E1–E13 and no season,
  // so explicitly anchor it to S1 even if the user's saved progress is empty.
  const reZeroDirectorsCut = presence.providerId === "animeunity" &&
    (/shin-henshuu-ban/i.test(presence.url) ||
      /^re\s*:?\s*zero kara hajimeru isekai seikatsu\s*:\s*shin henshuu-ban$/i.test(presence.label ?? ""));
  if (reZeroDirectorsCut) presence.season = 1;

  // A part named in the player's title ("JoJo: Stone Ocean") is that season,
  // even when the service numbers the part as a show of its own ("S1:E3").
  const named = title ? seasonFromLabel(title, presence.label) : null;
  const isReZeroAnime = presence.providerId === "animeunity" &&
    (presence.titleId === "anime-ann-17360" || /re\s*:?\s*zero/i.test(presence.label ?? ""));
  // For Re:ZERO, the page ID (or an explicit manual correction) is more
  // reliable than the page title suffix; don't overwrite that coordinate.
  if (!reZeroDirectorsCut && named !== null && !isReZeroAnime) presence.season = named;
  if (presence.season === null && presence.episode !== null && title) {
    if (presence.providerId === "animeunity" && title.type !== "movie" && title.seasons.length > 1) {
      // AnimeUnity's classic series pages number episodes across the whole run
      // (e.g. Bleach episode 310), while the catalog stores episodes per season.
      // Convert the absolute episode into the catalog season by cumulative counts.
      let through = 0;
      const absoluteSeason = [...title.seasons]
        .sort((a, b) => a.number - b.number)
        .find((season) => {
          through += season.episodeCount;
          return presence.episode! <= through;
        });
      presence.season = absoluteSeason?.number ?? null;
    }
    if (presence.season === null) presence.season = inferSeason(title, prev, presence.episode);
  }
  const previousProviderEpisodeId = prev
    ? providerEpisodeId(presence.providerId, prev.url)
    : null;
  const currentProviderEpisodeId = providerEpisodeId(presence.providerId, presence.url, episodeId);
  const providerEpisodeChanged = previousProviderEpisodeId !== null && currentProviderEpisodeId !== null &&
    previousProviderEpisodeId !== currentProviderEpisodeId;
  const sameEpisode = Boolean(prev && prev.season === presence.season && prev.episode === presence.episode);
  const sameProgressIdentity = sameEpisode && !providerEpisodeChanged;
  const previousPrompt = prev?.completionPrompt ?? null;
  // After the user confirms an episode, ignore stale heartbeats from that same
  // provider episode until the player actually moves to the next one.
  if (previousPrompt?.status === "advanced" &&
      previousPrompt.season === presence.season && previousPrompt.episode === presence.episode) return;

  // Some provider players expose position/duration more reliably than a normalized
  // progress hint. Derive the fraction from those values so an episode can finish
  // instead of remaining stuck near 99% when the progress field is absent.
  const measuredFraction =
    !providerEpisodeChanged && fraction !== null && Number.isFinite(fraction)
      ? Math.max(0, Math.min(1, fraction))
      : !providerEpisodeChanged && Number.isFinite(position) && Number.isFinite(duration) && duration! > 0
        ? Math.max(0, Math.min(1, position! / duration!))
        : null;
  const next = measuredFraction ?? (sameProgressIdentity ? prev!.fraction : 0);
  const runtimeSeconds = title
    ? (title.type === "movie" ? title.runtimeMinutes : title.episodeRuntimeMinutes) * 60
    : 0;
  const remainingSeconds = !providerEpisodeChanged && Number.isFinite(position) && Number.isFinite(duration) && duration! > 0
    ? Math.max(0, duration! - position!)
    : runtimeSeconds > 0 ? Math.max(0, runtimeSeconds * (1 - next)) : Number.POSITIVE_INFINITY;
  const priorPromptIsPending = previousPrompt?.status === "pending" && sameProgressIdentity;
  const priorPromptIsDismissedHere = previousPrompt?.status === "dismissed" &&
    sameProgressIdentity && previousPrompt.season === presence.season && previousPrompt.episode === presence.episode &&
    remainingSeconds > 0;
  const completionPrompt = priorPromptIsPending
    ? previousPrompt
    : priorPromptIsDismissedHere
      ? previousPrompt
      : remainingSeconds <= 5 * 60 && entry?.status === "watching"
        ? {
            status: "pending" as const,
            season: presence.season,
            episode: presence.episode,
            episodeId: providerEpisodeId(presence.providerId, presence.url, episodeId),
            providerId: presence.providerId,
            url: presence.url,
            remainingSeconds: Math.round(remainingSeconds),
          }
        : undefined;
  if (title) {
    const today = italianDay();
    const at = { season: presence.season, episode: presence.episode, fraction: next };
    // Still on the end credits of something just finished: it stays seen. Starting it over is a rewatch.
    if (entry?.status === "completed" && finishesTitle(title, { ...at, fraction: 1 }, today, entry?.partOverrides) && (fraction === null || fraction >= 0.5)) return;
    // A player-ended signal is not a user confirmation: completion is handled only by the Home prompt action.
  }
  const nextPosition = !providerEpisodeChanged && Number.isFinite(position) && position! >= 0
    ? Math.round(position! * 10) / 10
    : sameProgressIdentity ? prev?.positionSeconds : undefined;
  const nextDuration = !providerEpisodeChanged && Number.isFinite(duration) && duration! > 0
    ? Math.round(duration! * 10) / 10
    : sameProgressIdentity ? prev?.durationSeconds : undefined;
  const positionUnchanged = nextPosition === undefined ||
    (sameProgressIdentity && prev?.positionSeconds !== undefined && Math.abs(prev.positionSeconds - nextPosition) < 10);
  const durationUnchanged = nextDuration === undefined ||
    (sameProgressIdentity && prev?.durationSeconds !== undefined && Math.abs(prev.durationSeconds - nextDuration) < 1);
  const samePrompt = JSON.stringify(prev?.completionPrompt ?? null) === JSON.stringify(completionPrompt ?? null);
  const unchanged = entry?.status === "watching" && sameProgressIdentity &&
    Math.abs(prev!.fraction - next) < 0.01 && prev!.url === presence.url &&
    positionUnchanged && durationUnchanged && samePrompt;
  if (unchanged) return;
  await repo.saveProgress(presence.userId, {
    titleId,
    providerId: presence.providerId,
    season: presence.season,
    episode: presence.episode,
    fraction: next,
    ...(nextPosition !== undefined ? { positionSeconds: nextPosition } : {}),
    ...(nextDuration !== undefined ? { durationSeconds: nextDuration } : {}),
    ...(completionPrompt ? { completionPrompt } : {}),
    url: presence.url,
    updatedAt: new Date().toISOString(),
  });
  await shareProgress(repo, presence.userId, titleId);
}

async function storeMinutes(repo: Repository, p: Presence, minutes: number, now: Date): Promise<void> {
  if (!p.titleId || minutes < 1) return;
  await repo.addWatchEvent({
    userId: p.userId,
    titleId: p.titleId,
    watchedAt: now.toISOString(),
    minutes: Math.round(minutes),
    season: p.season,
    episode: p.episode,
    providerId: p.providerId,
  });
}

/** Friends this user joined who are on the same title right now. */
async function hostsWatching(repo: Repository, userId: string, titleId: string): Promise<string[]> {
  const friends = await repo.listFriends(userId);
  const presences = await repo.listPresence(friends.map((f) => f.user.id));
  const now = new Date();
  return presences
    .filter((p) => isLive(p, now) && p.titleId === titleId && p.guestIds.includes(userId))
    .map((p) => friends.find((f) => f.user.id === p.userId)!.user.displayName);
}
