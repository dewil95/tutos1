"use client";

/** The rep on the deal: pick a teammate and it saves at once. */
export function RepSelect({
  reps,
  ownerId,
  action,
}: {
  reps: { id: string; name: string }[];
  ownerId: string | null;
  action: (form: FormData) => Promise<void>;
}) {
  return (
    <form action={action} className="rep-select">
      <select
        name="ownerId"
        defaultValue={ownerId ?? ""}
        aria-label="Rep on this deal"
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
      >
        <option value="">unassigned</option>
        {reps.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
    </form>
  );
}
