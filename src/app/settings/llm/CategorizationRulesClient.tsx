"use client";

import { useState } from "react";
import { useToast } from "@/components/Toaster";

/**
 * Free-form personal categorization conventions, injected into every AI
 * categorization request. Things the model can't infer from a bank
 * descriptor: "Costco = Shopping", "Poppins Payroll is our nanny -> Education".
 */
export function CategorizationRulesClient({ initial }: { initial: string }) {
  const toast = useToast();
  const [rules, setRules] = useState(initial);
  const [savedRules, setSavedRules] = useState(initial);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    const r = await fetch("/api/settings/categorization", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules }),
    });
    setSaving(false);
    if (!r.ok) {
      toast.error("Saving rules failed", (await r.json().catch(() => null))?.error ?? undefined);
      return;
    }
    setSavedRules(rules);
    toast.success("Categorization rules saved", "They apply to the next categorization run.");
  };

  return (
    <section className="card-elevated mfade mfade-3">
      <h2 className="title-l">Categorization rules</h2>
      <p className="body-m mt-1 text-on-surface-variant">
        Personal conventions the AI categorizer can&apos;t guess from a bank descriptor — one per
        line, e.g. &ldquo;Costco warehouse = Shopping&rdquo; or &ldquo;Poppins Payroll is our nanny
        &rarr; Education&rdquo;. Sent with every categorization request; manual overrides and
        past-merchant matches still win.
      </p>
      <div className="tf mt-6">
        <textarea
          value={rules}
          onChange={(e) => setRules(e.target.value)}
          placeholder={'- ALL childcare (nanny payroll, daycare, babysitters) = "Education"\n- Costco warehouse = "Shopping" (Costco Gas = "Gas")\n- Payments to credit cards not synced here are still card payments = "Transfer"'}
          rows={10}
          maxLength={8000}
          spellCheck={false}
          className="tf-input h-auto py-3 font-mono text-xs"
          style={{ height: "auto", minHeight: 200 }}
        />
      </div>
      <div className="mt-4 flex items-center gap-4">
        <button onClick={save} disabled={saving || rules === savedRules} className="btn btn-filled">
          {saving ? "Saving…" : "Save rules"}
        </button>
        {rules !== savedRules && (
          <span className="body-s text-on-surface-variant">Unsaved changes</span>
        )}
      </div>
    </section>
  );
}
