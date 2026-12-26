"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { ModelSelectModal, Toggle } from "@/shared/components";
import { updateSelection } from "./keyAccessDraft";
export function KeyAccessSummary({ access, onEdit, disabled = false }) {
  const count = access?.allow?.length || 0;
  const denied = access?.restricted && count === 0;
  return (
    <button
      type="button"
      className={`text-xs hover:underline ${denied ? "font-medium text-danger" : "text-text-muted hover:text-text-main"}`}
      onClick={onEdit}
      disabled={disabled}
      title={count ? access.allow.join(", ") : "Edit model access"}
    >
      {!access?.restricted ? "All models" : denied ? "No models allowed" : `Selected only · ${count}`}
    </button>
  );
}

// Draft only. Nothing changes on the server until the key editor is saved.
export default function KeyAccessControls({ access, onChange, pickerOpen, setPickerOpen }) {
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});

  const openPicker = async () => {
    setPickerOpen(true);
    // Same sources the combo editor feeds the picker with.
    try {
      const [providersRes, aliasRes] = await Promise.all([fetch("/api/providers"), fetch("/api/models/alias")]);
      if (providersRes.ok) setActiveProviders((await providersRes.json()).connections || []);
      if (aliasRes.ok) setModelAliases((await aliasRes.json()).aliases || {});
    } catch (error) {
      console.log("Error loading picker data:", error);
    }
  };

  const select = (models, selected) => {
    onChange({ restricted: true, allow: updateSelection(access.allow, models, selected) });
  };

  return (
    <div className="min-w-0" data-testid="key-access">
      <Toggle
        size="sm"
        checked={access.restricted}
        label="Restrict access"
        onChange={(restricted) => onChange({ ...access, restricted })}
      />
      {access.restricted && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {access.allow.length === 0 && (
            <p role="status" className="w-full text-xs text-warning">
              No combos or models selected. This key will not be able to make requests.
            </p>
          )}
          {access.allow.map((entry) => (
            <span key={entry} className="flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-primary/20 bg-primary/5 pl-2.5 font-mono text-xs text-text-main">
              <span className="break-all">{entry}</span>
              <button
                type="button"
                onClick={() => select([{ value: entry }], false)}
                className="grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:text-danger"
                aria-label={`Remove ${entry}`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </span>
          ))}
          <button type="button" onClick={openPicker} className="flex items-center gap-0.5 rounded-lg border border-dashed border-border px-2 py-1 text-xs font-medium text-primary hover:border-primary/50">
            <span aria-hidden="true" className="material-symbols-outlined text-[14px] leading-none">add</span>
            Add combo or model
          </button>
        </div>
      )}
      {/* The picker must be outside the inert, scrollable parent dialog. */}
      {pickerOpen && createPortal(
        <ModelSelectModal
          isOpen
          onClose={() => setPickerOpen(false)}
          onSelect={(model) => select([model], true)}
          onDeselect={(model) => select([model], false)}
          onSelectBatch={(models) => select(models, true)}
          onDeselectBatch={(models) => select(models, false)}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Allowed combos and models"
          addedModelValues={access.allow}
          closeOnSelect={false}
        />,
        document.body
      )}
    </div>
  );
}

const accessShape = PropTypes.shape({
  restricted: PropTypes.bool.isRequired,
  allow: PropTypes.arrayOf(PropTypes.string).isRequired,
});
KeyAccessSummary.propTypes = { access: accessShape, onEdit: PropTypes.func.isRequired, disabled: PropTypes.bool };
KeyAccessControls.propTypes = {
  access: accessShape.isRequired,
  onChange: PropTypes.func.isRequired,
  pickerOpen: PropTypes.bool.isRequired,
  setPickerOpen: PropTypes.func.isRequired,
};
