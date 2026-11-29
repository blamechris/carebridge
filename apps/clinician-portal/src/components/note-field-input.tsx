import { useId } from "react";
import type { NoteField } from "@carebridge/shared-types";

function FieldInput({
  field,
  id,
  onChange,
}: {
  field: NoteField;
  id: string;
  onChange: (value: NoteField["value"]) => void;
}) {
  if (field.field_type === "textarea") {
    return (
      <textarea
        id={id}
        className="search-input"
        style={{ width: "100%", minHeight: 80, padding: 8 }}
        value={(field.value as string) ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  if (field.field_type === "checkbox") {
    return (
      <input
        id={id}
        type="checkbox"
        checked={!!field.value}
        onChange={(e) => onChange(e.target.checked)}
      />
    );
  }
  if (field.field_type === "number") {
    return (
      <input
        id={id}
        type="number"
        className="search-input"
        style={{ width: "100%" }}
        value={field.value === null ? "" : Number(field.value)}
        onChange={(e) =>
          onChange(e.target.value === "" ? null : Number(e.target.value))
        }
      />
    );
  }
  if (field.field_type === "multiselect" && field.options) {
    const selected = Array.isArray(field.value) ? field.value : [];
    return (
      <div
        role="group"
        aria-labelledby={id}
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          maxHeight: 120,
          overflowY: "auto",
          padding: 8,
          border: "1px solid var(--border)",
          borderRadius: 4,
        }}
      >
        {field.options.map((opt) => {
          const checked = selected.includes(opt);
          return (
            <label
              key={opt}
              style={{
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => {
                  if (e.target.checked) {
                    onChange([...selected, opt]);
                  } else {
                    onChange(selected.filter((s) => s !== opt));
                  }
                }}
              />
              {opt}
            </label>
          );
        })}
      </div>
    );
  }
  if (field.field_type === "select" && field.options) {
    return (
      <select
        id={id}
        className="search-input"
        style={{ width: "100%" }}
        value={(field.value as string) ?? ""}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">—</option>
        {field.options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      id={id}
      type="text"
      className="search-input"
      style={{ width: "100%" }}
      value={(field.value as string) ?? ""}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function NoteFieldInput({
  field,
  onChange,
}: {
  field: NoteField;
  onChange: (value: NoteField["value"]) => void;
}) {
  const id = useId();
  return (
    <>
      {field.field_type === "multiselect" && field.options ? (
        <span id={id} className="detail-label">
          {field.label}
        </span>
      ) : (
        <label htmlFor={id} className="detail-label">
          {field.label}
        </label>
      )}
      <FieldInput field={field} id={id} onChange={onChange} />
    </>
  );
}
