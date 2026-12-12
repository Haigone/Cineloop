"use client";

import Link from "next/link";
import { useActionState } from "react";
import { resetPassword, type PasswordResetState } from "@/server/actions/password-reset";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";

export function ResetPasswordForm({ token }: { token: string }) {
  const [state, action, pending] = useActionState<PasswordResetState, FormData>(resetPassword, {});
  return (
    <form action={action} noValidate className="flex flex-col gap-4">
      <input type="hidden" name="token" value={token} />
      {state.message && <p role="status" className="rounded-md border border-line bg-white/[0.03] px-3.5 py-3 text-sm text-fg-2">{state.message}</p>}
      {state.error && <p role="alert" className="rounded-md border border-accent/30 bg-accent-soft px-3.5 py-2.5 text-sm text-fg">{state.error}</p>}
      {!state.ok && (
        <>
          <Field label="Nuova password" name="password" type="password" autoComplete="new-password" required hint="Almeno 10 caratteri." error={state.fieldErrors?.password} />
          <Field label="Ripeti la nuova password" name="confirm" type="password" autoComplete="new-password" required error={state.fieldErrors?.confirm} />
          <Button type="submit" size="lg" loading={pending} className="mt-1 w-full">Reimposta password</Button>
        </>
      )}
      <p className="text-center text-sm text-fg-2">
        <Link href="/login" className="font-medium text-fg underline-offset-4 hover:underline">Vai all’accesso</Link>
      </p>
    </form>
  );
}
