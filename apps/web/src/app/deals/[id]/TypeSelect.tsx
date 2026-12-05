"use client";

/** A file's type as a select that saves as soon as it changes. */
export function TypeSelect({
  action,
  documentId,
  type,
  types,
}: {
  action: (form: FormData) => void | Promise<void>;
  documentId: string;
  type: string;
  types: { value: string; label: string }[];
}) {
  return (
    <form action={action} className="type-select">
      <input type="hidden" name="documentId" value={documentId} />
      <select
        name="type"
        defaultValue={type}
        aria-label="File type"
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
      >
        {types.map((t) => (
          <option key={t.value} value={t.value}>
            {t.label}
          </option>
        ))}
      </select>
    </form>
  );
}
