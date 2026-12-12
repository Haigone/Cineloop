import "server-only";

type PasswordResetEmailInput = { to: string; token: string };

export async function sendPasswordResetEmail({ to, token }: PasswordResetEmailInput): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  const appUrl = process.env.APP_URL ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  if (!apiKey || !from || !appUrl) {
    throw new Error("Password recovery email is not configured (RESEND_API_KEY, RESEND_FROM_EMAIL, APP_URL).");
  }

  const resetUrl = new URL("/reset-password", appUrl);
  resetUrl.searchParams.set("token", token);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [to],
      subject: "Reimposta la password di CineLoop",
      text: [
        "Hai richiesto di reimpostare la password del tuo account CineLoop.",
        "",
        `Apri questo link entro 30 minuti: ${resetUrl.toString()}`,
        "",
        "Se non hai richiesto tu il recupero, ignora questa email. La password non verrà modificata.",
      ].join("\\n"),
    }),
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Password recovery email delivery failed: ${response.status} ${detail.slice(0, 300)}`);
  }
}
