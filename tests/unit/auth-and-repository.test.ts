import { describe, expect, it } from "vitest";
import { hashPassword, hashPasswordSync, verifyPassword } from "@/server/auth/password";
import { MemoryRepository } from "@/server/data/memory-repository";
import { DEMO_EMAIL } from "@/server/data/seed/people";
import { isGuest } from "@/domain/types";

describe("password hashing", () => {
  it("verifies the right password and rejects others", async () => {
    const hash = await hashPassword("una password lunga");
    expect(hash).not.toContain("una password lunga");
    expect(await verifyPassword("una password lunga", hash)).toBe(true);
    expect(await verifyPassword("una password lunghe", hash)).toBe(false);
  });

  it("salts every hash", async () => {
    expect(await hashPassword("same-password")).not.toBe(await hashPassword("same-password"));
    expect(await verifyPassword("same-password", hashPasswordSync("same-password"))).toBe(true);
  });

  it("rejects malformed stored values instead of throwing", async () => {
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
  });
});

describe("MemoryRepository", () => {
  it("seeds a demo account that can sign in", async () => {
    const repo = new MemoryRepository();
    const creds = await repo.getCredentialsByEmail(DEMO_EMAIL.toUpperCase());
    expect(creds?.user.username).toBe("marco");
  });

  it("loads only the title metadata needed for reviewed episode schedules", async () => {
    const repo = new MemoryRepository();
    const titles = await repo.listTitles();
    const series = titles.find((title) => title.type !== "movie")!;
    const movie = titles.find((title) => title.type === "movie")!;
    expect(await repo.getTitleSeasonDataByIds([series.id, movie.id, "missing"])).toEqual([
      { id: series.id, type: series.type, seasons: series.seasons },
      { id: movie.id, type: "movie" },
    ]);
  });

  it("adds wishlist items on top and keeps positions contiguous", async () => {
    const repo = new MemoryRepository();
    const before = await repo.listWishlist("u_marco");
    const fresh = (await repo.listTitles()).find((t) => !before.some((w) => w.titleId === t.id))!;
    await repo.addToWishlist("u_marco", fresh.id);
    await repo.addToWishlist("u_marco", fresh.id);
    let list = await repo.listWishlist("u_marco");
    expect(list[0]!.titleId).toBe(fresh.id);
    expect(list).toHaveLength(before.length + 1);
    await repo.removeFromWishlist("u_marco", before[0]!.titleId);
    list = await repo.listWishlist("u_marco");
    expect(list.map((w) => w.position)).toEqual(list.map((_, i) => i));
  });

  it("turns a username-only guest into a registered account without losing it", async () => {
    const repo = new MemoryRepository();
    const guest = await repo.createUser({ username: "Ospite", displayName: "ospite", email: null, passwordHash: null });
    expect(isGuest(guest)).toBe(true);
    expect(await repo.getPasswordHash(guest.id)).toBeNull();
    const done = await repo.completeRegistration(guest.id, { displayName: "Ospite Vero", email: "O@x.it", passwordHash: "h" });
    expect(done).toMatchObject({ id: guest.id, username: "ospite", displayName: "Ospite Vero", email: "o@x.it" });
    expect(isGuest(done)).toBe(false);
    expect((await repo.getCredentialsByEmail("o@x.it"))?.user.id).toBe(guest.id);
  });

  it("consumes a password reset token once, changes the password, and revokes sessions", async () => {
    const repo = new MemoryRepository();
    const user = await repo.createUser({ username: "recover", displayName: "Recover", email: "recover@example.com", passwordHash: "old-hash" });
    await repo.createSession({ tokenHash: "active-session", userId: user.id, expiresAt: new Date(Date.now() + 60_000) });
    await repo.createPasswordResetToken({ tokenHash: "reset-token-hash", userId: user.id, expiresAt: new Date(Date.now() + 60_000) });

    expect(await repo.resetPasswordWithToken("reset-token-hash", "new-hash")).toBe(true);
    expect(await repo.getPasswordHash(user.id)).toBe("new-hash");
    expect(await repo.getSession("active-session")).toBeNull();
    expect(await repo.resetPasswordWithToken("reset-token-hash", "another-hash")).toBe(false);
  });

  it("rejects expired password reset tokens", async () => {
    const repo = new MemoryRepository();
    const user = await repo.createUser({ username: "expired", displayName: "Expired", email: "expired@example.com", passwordHash: "old-hash" });
    await repo.createPasswordResetToken({ tokenHash: "expired-token", userId: user.id, expiresAt: new Date(Date.now() - 1) });

    expect(await repo.resetPasswordWithToken("expired-token", "new-hash")).toBe(false);
    expect(await repo.getPasswordHash(user.id)).toBe("old-hash");
  });

  it("keeps friendships symmetric", async () => {
    const repo = new MemoryRepository();
    const user = await repo.createUser({ username: "nuovo", displayName: "Nuovo", email: "n@x.it", passwordHash: "h" });
    await repo.addFriend(user.id, "u_marco");
    await repo.addFriend("u_marco", user.id);
    expect((await repo.listFriends(user.id)).map((f) => f.user.id)).toEqual(["u_marco"]);
    expect((await repo.listFriends("u_marco")).some((f) => f.user.id === user.id)).toBe(true);
    await repo.removeFriend("u_marco", user.id);
    expect(await repo.listFriends(user.id)).toEqual([]);
  });

  it("revokes other sessions but keeps the current one", async () => {
    const repo = new MemoryRepository();
    const expiresAt = new Date(Date.now() + 60_000);
    await repo.createSession({ tokenHash: "keep", userId: "u_marco", expiresAt });
    await repo.createSession({ tokenHash: "drop", userId: "u_marco", expiresAt });
    await repo.createSession({ tokenHash: "other", userId: "u_giulia", expiresAt });
    await repo.deleteUserSessions("u_marco", "keep");
    expect(await repo.getSession("keep")).not.toBeNull();
    expect(await repo.getSession("drop")).toBeNull();
    expect(await repo.getSession("other")).not.toBeNull();
  });
});
