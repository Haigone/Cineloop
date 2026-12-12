import type {
  ActivityEvent,
  AppNotification,
  CollectionChoice,
  ChartEntry,
  ExtensionDevice,
  Friend,
  FriendRequest,
  LibraryEntry,
  OAuthProvider,
  PartyState,
  Playlist,
  PlaylistVisibility,
  Presence,
  ProviderId,
  PublicUser,
  RatingValue,
  TitleUpdates,
  SharedWatch,
  Title,
  User,
  UserPreferences,
  WatchEvent,
  WatchParty,
  WatchPartyStatus,
  WatchProgress,
  WatchStatus,
  WishlistItem,
} from "@/domain/types";
import { hashPasswordSync } from "@/server/auth/password";
import { searchKey } from "@/lib/text";
import type { Repository, TitleSeasonData } from "./repository";
import { SEED_TITLES } from "./seed/catalog";
import { buildSeed, DEMO_PASSWORD } from "./seed/people";

/**
 * In-memory repository backed by demo seed data. Used when DATABASE_URL is not
 * set, so the app runs with zero setup. State lives for the server process.
 */
export class MemoryRepository implements Repository {
  readonly kind = "memory" as const;

  private titles = new Map<string, Title>();
  private users = new Map<string, User>();
  private passwords = new Map<string, string>();
  private sessions = new Map<string, { userId: string; expiresAt: Date }>();
  private passwordResetTokens = new Map<string, { userId: string; expiresAt: Date }>();
  /** "provider:providerUserId" → user id. */
  private oauthAccounts = new Map<string, string>();
  private friendships: { a: string; b: string; since: string }[] = [];
  private friendRequests: { requesterId: string; recipientId: string; requestedAt: string }[] = [];
  private library: LibraryEntry[] = [];
  private wishlist: WishlistItem[] = [];
  private watchEvents: WatchEvent[] = [];
  private activity: ActivityEvent[] = [];
  private parties: WatchParty[] = [];
  private sharedWatches: SharedWatch[] = [];
  private playlists: Playlist[] = [];
  private savedPlaylists: { userId: string; playlistId: string; savedAt: string }[] = [];
  private notifications = new Map<string, AppNotification[]>();
  private collectionChoices = new Map<string, CollectionChoice[]>();
  private preferences = new Map<string, UserPreferences>();
  private pairingCodes = new Map<string, { userId: string; expiresAt: Date }>();
  private devices: (ExtensionDevice & { userId: string; tokenHash: string })[] = [];
  private presence = new Map<string, Presence>();
  private rooms = new Map<string, PartyState>();
  private providerLinks = new Map<string, string>();
  private episodeLinks = new Map<string, { episodeNumber: number; externalId: string; idStep: number | null; linkType: "anchor" | "exact" }>();
  private seasonLinks = new Map<string, string>();
  /** Seeded presences that stay live without an extension sending heartbeats. */
  private demoLive = new Set<string>();
  private charts = new Map<string, { data: unknown; fetchedAt: Date }>();

  constructor(now: Date = new Date()) {
    for (const t of SEED_TITLES) this.titles.set(t.id, t);
    const seed = buildSeed(now);
    // Every demo account shares the demo password; hash it once.
    const demoHash = hashPasswordSync(DEMO_PASSWORD);
    for (const u of seed.users) {
      this.users.set(u.id, u);
      this.passwords.set(u.id, demoHash);
    }
    this.friendships = seed.friendships;
    this.library = seed.library;
    this.wishlist = seed.wishlist;
    this.watchEvents = seed.watchEvents;
    this.activity = seed.activity;
    this.notifications = seed.notifications;
    for (const p of seed.preferences) this.preferences.set(p.userId, p);
    // Demo: Luca is watching on Netflix right now, so "Guarda insieme" can be tried.
    this.presence.set("u_luca", {
      userId: "u_luca",
      providerId: "netflix",
      externalId: "80077368",
      titleId: "stranger-things",
      label: "Stranger Things",
      season: 4,
      episode: 7,
      url: "https://www.netflix.com/watch/80077368",
      partyUrl: null,
      guestIds: [],
      startedAt: new Date(now.getTime() - 25 * 60_000).toISOString(),
      updatedAt: now.toISOString(),
      pendingMinutes: 0,
    });
    this.demoLive.add("u_luca");
    // Demo: two playlists published in Community, so the page has something to save.
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
    this.playlists.push(
      { id: "pl_demo_adrenalina", ownerId: "u_luca", name: "Adrenalina pura", visibility: "friends", titleIds: ["mad-max-fury-road", "narcos", "the-boys", "dune-part-two", "the-batman", "peaky-blinders"], createdAt: daysAgo(9), publishedAt: daysAgo(8) },
      { id: "pl_demo_animazione", ownerId: "u_elena", name: "Notti d'animazione", visibility: "private", titleIds: ["spirited-away", "your-name", "frieren", "cowboy-bebop", "arcane"], createdAt: daysAgo(5), publishedAt: daysAgo(3) },
    );
    this.savedPlaylists.push({ userId: "u_sara", playlistId: "pl_demo_animazione", savedAt: daysAgo(2) });
    // Demo: Marco and Luca watch The Boys together, so "Serate insieme" on Home has something in it.
    const shared = this.library.find((e) => e.userId === "u_marco" && e.titleId === "the-boys");
    const theirs = this.library.find((e) => e.userId === "u_luca" && e.titleId === "the-boys");
    if (shared?.progress && theirs) {
      theirs.progress = { ...shared.progress };
      this.sharedWatches.push({ id: "sw_demo_the_boys", titleId: "the-boys", hostId: "u_luca", memberIds: ["u_luca", "u_marco"], createdAt: daysAgo(6), updatedBy: "u_luca", updatedAt: shared.progress.updatedAt });
    }
  }

  // Catalog -----------------------------------------------------------------

  async listTitles() {
    return [...this.titles.values()];
  }

  async findTitlesBySearchKey(key: string) {
    return key ? [...this.titles.values()].filter((t) => searchKey(t.title) === key) : [];
  }

  async getTitlesByIds(ids: readonly string[]) {
    return ids.map((id) => this.titles.get(id)).filter((t): t is Title => Boolean(t));
  }

  async getTitleSeasonDataByIds(ids: readonly string[]): Promise<TitleSeasonData[]> {
    return ids.flatMap<TitleSeasonData>((id) => {
      const title = this.titles.get(id);
      if (!title) return [];
      return title.type === "movie"
        ? [{ id: title.id, type: "movie" as const }]
        : [{ id: title.id, type: title.type, seasons: title.seasons }];
    });
  }

  async searchTitles(query: string, limit: number) {
    const q = searchKey(query);
    if (!q) return [];
    return [...this.titles.values()]
      .map((t) => ({ t, i: searchKey(t.title).indexOf(q) }))
      .filter((x) => x.i >= 0)
      .sort((x, y) => x.i - y.i || x.t.title.localeCompare(y.t.title))
      .slice(0, limit)
      .map((x) => x.t);
  }

  async upsertTitles(titles: readonly Title[]) {
    for (const t of titles) this.titles.set(t.id, t);
  }

  // Users -------------------------------------------------------------------

  async listUsers() {
    return [...this.users.values()];
  }

  async getUserById(id: string) {
    return this.users.get(id) ?? null;
  }

  async getUserByUsername(username: string) {
    const u = username.toLowerCase();
    return [...this.users.values()].find((x) => x.username === u) ?? null;
  }

  async getCredentialsByEmail(email: string) {
    const e = email.toLowerCase();
    const user = [...this.users.values()].find((x) => x.email === e);
    if (!user) return null;
    const passwordHash = this.passwords.get(user.id);
    return passwordHash ? { user, passwordHash } : null;
  }

  async getPasswordHash(userId: string) {
    return this.passwords.get(userId) ?? null;
  }

  async updatePassword(userId: string, passwordHash: string) {
    this.passwords.set(userId, passwordHash);
  }

  async createUser(input: { username: string; displayName: string; email: string | null; passwordHash: string | null }) {
    const user: User = {
      id: `u_${crypto.randomUUID()}`,
      username: input.username.toLowerCase(),
      displayName: input.displayName,
      email: input.email?.toLowerCase() ?? null,
      avatarUrl: null,
      bio: null,
      createdAt: new Date().toISOString(),
    };
    this.users.set(user.id, user);
    if (input.passwordHash) this.passwords.set(user.id, input.passwordHash);
    this.preferences.set(user.id, defaultPreferences(user.id));
    return user;
  }

  async completeRegistration(userId: string, input: { displayName: string; email: string; passwordHash: string }) {
    const user = this.users.get(userId);
    if (!user) throw new Error("User not found");
    const updated: User = { ...user, displayName: input.displayName, email: input.email.toLowerCase() };
    this.users.set(userId, updated);
    this.passwords.set(userId, input.passwordHash);
    return updated;
  }

  async searchUsers(query: string, limit: number) {
    const q = searchKey(query);
    if (!q) return [];
    return [...this.users.values()]
      .filter((u) => searchKey(u.displayName).includes(q) || u.username.includes(q))
      .slice(0, limit)
      .map(toPublic);
  }

  async getUserByEmail(email: string) {
    const e = email.toLowerCase();
    return [...this.users.values()].find((x) => x.email === e) ?? null;
  }

  async setUserEmail(userId: string, email: string) {
    const user = this.users.get(userId);
    if (!user) throw new Error("User not found");
    const updated: User = { ...user, email: email.toLowerCase() };
    this.users.set(userId, updated);
    return updated;
  }

  async getUserByOAuth(provider: OAuthProvider, providerUserId: string) {
    const userId = this.oauthAccounts.get(`${provider}:${providerUserId}`);
    return (userId && this.users.get(userId)) || null;
  }

  async linkOAuthAccount(userId: string, provider: OAuthProvider, providerUserId: string) {
    this.oauthAccounts.set(`${provider}:${providerUserId}`, userId);
  }

  async listOAuthProviders(userId: string) {
    return [...this.oauthAccounts].filter(([, id]) => id === userId).map(([key]) => key.split(":")[0] as OAuthProvider);
  }

  // Sessions ----------------------------------------------------------------

  async createSession(input: { tokenHash: string; userId: string; expiresAt: Date }) {
    this.sessions.set(input.tokenHash, { userId: input.userId, expiresAt: input.expiresAt });
  }

  async deleteUserSessions(userId: string, exceptTokenHash?: string) {
    for (const [hash, s] of this.sessions) if (s.userId === userId && hash !== exceptTokenHash) this.sessions.delete(hash);
  }

  async getSession(tokenHash: string) {
    return this.sessions.get(tokenHash) ?? null;
  }

  async deleteSession(tokenHash: string) {
    this.sessions.delete(tokenHash);
  }

  async createPasswordResetToken(input: { tokenHash: string; userId: string; expiresAt: Date }) {
    for (const [hash, token] of this.passwordResetTokens) if (token.userId === input.userId) this.passwordResetTokens.delete(hash);
    this.passwordResetTokens.set(input.tokenHash, { userId: input.userId, expiresAt: input.expiresAt });
  }

  async resetPasswordWithToken(tokenHash: string, passwordHash: string) {
    const token = this.passwordResetTokens.get(tokenHash);
    if (!token || token.expiresAt.getTime() <= Date.now()) {
      this.passwordResetTokens.delete(tokenHash);
      return false;
    }
    this.passwordResetTokens.delete(tokenHash);
    this.passwords.set(token.userId, passwordHash);
    for (const [hash, session] of this.sessions) if (session.userId === token.userId) this.sessions.delete(hash);
    for (const [hash, other] of this.passwordResetTokens) if (other.userId === token.userId) this.passwordResetTokens.delete(hash);
    return true;
  }

  // Library -----------------------------------------------------------------

  async listLibrary(userId: string) {
    return this.library.filter((e) => e.userId === userId);
  }

  async setLibraryStatus(userId: string, titleId: string, status: WatchStatus) {
    const entry = this.findEntry(userId, titleId);
    if (entry) {
      entry.status = status;
      if (status === "completed") entry.progress = null;
    } else {
      this.library.push({
        userId,
        titleId,
        status,
        addedAt: new Date().toISOString(),
        lastWatchedAt: null,
        rating: null,
        progress: null,
      });
    }
  }

  async markSeenThrough(userId: string, titleId: string, season: number) {
    const now = new Date().toISOString();
    const entry = this.findEntry(userId, titleId);
    if (entry) Object.assign(entry, { status: "completed", progress: null, seenThrough: season, lastWatchedAt: now });
    else this.library.push({ userId, titleId, status: "completed", addedAt: now, lastWatchedAt: now, rating: null, progress: null, seenThrough: season });
  }

  async markFinished(userId: string, titleId: string, seenThrough: number | null) {
    const now = new Date().toISOString();
    const entry = this.findEntry(userId, titleId);
    const set = { status: "completed" as const, progress: null, seenThrough, lastWatchedAt: now };
    if (entry) Object.assign(entry, set, { askRating: entry.rating === null });
    else this.library.push({ userId, titleId, addedAt: now, rating: null, askRating: true, ...set });
  }

  async removeFromLibrary(userId: string, titleId: string) {
    this.library = this.library.filter((e) => !(e.userId === userId && e.titleId === titleId));
  }

  async replaceTitle(oldId: string, next: Title) {
    this.titles.set(next.id, next);
    let moved = 0;
    let merged = 0;
    for (const e of [...this.library]) {
      if (e.titleId !== oldId) continue;
      const kept = this.library.find((o) => o.userId === e.userId && o.titleId === next.id);
      if (kept) {
        const oldProgressAt = Date.parse(e.progress?.updatedAt ?? e.lastWatchedAt ?? "");
        const keptProgressAt = Date.parse(kept.progress?.updatedAt ?? kept.lastWatchedAt ?? "");
        if (e.progress && (!kept.progress || oldProgressAt > keptProgressAt)) kept.progress = { ...e.progress, titleId: next.id };
        if (e.lastWatchedAt && (!kept.lastWatchedAt || Date.parse(e.lastWatchedAt) > Date.parse(kept.lastWatchedAt))) {
          kept.lastWatchedAt = e.lastWatchedAt;
          kept.status = e.status;
        }
        if (Date.parse(e.addedAt) < Date.parse(kept.addedAt)) kept.addedAt = e.addedAt;
        kept.rating ??= e.rating;
        kept.seenThrough = Math.max(kept.seenThrough ?? 0, e.seenThrough ?? 0) || null;
        kept.askRating = Boolean(kept.askRating || e.askRating);
        kept.partOverrides = { ...e.partOverrides, ...kept.partOverrides };
        if (kept.updates === "all" && e.updates !== "all") kept.updates = e.updates;
        this.library.splice(this.library.indexOf(e), 1);
        merged++;
      } else {
        e.titleId = next.id;
        if (e.progress) e.progress = { ...e.progress, titleId: next.id };
        moved++;
      }
    }
    for (const pl of this.playlists) pl.titleIds = [...new Set(pl.titleIds.map((t) => (t === oldId ? next.id : t)))];
    for (const g of this.sharedWatches) if (g.titleId === oldId) g.titleId = next.id;
    this.titles.delete(oldId);
    return { moved, merged };
  }

  async setPartOverride(userId: string, titleId: string, key: string, included: boolean | null) {
    const entry = this.library.find((e) => e.userId === userId && e.titleId === titleId);
    if (!entry) return;
    const next = { ...entry.partOverrides };
    if (included === null) delete next[key];
    else next[key] = included;
    entry.partOverrides = next;
  }

  async dismissRatingPrompt(userId: string, titleId: string) {
    const entry = this.findEntry(userId, titleId);
    if (entry) entry.askRating = false;
  }

  async setUpdates(userId: string, titleId: string, updates: TitleUpdates) {
    const entry = this.findEntry(userId, titleId);
    if (entry) entry.updates = updates;
  }

  async setRating(userId: string, titleId: string, value: RatingValue | null) {
    const entry = this.findEntry(userId, titleId);
    if (entry) {
      entry.rating = value;
      if (value !== null) entry.askRating = false;
    } else if (value !== null) {
      this.library.push({
        userId,
        titleId,
        status: "completed",
        addedAt: new Date().toISOString(),
        lastWatchedAt: new Date().toISOString(),
        rating: value,
        progress: null,
      });
    }
  }

  async saveProgress(userId: string, progress: WatchProgress) {
    const entry = this.findEntry(userId, progress.titleId);
    if (entry) {
      entry.progress = progress;
      entry.status = "watching";
      entry.lastWatchedAt = progress.updatedAt;
    } else {
      this.library.push({
        userId,
        titleId: progress.titleId,
        status: "watching",
        addedAt: progress.updatedAt,
        lastWatchedAt: progress.updatedAt,
        rating: null,
        progress,
      });
    }
  }

  async listWatchEvents(userId: string, since: Date) {
    const s = since.getTime();
    return this.watchEvents.filter((e) => e.userId === userId && Date.parse(e.watchedAt) >= s);
  }

  async addWatchEvent(event: WatchEvent) {
    this.watchEvents.push({ ...event });
  }

  async topWatched({ since, providerId, limit }: { since: Date; providerId?: ProviderId; limit: number }) {
    const byTitle = new Map<string, { users: Set<string>; minutes: number }>();
    for (const e of this.watchEvents) {
      if (Date.parse(e.watchedAt) < since.getTime() || (providerId && e.providerId !== providerId)) continue;
      if (!(await this.getPreferences(e.userId)).shareActivity) continue;
      const row = byTitle.get(e.titleId) ?? { users: new Set<string>(), minutes: 0 };
      row.users.add(e.userId);
      row.minutes += e.minutes;
      byTitle.set(e.titleId, row);
    }
    return [...byTitle.entries()]
      .map(([titleId, r]): ChartEntry => ({ titleId, viewers: r.users.size, minutes: r.minutes }))
      .sort((a, b) => b.viewers - a.viewers || b.minutes - a.minutes)
      .slice(0, limit);
  }

  async getChart(id: string) {
    return this.charts.get(id) ?? null;
  }

  async saveChart(id: string, data: unknown) {
    this.charts.set(id, { data, fetchedAt: new Date() });
  }

  // Wishlist ----------------------------------------------------------------

  async listWishlist(userId: string) {
    return this.wishlist.filter((w) => w.userId === userId).sort((a, b) => a.position - b.position);
  }

  async addToWishlist(userId: string, titleId: string, suggestedBy: string | null = null) {
    const mine = this.wishlist.filter((w) => w.userId === userId);
    if (mine.some((w) => w.titleId === titleId)) return;
    // New items go to the top, like a queue you just added to.
    for (const w of mine) w.position += 1;
    this.wishlist.push({ userId, titleId, addedAt: new Date().toISOString(), position: 0, suggestedBy });
  }

  async removeFromWishlist(userId: string, titleId: string) {
    this.wishlist = this.wishlist.filter((w) => !(w.userId === userId && w.titleId === titleId));
    this.wishlist
      .filter((w) => w.userId === userId)
      .sort((a, b) => a.position - b.position)
      .forEach((w, i) => (w.position = i));
  }

  async reorderWishlist(userId: string, orderedTitleIds: readonly string[]) {
    const index = new Map(orderedTitleIds.map((id, i) => [id, i]));
    for (const w of this.wishlist) {
      if (w.userId === userId && index.has(w.titleId)) w.position = index.get(w.titleId)!;
    }
  }

  // Social ------------------------------------------------------------------

  async listFriends(userId: string) {
    const friends: Friend[] = [];
    for (const f of this.friendships) {
      const otherId = f.a === userId ? f.b : f.b === userId ? f.a : null;
      const other = otherId ? this.users.get(otherId) : undefined;
      if (other) friends.push({ user: toPublic(other), since: f.since });
    }
    return friends;
  }

  async listFriendRequests(userId: string): Promise<FriendRequest[]> {
    return this.friendRequests
      .filter((request) => request.recipientId === userId)
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))
      .flatMap((request) => {
        const user = this.users.get(request.requesterId);
        return user ? [{ user: toPublic(user), requestedAt: request.requestedAt }] : [];
      });
  }

  async createFriendRequest(requesterId: string, recipientId: string): Promise<boolean> {
    if (requesterId === recipientId) return false;
    const alreadyFriends = this.friendships.some((f) => (f.a === requesterId && f.b === recipientId) || (f.a === recipientId && f.b === requesterId));
    if (alreadyFriends) return false;
    if (this.friendRequests.some((r) => r.requesterId === recipientId && r.recipientId === requesterId)) {
      throw new Error("An incoming friend request already exists");
    }
    if (this.friendRequests.some((r) => r.requesterId === requesterId && r.recipientId === recipientId)) return false;
    this.friendRequests.push({ requesterId, recipientId, requestedAt: new Date().toISOString() });
    return true;
  }

  async respondFriendRequest(recipientId: string, requesterId: string, accept: boolean): Promise<boolean> {
    const request = this.friendRequests.find((r) => r.requesterId === requesterId && r.recipientId === recipientId);
    if (!request) return false;
    if (accept) await this.addFriend(recipientId, requesterId);
    this.friendRequests = this.friendRequests.filter((r) => r !== request);
    return true;
  }

  async addFriend(userId: string, friendId: string) {
    if (userId === friendId) return;
    const exists = this.friendships.some((f) => (f.a === userId && f.b === friendId) || (f.a === friendId && f.b === userId));
    if (!exists) this.friendships.push({ a: userId, b: friendId, since: new Date().toISOString() });
  }

  async removeFriend(userId: string, friendId: string) {
    this.friendships = this.friendships.filter(
      (f) => !((f.a === userId && f.b === friendId) || (f.a === friendId && f.b === userId)),
    );
    this.friendRequests = this.friendRequests.filter(
      (request) => !((request.requesterId === userId && request.recipientId === friendId) || (request.requesterId === friendId && request.recipientId === userId)),
    );
  }

  async listActivity(userIds: readonly string[], limit: number) {
    const ids = new Set(userIds);
    return this.activity
      .filter((a) => ids.has(a.userId))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, limit);
  }

  async recordActivity(event: Omit<ActivityEvent, "id">) {
    this.activity.push({ ...event, id: `a_${crypto.randomUUID()}` });
  }

  // Playlists -------------------------------------------------------------------

  async listPlaylists(ownerId: string) {
    return this.playlists
      .filter((p) => p.ownerId === ownerId)
      .map((p) => ({ ...p, titleIds: [...p.titleIds] }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  async getPlaylist(id: string) {
    const p = this.playlists.find((x) => x.id === id);
    return p ? { ...p, titleIds: [...p.titleIds] } : null;
  }

  async listSharedPlaylists(ownerIds: readonly string[]) {
    return this.playlists.filter((p) => p.visibility !== "private" && ownerIds.includes(p.ownerId)).map((p) => ({ ...p, titleIds: [...p.titleIds] }));
  }

  async createPlaylist(ownerId: string, name: string, visibility: PlaylistVisibility) {
    const playlist: Playlist = { id: `pl_${crypto.randomUUID()}`, ownerId, name, visibility, titleIds: [], createdAt: new Date().toISOString(), publishedAt: null };
    this.playlists.push(playlist);
    return { ...playlist };
  }

  async updatePlaylist(ownerId: string, id: string, patch: { name?: string; visibility?: PlaylistVisibility; published?: boolean }) {
    const playlist = this.playlists.find((p) => p.id === id && p.ownerId === ownerId);
    if (!playlist) return false;
    const { published, ...rest } = patch;
    Object.assign(playlist, rest);
    if (published !== undefined) playlist.publishedAt = published ? (playlist.publishedAt ?? new Date().toISOString()) : null;
    return true;
  }

  async deletePlaylist(ownerId: string, id: string) {
    const before = this.playlists.length;
    this.playlists = this.playlists.filter((p) => !(p.id === id && p.ownerId === ownerId));
    this.savedPlaylists = this.savedPlaylists.filter((s) => this.playlists.some((p) => p.id === s.playlistId));
    return this.playlists.length < before;
  }

  async setPlaylistItem(ownerId: string, id: string, titleId: string, present: boolean) {
    const playlist = this.playlists.find((p) => p.id === id && p.ownerId === ownerId);
    if (!playlist) return false;
    const has = playlist.titleIds.includes(titleId);
    if (present && !has) playlist.titleIds.push(titleId);
    if (!present && has) playlist.titleIds = playlist.titleIds.filter((t) => t !== titleId);
    return true;
  }

  async listCommunityPlaylists(limit: number) {
    return this.playlists
      .filter((p) => p.publishedAt)
      .sort((a, b) => Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!))
      .slice(0, limit)
      .map((p) => ({ playlist: { ...p, titleIds: [...p.titleIds] }, saves: this.savedPlaylists.filter((s) => s.playlistId === p.id).length }));
  }

  async listSavedPlaylists(userId: string) {
    return this.savedPlaylists
      .filter((s) => s.userId === userId)
      .sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt))
      .flatMap((s) => {
        const p = this.playlists.find((x) => x.id === s.playlistId && x.publishedAt);
        return p ? [{ ...p, titleIds: [...p.titleIds] }] : [];
      });
  }

  async setPlaylistSaved(userId: string, playlistId: string, saved: boolean) {
    const has = this.savedPlaylists.some((s) => s.userId === userId && s.playlistId === playlistId);
    if (saved && !has) this.savedPlaylists.push({ userId, playlistId, savedAt: new Date().toISOString() });
    if (!saved) this.savedPlaylists = this.savedPlaylists.filter((s) => !(s.userId === userId && s.playlistId === playlistId));
  }

  // Serate insieme ----------------------------------------------------------

  async listSharedWatches(userId: string) {
    return this.sharedWatches
      .filter((g) => g.memberIds.includes(userId))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((g) => ({ ...g, memberIds: [...g.memberIds] }));
  }

  async getSharedWatch(id: string) {
    const g = this.sharedWatches.find((x) => x.id === id);
    return g ? { ...g, memberIds: [...g.memberIds] } : null;
  }

  async createSharedWatch(input: { titleId: string; hostId: string; memberIds: string[] }) {
    const group: SharedWatch = { ...input, memberIds: [...input.memberIds], id: `sw_${crypto.randomUUID()}`, createdAt: new Date().toISOString(), updatedBy: null, updatedAt: null };
    this.sharedWatches.push(group);
    return { ...group, memberIds: [...group.memberIds] };
  }

  async updateSharedWatch(id: string, patch: { memberIds?: string[]; hostId?: string; updatedBy?: string; updatedAt?: string }) {
    const g = this.sharedWatches.find((x) => x.id === id);
    if (g) Object.assign(g, patch, patch.memberIds ? { memberIds: [...patch.memberIds] } : {});
  }

  async deleteSharedWatch(id: string) {
    this.sharedWatches = this.sharedWatches.filter((g) => g.id !== id);
  }

  // Watch parties -----------------------------------------------------------

  async createWatchParty(input: Omit<WatchParty, "id" | "createdAt">) {
    const party: WatchParty = { ...input, participantIds: [...input.participantIds], pendingParticipantIds: [...(input.pendingParticipantIds ?? [])], id: `wp_${crypto.randomUUID()}`, createdAt: new Date().toISOString() };
    this.parties.push(party);
    return party;
  }

  async setWatchPartyPick(partyId: string, hostId: string, titleId: string) {
    const party = this.parties.find((p) => p.id === partyId && p.hostId === hostId);
    if (party) party.pickedTitleId = titleId;
  }

  async setWatchPartyStatus(partyId: string, status: WatchPartyStatus) {
    const party = this.parties.find((p) => p.id === partyId);
    if (party) party.status = status;
  }

  async updateWatchParty(partyId: string, patch: { participantIds?: string[]; pendingParticipantIds?: string[]; status?: WatchPartyStatus; scheduledFor?: string | null }) {
    const party = this.parties.find((p) => p.id === partyId);
    if (!party) return;
    if (patch.participantIds) party.participantIds = [...patch.participantIds];
    if (patch.pendingParticipantIds) party.pendingParticipantIds = [...patch.pendingParticipantIds];
    if (patch.status) party.status = patch.status;
    if (patch.scheduledFor !== undefined) party.scheduledFor = patch.scheduledFor;
  }

  async listWatchParties(userId: string, limit: number) {
    return this.parties
      .filter((p) => p.hostId === userId || p.participantIds.includes(userId) || (p.pendingParticipantIds ?? []).includes(userId))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  // Browser extension -------------------------------------------------------

  async createPairingCode(input: { codeHash: string; userId: string; expiresAt: Date }) {
    this.pairingCodes.set(input.codeHash, { userId: input.userId, expiresAt: input.expiresAt });
  }

  async consumePairingCode(codeHash: string) {
    const code = this.pairingCodes.get(codeHash);
    this.pairingCodes.delete(codeHash);
    return code && code.expiresAt.getTime() > Date.now() ? code.userId : null;
  }

  async createExtensionDevice(input: { id: string; userId: string; tokenHash: string; label: string }) {
    this.devices.push({ ...input, createdAt: new Date().toISOString(), lastUsedAt: null });
  }

  async useExtensionToken(tokenHash: string) {
    const device = this.devices.find((d) => d.tokenHash === tokenHash);
    if (!device) return null;
    device.lastUsedAt = new Date().toISOString();
    return { deviceId: device.id, userId: device.userId };
  }

  async listExtensionDevices(userId: string) {
    return this.devices
      .filter((d) => d.userId === userId)
      .map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, lastUsedAt }));
  }

  async deleteExtensionDevice(userId: string, deviceId: string) {
    this.devices = this.devices.filter((d) => !(d.userId === userId && d.id === deviceId));
  }

  async getPresence(userId: string) {
    const p = this.presence.get(userId);
    if (!p) return null;
    return this.demoLive.has(userId) ? { ...p, guestIds: [...p.guestIds], updatedAt: new Date().toISOString() } : { ...p, guestIds: [...p.guestIds] };
  }

  async listPresence(userIds: readonly string[]) {
    const found = await Promise.all(userIds.map((id) => this.getPresence(id)));
    return found.filter((p): p is Presence => Boolean(p));
  }

  async savePresence(presence: Presence) {
    this.presence.set(presence.userId, { ...presence, guestIds: [...presence.guestIds] });
  }

  async clearPresence(userId: string) {
    this.presence.delete(userId);
  }

  async getParty(hostId: string) {
    const p = this.rooms.get(hostId);
    return p ? structuredClone(p) : null;
  }

  async saveParty(hostId: string, party: PartyState | null) {
    if (party) this.rooms.set(hostId, structuredClone(party));
    else this.rooms.delete(hostId);
  }

  async findProviderLink(providerId: ProviderId, externalIds: readonly string[]) {
    for (const id of externalIds) {
      const titleId = this.providerLinks.get(`${providerId}:${id}`);
      if (titleId) return titleId;
    }
    return null;
  }

  async saveProviderLink(input: { providerId: ProviderId; externalId: string; titleId: string; userId: string }) {
    this.providerLinks.set(`${input.providerId}:${input.externalId}`, input.titleId);
  }

  async saveObservedSeasonLink(input: { providerId: ProviderId; titleId: string; seasonNumber: number; externalId: string }) {
    if (!Number.isSafeInteger(input.seasonNumber) || input.seasonNumber < 1 || !/^\d{1,12}$/.test(input.externalId)) return;
    this.seasonLinks.set(`${input.providerId}:${input.titleId}:${input.seasonNumber}`, input.externalId);
  }

  async resolveSeasonExternalId(input: { providerId: ProviderId; titleId: string; seasonNumber: number }) {
    if (!Number.isSafeInteger(input.seasonNumber) || input.seasonNumber < 1) return null;
    return this.seasonLinks.get(`${input.providerId}:${input.titleId}:${input.seasonNumber}`) ?? null;
  }

  async resolveEpisodeExternalId(input: { providerId: ProviderId; titleId: string; seasonNumber: number; episodeNumber: number }) {
    if (!Number.isSafeInteger(input.seasonNumber) || input.seasonNumber < 1 || !Number.isSafeInteger(input.episodeNumber) || input.episodeNumber < 1) return null;
    const prefix = `${input.providerId}:${input.titleId}:${input.seasonNumber}:`;
    const exact = this.episodeLinks.get(prefix + input.episodeNumber);
    if (exact?.linkType === "exact" || exact?.linkType === "anchor") return exact.externalId;
    const anchor = [...this.episodeLinks.entries()].find(([key, row]) => key.startsWith(prefix) && row.linkType === "anchor");
    const step = anchor?.[1].idStep;
    if (!anchor || !Number.isSafeInteger(step) || (step ?? 0) <= 0 || !/^\d+$/.test(anchor[1].externalId)) return null;
    const id = Number(anchor[1].externalId) + (input.episodeNumber - anchor[1].episodeNumber) * step!;
    return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  }

  async resolveEpisodeCoordinate(input: { providerId: ProviderId; titleId: string; externalId: string }) {
    if (!/^\d{1,12}$/.test(input.externalId)) return null;
    const prefix = `${input.providerId}:${input.titleId}:`;
    const rows = [...this.episodeLinks.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, row]) => ({ seasonNumber: Number(key.slice(prefix.length).split(":")[0]), ...row }));
    const exact = rows.find((row) => row.externalId === input.externalId);
    if (exact) return { seasonNumber: exact.seasonNumber, episodeNumber: exact.episodeNumber };
    const targetId = Number(input.externalId);
    for (const anchor of rows.filter((row) => row.linkType === "anchor" && Number.isSafeInteger(row.idStep) && (row.idStep ?? 0) > 0 && /^\d+$/.test(row.externalId))) {
      const delta = targetId - Number(anchor.externalId);
      if (delta % anchor.idStep! !== 0) continue;
      const episodeNumber = anchor.episodeNumber + delta / anchor.idStep!;
      if (Number.isSafeInteger(episodeNumber) && episodeNumber > 0) {
        return { seasonNumber: anchor.seasonNumber, episodeNumber };
      }
    }
    return null;
  }

  async saveObservedEpisodeLink(input: { providerId: ProviderId; titleId: string; seasonNumber: number; episodeNumber: number; externalId: string }) {
    if (!Number.isSafeInteger(input.seasonNumber) || input.seasonNumber < 1 ||
      !Number.isSafeInteger(input.episodeNumber) || input.episodeNumber < 1 ||
      !/^\d{1,12}$/.test(input.externalId)) return;
    const key = (episode: number) => `${input.providerId}:${input.titleId}:${input.seasonNumber}:${episode}`;
    const anchorKey = `${input.providerId}:${input.titleId}:${input.seasonNumber}`;
    const anchor = [...this.episodeLinks.entries()].find(([k, v]) => k.startsWith(anchorKey + ":") && v.linkType === "anchor");
    if (!anchor) {
      this.episodeLinks.set(key(input.episodeNumber), { episodeNumber: input.episodeNumber, externalId: input.externalId, idStep: null, linkType: "anchor" });
      return;
    }
    const [anchorRowKey, row] = anchor;
    const anchorId = Number(row.externalId);
    const observedId = Number(input.externalId);
    if (row.episodeNumber === input.episodeNumber) {
      const preservesStep = Number.isSafeInteger(row.idStep) && (row.idStep ?? 0) > 0 &&
        Number.isSafeInteger(anchorId) && observedId === anchorId;
      this.episodeLinks.set(anchorRowKey, { ...row, externalId: input.externalId, idStep: preservesStep ? row.idStep : null });
      return;
    }
    if (Number.isSafeInteger(row.idStep) && (row.idStep ?? 0) > 0 && Number.isSafeInteger(anchorId)) {
      if (observedId !== anchorId + row.idStep! * (input.episodeNumber - row.episodeNumber)) {
        this.episodeLinks.set(anchorRowKey, { ...row, idStep: null });
      }
    } else if (Math.abs(input.episodeNumber - row.episodeNumber) === 1 &&
      Number.isSafeInteger(anchorId) && Number.isSafeInteger(observedId)) {
      const step = (observedId - anchorId) / (input.episodeNumber - row.episodeNumber);
      if (Number.isSafeInteger(step) && step > 0) this.episodeLinks.set(anchorRowKey, { ...row, idStep: step });
    }
    this.episodeLinks.set(key(input.episodeNumber), {
      episodeNumber: input.episodeNumber, externalId: input.externalId, idStep: null, linkType: "exact",
    });
  }

  // Sagas -------------------------------------------------------------------

  async listCollectionChoices(userId: string) {
    return (this.collectionChoices.get(userId) ?? []).map((c) => ({ ...c, order: [...c.order], excluded: [...c.excluded] }));
  }

  async saveCollectionChoice(userId: string, choice: CollectionChoice) {
    const others = (this.collectionChoices.get(userId) ?? []).filter((c) => c.collectionId !== choice.collectionId);
    const keep = choice.order.length > 0 || choice.excluded.length > 0;
    this.collectionChoices.set(userId, keep ? [...others, { collectionId: choice.collectionId, order: [...choice.order], excluded: [...choice.excluded] }] : others);
  }

  // Notifications & preferences --------------------------------------------

  async listNotifications(userId: string) {
    return this.notifications.get(userId) ?? [];
  }

  async createNotification(input: Omit<AppNotification, "id" | "read"> & { userId: string }) {
    const { userId, ...rest } = input;
    const list = this.notifications.get(userId) ?? [];
    list.unshift({ ...rest, id: `n_${crypto.randomUUID()}`, read: false });
    this.notifications.set(userId, list);
  }

  async markNotificationsRead(userId: string) {
    for (const n of this.notifications.get(userId) ?? []) n.read = true;
  }

  async getPreferences(userId: string) {
    let prefs = this.preferences.get(userId);
    if (!prefs) {
      prefs = defaultPreferences(userId);
      this.preferences.set(userId, prefs);
    }
    return prefs;
  }

  async updatePreferences(userId: string, patch: Partial<Omit<UserPreferences, "userId">>) {
    const next = { ...(await this.getPreferences(userId)), ...patch };
    this.preferences.set(userId, next);
    return next;
  }

  async updateProfile(userId: string, patch: { displayName?: string; bio?: string | null }) {
    const user = this.users.get(userId);
    if (!user) throw new Error("User not found");
    const next = { ...user, ...patch };
    this.users.set(userId, next);
    return next;
  }

  private findEntry(userId: string, titleId: string) {
    return this.library.find((e) => e.userId === userId && e.titleId === titleId);
  }
}

export function defaultPreferences(userId: string): UserPreferences {
  return {
    userId,
    profileVisibility: "friends",
    shareActivity: true,
    liveVisible: true,
    podium: [],
    podiums: {},
    notifyFriendActivity: true,
    notifyWatchParty: true,
    notifySuggestions: true,
    reduceMotion: false,
    subscriptions: [],
    homeCategory: "series",
    homeBackgrounds: {},
    providerConsent: {},
  };
}

function toPublic(u: User): PublicUser {
  return { id: u.id, username: u.username, displayName: u.displayName, avatarUrl: u.avatarUrl, bio: u.bio };
}
