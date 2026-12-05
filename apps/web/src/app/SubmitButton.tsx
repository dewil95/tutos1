"use client";

import { useFormStatus } from "react-dom";

/**
 * A submit button that shows the click took: disabled and relabelled while the form's action
 * runs, so a second click (the usual cause of duplicate deals and emails) cannot happen.
 */
export function SubmitButton({
  children,
  busy,
  className = "primary",
  formAction,
}: {
  children: React.ReactNode;
  /** Label while the action runs, e.g. "Uploading…". */
  busy: string;
  className?: string;
  formAction?: (formData: FormData) => void | Promise<void>;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      className={className}
      disabled={pending}
      aria-busy={pending}
      formAction={formAction}
    >
      {pending ? busy : children}
    </button>
  );
}
