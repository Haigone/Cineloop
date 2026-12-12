import type { Metadata } from "next";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";

export const metadata: Metadata = { title: "Password dimenticata" };

export default function ForgotPasswordPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-[-0.02em]">Hai dimenticato la password?</h1>
      <p className="mt-1.5 mb-8 text-sm text-fg-2">Inserisci l’email associata al tuo account: ti invieremo un link sicuro per crearne una nuova.</p>
      <ForgotPasswordForm />
    </>
  );
}
