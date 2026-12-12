/**
 * Ripristino accesso a un account: verifica l'identità, controlla i dati collegati
 * e (solo con --apply) reimposta la password revocando le vecchie sessioni.
 *
 * Uso (PowerShell, dalla cartella del progetto):
 *   $env:DATABASE_URL = "postgres://…"            # connessione Neon (non finisce in nessun file)
 *   $env:RESTORE_PASSWORD = "la nuova password"   # solo in questo terminale
 *   npx tsx scripts/restore-account.ts --username supernigga --id u_xxx            # solo verifica
 *   npx tsx scripts/restore-account.ts --username supernigga --id u_xxx --apply    # scrive
 *
 * Scrive solo users.password_hash e cancella le righe di sessions di quell'utente.
 * Prima di scrivere salva un backup (backup-<id>-<data>.json) con la riga utente
 * e l'hash precedente; la password in chiaro non viene mai stampata né salvata.
 */
import { writeFileSync } from "node:fs";
import { hashPassword, verifyPassword } from "@/server/auth/password";
import { connect } from "@/server/data/postgres/connection";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const url = process.env.DATABASE_URL;
const username = arg("username");
const expectedId = arg("id");
const apply = process.argv.includes("--apply");
if (!url || !username || !expectedId) {
  console.error("Servono DATABASE_URL, --username e --id.");
  process.exit(1);
}

const sql = connect(url, 1);

async function counts(userId: string) {
  const [row] = await sql<Record<string, string>[]>`
    select
      (select count(*) from library_entries where user_id = ${userId}) as library,
      (select count(*) from wishlist_items where user_id = ${userId}) as wishlist,
      (select count(*) from friendships where user_a = ${userId} or user_b = ${userId}) as friendships,
      (select count(*) from watch_parties where host_id = ${userId} or ${userId} = any(participant_ids)) as serate_party,
      (select count(*) from shared_watches where host_id = ${userId} or ${userId} = any(member_ids)) as serate_condivise,
      (select count(*) from playlists where owner_id = ${userId}) as playlists,
      (select count(*) from oauth_accounts where user_id = ${userId}) as oauth,
      (select count(*) from sessions where user_id = ${userId}) as sessioni`;
  return row;
}

async function main() {
  const users = await sql`select id, username, email, password_hash, created_at from users where username = ${username!}`;
  if (users.length !== 1) throw new Error(`Utente "${username}" non trovato (${users.length} risultati). Mi fermo.`);
  const user = users[0];
  if (user.id !== expectedId) throw new Error(`ID diverso da quello atteso (trovato ${user.id}). Mi fermo, non scrivo nulla.`);

  const kind = user.password_hash ? "con password" : "SENZA password (ospite/OAuth)";
  console.log(`OK identità: ${user.username} = ${user.id}, email ${user.email ? "presente" : "assente"}, account ${kind}.`);
  const before = await counts(user.id);
  console.log("Dati collegati (prima):", before);

  if (!apply) {
    console.log("Verifica completata. Nessuna scrittura (manca --apply).");
    return;
  }
  const password = process.env.RESTORE_PASSWORD;
  if (!password || password.length < 8) throw new Error("RESTORE_PASSWORD mancante o troppo corta.");

  const backupFile = `backup-${user.id}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(backupFile, JSON.stringify({ user, countsBefore: before }, null, 2), { mode: 0o600 });
  console.log(`Backup della riga utente salvato in ${backupFile} (contiene il vecchio hash: non committarlo).`);

  const newHash = await hashPassword(password);
  await sql.begin(async (tx) => {
    await tx`update users set password_hash = ${newHash} where id = ${user.id}`;
    await tx`delete from sessions where user_id = ${user.id}`;
  });

  const after = await counts(user.id);
  const [fresh] = await sql`select username, email, password_hash from users where id = ${user.id}`;
  const unchanged = Object.keys(before).every((k) => k === "sessioni" || before[k] === after[k]);
  console.log("Dati collegati (dopo):", after);
  console.log(unchanged ? "OK: nessun dato collegato è cambiato." : "ATTENZIONE: i conteggi differiscono!");
  console.log("Username invariato:", fresh.username === user.username, "· email invariata:", fresh.email === user.email);
  console.log("Login con la nuova password verificabile:", await verifyPassword(password, fresh.password_hash));
}

main()
  .catch((err) => {
    console.error(String(err instanceof Error ? err.message : err));
    process.exitCode = 1;
  })
  .finally(() => sql.end());
