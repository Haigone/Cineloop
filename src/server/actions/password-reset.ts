"use server";

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { hashPassword } from "@/server/auth/password";
import { sendPasswordResetEmail } from "@/server/auth/password-reset-email";
import { getRepository } from "@/server/data";

export interface PasswordResetState {
  ok?: boolean;
  message?: string;
  error?: string;
  fieldErrors?: Record<string, string>;
}

const emailSchema = z.string().trim().toLowerCase().email("Inserisci un indirizzo email valido.").max(254);

export async function requestPasswordReset(_prev: PasswordResetState, formData: FormData): Promise<PasswordResetState> {
  const parsed = emailSchema.safeParse(formData.get("email"));
  if (!parsed.success) return { fieldErrors: { email: "Inserisci un indirizzo email valido." } };

  try {
    const user = await getRepository().getUserByEmail(parsed.data);
    // Always return the same response, whether or not the account exists.
    if (user?.email) {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      await getRepository().createPasswordResetToken({
        tokenHash,
        userId: user.id,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });
      try {
        await sendPasswordResetEmail({ to: user.email, token });
      } catch (error) {
        console.error("Password reset email could not be sent", error);
      }
    }
  } catch (error) {
    console.error("Password reset request failed", error);
  }

  return {
    ok: true,
    message: "Se l’indirizzo è associato a un account CineLoop, riceverai un link per reimpostare la password. Controlla anche lo spam.",
  };
}

const resetSchema = z.object({
  token: z.string().min(32).max(128),
  password: z.string().min(10, "Usa almeno 10 caratteri.").max(128, "Massimo 128 caratteri."),
  confirm: z.string(),
}).refine((value) => value.password === value.confirm, {
  path: ["confirm"],
  message: "Le due password non coincidono.",
});

export async function resetPassword(_prev: PasswordResetState, formData: FormData): Promise<PasswordResetState> {
  const parsed = resetSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message;
    return { fieldErrors };
  }

  try {
    const tokenHash = createHash("sha256").update(parsed.data.token).digest("hex");
    const changed = await getRepository().resetPasswordWithToken(tokenHash, await hashPassword(parsed.data.password));
    if (!changed) return { error: "Il link non è valido o è scaduto. Richiedi un nuovo link di recupero." };
    return { ok: true, message: "Password reimpostata. Tutte le sessioni precedenti sono state disconnesse: ora puoi accedere." };
  } catch (error) {
    console.error("Password reset failed", error);
    return { error: "Non siamo riusciti a reimpostare la password. Riprova." };
  }
}
