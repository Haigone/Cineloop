import type { Metadata } from "next";
import Link from "next/link";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";

export const metadata: Metadata = { title: "Reimposta password" };

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  const validToken = typeof token === "string" && /^[A-Za-z0-9_-]{40,100}$/.test(token);
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-[-0.02em]">Crea una nuova password</h1>
      <p className="mt-1.5 mb-8 text-sm text-fg-2">Scegli una password di almeno 10 caratteri. Il link è valido per 30 minuti e può essere usato una sola volta.</p>
      {validToken ? (
        <ResetPasswordForm token={token} />
      ) : (
        <div className="flex flex-col gap-4">
          <p role="alert" className="rounded-md border border-accent/30 bg-accent-soft px-3.5 py-3 text-sm text-fg">Il link non è valido o non è presente.</p>
          <Link href="/forgot-password" className="text-center text-sm font-medium text-fg underline-offset-4 hover:underline">Richiedi un nuovo link</Link>
        </div>
      )}
    </>
  );
}
