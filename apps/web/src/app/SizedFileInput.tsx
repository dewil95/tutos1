"use client";

import type { InputHTMLAttributes } from "react";
import { uploadTooBig } from "./uploadLimit";

/**
 * A file input that refuses, before anything is sent, a selection the server would reject for
 * size (that rejection shows as a bare error code). It counts every file input of its form.
 */
export function SizedFileInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <input
      {...props}
      type="file"
      onChange={(e) => {
        const input = e.currentTarget;
        const inputs = input.form
          ? [...input.form.querySelectorAll<HTMLInputElement>('input[type="file"]')]
          : [input];
        const sizes = inputs.flatMap((i) => [...(i.files ?? [])].map((f) => f.size));
        const message = uploadTooBig(sizes);
        for (const i of inputs) i.setCustomValidity("");
        input.setCustomValidity(message ?? "");
        if (message) input.reportValidity();
      }}
    />
  );
}
