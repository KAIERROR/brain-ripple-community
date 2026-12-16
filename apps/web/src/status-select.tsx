export function StatusSelect<Status extends string>({ id, label, options, names, onChange, disabled }: {
  id: string;
  label: string;
  options: readonly Status[];
  names: Readonly<Record<Status, string>>;
  onChange: (status: Status) => void;
  disabled?: boolean;
}) {
  if (!options.length) return <span className="muted">—</span>;
  return (
    <select id={id} aria-label={label} value="" disabled={disabled} onChange={event => {
      const selected = options.find(status => status === event.currentTarget.value);
      if (selected) onChange(selected);
    }}>
      <option value="" disabled>變更狀態</option>
      {options.map(status => <option key={status} value={status}>{names[status]}</option>)}
    </select>
  );
}
