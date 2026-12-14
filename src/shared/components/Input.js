"use client";

import { createContext, useContext, useId, useImperativeHandle, useRef } from "react";
import { cn } from "@/shared/utils/cn";

// The Endpoint screen intentionally retains its original field layout.
export const InputClearContext = createContext(true);

const CLEARABLE_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

export default function Input({
  label,
  type = "text",
  placeholder,
  value,
  onChange,
  error,
  hint,
  icon,
  disabled = false,
  required = false,
  className,
  inputClassName,
  clearable,
  ref,
  id,
  ...props
}) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const inputRef = useRef(null);
  useImperativeHandle(ref, () => inputRef.current);
  const clearByDefault = useContext(InputClearContext);
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const describedBy = [error ? errorId : hint ? hintId : null, props["aria-describedby"]]
    .filter(Boolean).join(" ") || undefined;
  const canClear = (clearable ?? clearByDefault) && CLEARABLE_TYPES.has(type) &&
    !disabled && !props.readOnly && typeof onChange === "function" &&
    value != null && String(value).length > 0;

  const handleClear = () => {
    const input = inputRef.current;
    if (!input) return;
    // Use a native input event so React supplies the same onChange event as typing.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setValue.call(input, "");
    input.focus();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label && (
        <label htmlFor={inputId} className="text-sm font-medium text-text-main">
          {label}
          {required && <span className="text-red-500 ml-1">*</span>}
        </label>
      )}
      <div className="relative">
        {icon && (
          <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none text-text-muted">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">{icon}</span>
          </div>
        )}
        <input
          ref={inputRef}
          id={inputId}
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={onChange}
          disabled={disabled}
          required={required}
          className={cn(
            "w-full py-2.5 px-3 text-sm text-text-main bg-surface-2 rounded-[10px]",
            "border border-transparent placeholder-text-muted/70",
            "focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40",
            "transition-all duration-150 ease-out disabled:opacity-50 disabled:cursor-not-allowed",
            // iOS zoom fix
            "text-[16px] sm:text-sm",
            icon && "pl-10",
            canClear && "pr-10",
            error && "ring-1 ring-red-500 focus:ring-2 focus:ring-red-500/40 border-red-500/40",
            inputClassName
          )}
          {...props}
          aria-invalid={error ? true : props["aria-invalid"]}
          aria-describedby={describedBy}
          aria-errormessage={error ? errorId : props["aria-errormessage"]}
        />
        {canClear && (
          <button
            type="button"
            aria-label="Clear input"
            onClick={handleClear}
            className="absolute inset-y-0 right-0 flex items-center px-3 text-text-muted transition-colors hover:text-text-main"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
          </button>
        )}
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-red-500 flex items-center gap-1">
          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">error</span>
          {error}
        </p>
      )}
      {hint && !error && (
        <p id={hintId} className="text-xs text-text-muted">{hint}</p>
      )}
    </div>
  );
}
