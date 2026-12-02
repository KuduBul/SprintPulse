/** Inline field error. The "Error:" prefix keeps the message text-led, not colour-led. */
export function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="diag-field__error">
      <span className="diag-field__error-prefix">Error: </span>
      {message}
    </p>
  );
}

/** Build an aria-describedby value from the ids that apply. */
export function describedBy(...ids: (string | false | undefined)[]): string | undefined {
  const list = ids.filter((x): x is string => typeof x === 'string' && x.length > 0);
  return list.length > 0 ? list.join(' ') : undefined;
}
