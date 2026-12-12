/**
 * Interruttore del "guarda insieme" (stanza sincronizzata dell'estensione).
 * Spento di default per risparmiare network transfer sul DB (riattivare con
 * `WATCH_TOGETHER_ENABLED=1` nell'ambiente, nessun'altra modifica al codice).
 * Serate insieme, progresso condiviso, sync e heartbeat NON dipendono da questo.
 */
export function watchTogetherEnabled(): boolean {
  return process.env.WATCH_TOGETHER_ENABLED === "1";
}

export const WATCH_TOGETHER_OFF_MESSAGE = "Guarda insieme è temporaneamente non disponibile.";
