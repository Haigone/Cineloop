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
  SeasonSummary,
  User,
  UserPreferences,
  WatchEvent,
  WatchParty,
  WatchPartyStatus,
  WatchProgress,
  WatchStatus,
  WishlistItem,
} from "@/domain/types";

/**
 * Persistence contract. Two implementations exist: an in-memory store seeded
 * with demo data (no setup needed) and a Drizzle/PostgreSQL store. Services
 * depend on this interface only, so swapping storage never touches the UI.
 *
 * Methods are plain data access; business rules live in `src/domain`.
 */
export type TitleSeasonData =
  | { id: string; type: "movie" }
  | { id: string; type: "series" | "anime"; seasons: SeasonSummary[] };

export interface Repository {
  readonly kind: "memory" | "postgres";

  // Catalog cache
  listTitles(): Promise<Title[]>;
  getTitlesByIds(ids: readonly string[]): Promise<Title[]>;
  /** Minimal local metadata needed to merge reviewed episode schedules into the public catalog. */
  getTitleSeasonDataByIds(ids: readonly string[]): Promise<TitleSeasonData[]>;
  /** Titles whose search key (`searchKey(title)`) is exactly `key`. */
  findTitlesBySearchKey(key: string): Promise<Title[]>;
  searchTitles(query: string, limit: number): Promise<Title[]>;
  /**
   * Replace a catalog title by another everywhere it is used (libraries, wishlists, activity,
   * links, films made from it). Where a user already has the new one, theirs is kept.
   * Returns how many users' entries moved and how many were merged into an existing one.
   */
  replaceTitle(oldId: string, next: Title): Promise<{ moved: number; merged: number }>;
  /** Insert or refresh titles fetched from a CatalogService. */
  upsertTitles(titles: readonly Title[]): Promise<void>;

  // Users & credentials
  listUsers(): Promise<User[]>;
  getUserById(id: string): Promise<User | null>;
  getUserByUsername(username: string): Promise<User | null>;
  getCredentialsByEmail(email: string): Promise<{ user: User; passwordHash: string } | null>;
  getPasswordHash(userId: string): Promise<string | null>;
  updatePassword(userId: string, passwordHash: string): Promise<void>;
  /** `email` and `passwordHash` are null for a guest account (username only). */
  createUser(input: { username: string; displayName: string; email: string | null; passwordHash: string | null }): Promise<User>;
  /** Turns a guest into a registered account, keeping everything it saved. */
  completeRegistration(userId: string, input: { displayName: string; email: string; passwordHash: string }): Promise<User>;
  searchUsers(query: string, limit: number): Promise<PublicUser[]>;
  /** Any account with this email, with or without a password. */
  getUserByEmail(email: string): Promise<User | null>;
  /** Gives a guest the email of the Google or Discord account it signed in with, so it stops being a guest. */
  setUserEmail(userId: string, email: string): Promise<User>;

  // Google / Discord sign-in
  getUserByOAuth(provider: OAuthProvider, providerUserId: string): Promise<User | null>;
  linkOAuthAccount(userId: string, provider: OAuthProvider, providerUserId: string): Promise<void>;
  listOAuthProviders(userId: string): Promise<OAuthProvider[]>;

  // Sessions (token is stored hashed)
  createSession(input: { tokenHash: string; userId: string; expiresAt: Date }): Promise<void>;
  getSession(tokenHash: string): Promise<{ userId: string; expiresAt: Date } | null>;
  deleteSession(tokenHash: string): Promise<void>;
  /** Signs the user out everywhere except, optionally, the session doing the change. */
  deleteUserSessions(userId: string, exceptTokenHash?: string): Promise<void>;
  /** Stores a one-time password reset token hash. */
  createPasswordResetToken(input: { tokenHash: string; userId: string; expiresAt: Date }): Promise<void>;
  /** Atomically consumes a valid token, changes the password, and revokes every session. */
  resetPasswordWithToken(tokenHash: string, passwordHash: string): Promise<boolean>;

  // Library & progress
  listLibrary(userId: string): Promise<LibraryEntry[]>;
  setLibraryStatus(userId: string, titleId: string, status: WatchStatus): Promise<void>;
  /** Takes a title out of the library, with its progress and rating. */
  removeFromLibrary(userId: string, titleId: string): Promise<void>;
  /** Marks a series as seen up to the end of a season (status "completed", no progress). */
  markSeenThrough(userId: string, titleId: string, season: number): Promise<void>;
  /** Watched to the end: seen, up to `seenThrough` for a series, and a rating to ask for if there is none. */
  markFinished(userId: string, titleId: string, seenThrough: number | null): Promise<void>;
  /** Stops asking for a rating ("Non ora"). */
  dismissRatingPrompt(userId: string, titleId: string): Promise<void>;
  /** Includes or leaves out one part of an anime franchise (or "filler"); null goes back to the default. Needs a library entry. */
  setPartOverride(userId: string, titleId: string, key: string, included: boolean | null): Promise<void>;
  /** What the user still wants to hear about a series (Novità, release-day notification). Needs a library entry. */
  setUpdates(userId: string, titleId: string, updates: TitleUpdates): Promise<void>;
  setRating(userId: string, titleId: string, value: RatingValue | null): Promise<void>;
  saveProgress(userId: string, progress: WatchProgress): Promise<void>;
  listWatchEvents(userId: string, since: Date): Promise<WatchEvent[]>;
  addWatchEvent(event: WatchEvent): Promise<void>;
  /** Titles watched by the most people since a date, among users who share their activity. */
  topWatched(input: { since: Date; providerId?: ProviderId; limit: number }): Promise<ChartEntry[]>;
  /** A cached external chart and when it was fetched. */
  getChart(id: string): Promise<{ data: unknown; fetchedAt: Date } | null>;
  saveChart(id: string, data: unknown): Promise<void>;

  // Wishlist
  listWishlist(userId: string): Promise<WishlistItem[]>;
  addToWishlist(userId: string, titleId: string, suggestedBy?: string | null): Promise<void>;
  removeFromWishlist(userId: string, titleId: string): Promise<void>;
  reorderWishlist(userId: string, orderedTitleIds: readonly string[]): Promise<void>;

  // Social
  listFriends(userId: string): Promise<Friend[]>;
  listFriendRequests(userId: string): Promise<FriendRequest[]>;
  createFriendRequest(requesterId: string, recipientId: string): Promise<boolean>;
  respondFriendRequest(recipientId: string, requesterId: string, accept: boolean): Promise<boolean>;
  addFriend(userId: string, friendId: string): Promise<void>;
  removeFriend(userId: string, friendId: string): Promise<void>;
  listActivity(userIds: readonly string[], limit: number): Promise<ActivityEvent[]>;
  recordActivity(event: Omit<ActivityEvent, "id">): Promise<void>;

  // Watch parties
  // Playlists
  /** The owner's playlists, newest first. */
  listPlaylists(ownerId: string): Promise<Playlist[]>;
  /** One playlist by id, whoever owns it; null when there is none. Callers check who may see it. */
  getPlaylist(id: string): Promise<Playlist | null>;
  /** Playlists the owners share with friends ("friends" and "collaborative"). */
  listSharedPlaylists(ownerIds: readonly string[]): Promise<Playlist[]>;
  createPlaylist(ownerId: string, name: string, visibility: PlaylistVisibility): Promise<Playlist>;
  /** Only the owner's own playlist changes; false when it is not theirs. */
  updatePlaylist(ownerId: string, id: string, patch: { name?: string; visibility?: PlaylistVisibility; published?: boolean }): Promise<boolean>;
  deletePlaylist(ownerId: string, id: string): Promise<boolean>;
  setPlaylistItem(ownerId: string, id: string, titleId: string, present: boolean): Promise<boolean>;
  /** Playlists published in Community, most recently published first, with how many people saved each. */
  listCommunityPlaylists(limit: number): Promise<{ playlist: Playlist; saves: number }[]>;
  /** Community playlists the user saved that are still published, most recently saved first. */
  listSavedPlaylists(userId: string): Promise<Playlist[]>;
  setPlaylistSaved(userId: string, playlistId: string, saved: boolean): Promise<void>;

  createWatchParty(party: Omit<WatchParty, "id" | "createdAt">): Promise<WatchParty>;
  setWatchPartyPick(partyId: string, hostId: string, titleId: string): Promise<void>;
  listWatchParties(userId: string, limit: number): Promise<WatchParty[]>;
  setWatchPartyStatus(partyId: string, status: WatchPartyStatus): Promise<void>;
  /** Changes who is in a night that has not started yet, and when it starts. */
  updateWatchParty(partyId: string, patch: { participantIds?: string[]; pendingParticipantIds?: string[]; status?: WatchPartyStatus; scheduledFor?: string | null }): Promise<void>;

  // Serate insieme: shared progress on a series or anime
  /** The groups the user is in, newest first. */
  listSharedWatches(userId: string): Promise<SharedWatch[]>;
  getSharedWatch(id: string): Promise<SharedWatch | null>;
  createSharedWatch(input: { titleId: string; hostId: string; memberIds: string[] }): Promise<SharedWatch>;
  updateSharedWatch(id: string, patch: { memberIds?: string[]; hostId?: string; updatedBy?: string; updatedAt?: string }): Promise<void>;
  deleteSharedWatch(id: string): Promise<void>;

  // Browser extension: pairing, devices, live presence
  /** One-time pairing code, stored hashed, valid until `expiresAt`. */
  createPairingCode(input: { codeHash: string; userId: string; expiresAt: Date }): Promise<void>;
  /** Returns the owner and deletes the code, or null when unknown or expired. */
  consumePairingCode(codeHash: string): Promise<string | null>;
  createExtensionDevice(input: { id: string; userId: string; tokenHash: string; label: string }): Promise<void>;
  /** Resolves a device token and records that it was used. */
  useExtensionToken(tokenHash: string): Promise<{ deviceId: string; userId: string } | null>;
  listExtensionDevices(userId: string): Promise<ExtensionDevice[]>;
  deleteExtensionDevice(userId: string, deviceId: string): Promise<void>;
  getPresence(userId: string): Promise<Presence | null>;
  listPresence(userIds: readonly string[]): Promise<Presence[]>;
  savePresence(presence: Presence): Promise<void>;
  clearPresence(userId: string): Promise<void>;
  /** The watch-together room hosted by this user, if any. */
  getParty(hostId: string): Promise<PartyState | null>;
  saveParty(hostId: string, party: PartyState | null): Promise<void>;
  /** Catalog title a provider id was matched to, trying ids in order. */
  findProviderLink(providerId: ProviderId, externalIds: readonly string[]): Promise<string | null>;
  saveProviderLink(input: { providerId: ProviderId; externalId: string; titleId: string; userId: string }): Promise<void>;
  saveObservedSeasonLink(input: { providerId: ProviderId; titleId: string; seasonNumber: number; externalId: string }): Promise<void>;
  resolveSeasonExternalId(input: { providerId: ProviderId; titleId: string; seasonNumber: number }): Promise<string | null>;
  /** Learn a verified episode reference; only enable ID arithmetic after adjacent episodes confirm it. */
  saveObservedEpisodeLink(input: { providerId: ProviderId; titleId: string; seasonNumber: number; episodeNumber: number; externalId: string }): Promise<void>;
  /** Resolve an exact episode ID or infer only from a verified anchor in the same season. */
  resolveEpisodeExternalId(input: { providerId: ProviderId; titleId: string; seasonNumber: number; episodeNumber: number }): Promise<string | null>;
  /** Resolve a provider episode ID back to its local season/episode using exact links or a verified +1 anchor. */
  resolveEpisodeCoordinate(input: { providerId: ProviderId; titleId: string; externalId: string }): Promise<{ seasonNumber: number; episodeNumber: number } | null>;

  // Sagas: each user's watching order and the films they leave out
  listCollectionChoices(userId: string): Promise<CollectionChoice[]>;
  /** Saves the user's choice for a saga; an empty order with nothing left out goes back to the default. */
  saveCollectionChoice(userId: string, choice: CollectionChoice): Promise<void>;

  // Notifications & preferences
  listNotifications(userId: string): Promise<AppNotification[]>;
  createNotification(notification: Omit<AppNotification, "id" | "read"> & { userId: string }): Promise<void>;
  markNotificationsRead(userId: string): Promise<void>;
  getPreferences(userId: string): Promise<UserPreferences>;
  updatePreferences(userId: string, patch: Partial<Omit<UserPreferences, "userId">>): Promise<UserPreferences>;
  updateProfile(userId: string, patch: { displayName?: string; bio?: string | null }): Promise<User>;
}
