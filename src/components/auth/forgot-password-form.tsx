"use client";

import Link from "next/link";
import { useActionState } from "react";
import { requestPasswordReset, type PasswordResetState } from "@/server/actions/password-reset";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";

export function ForgotPasswordForm() {
  const [state, action, pending] = useActionState<PasswordResetState, FormData>(requestPasswordReset, {});
  return (
    <form action={action} noValidate className="flex flex-col gap-4">
      {state.message && <p role="status" className="rounded-md border border-line bg-white/[0.03] px-3.5 py-3 text-sm text-fg-2">{state.message}</p>}
      {state.error && <p role="alert" className="rounded-md border border-accent/30 bg-accent-soft px-3.5 py-2.5 text-sm text-fg">{state.error}</p>}
      <Field label="Email associata all’account" name="email" type="email" autoComplete="email" required error={state.fieldErrors?.email} />
      <Button type="submit" size="lg" loading={pending} className="mt-1 w-full">Invia link di recupero</Button>
      <p className="text-center text-sm text-fg-2">
        <Link href="/login" className="font-medium text-fg underline-offset-4 hover:underline">Torna all’accesso</Link>
      </p>
    </form>
  );
}
