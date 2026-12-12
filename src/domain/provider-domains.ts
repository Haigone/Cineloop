/** Canonical domains for external streaming providers. Update here when a provider changes TLD. */
export const ANIMEUNITY_DOMAIN = "animeunity.cv";
export const ANIMEUNITY_ORIGIN = `https://www.${ANIMEUNITY_DOMAIN}`;

/** Current and previous AnimeUnity domains; accept only these exact roots and subdomains. */
export function isAnimeUnityHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ["animeunity.cv", "animeunity.co"].some((domain) => host === domain || host.endsWith(`.${domain}`));
}
