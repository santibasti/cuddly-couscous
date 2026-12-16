// Owner: add VAT to, or take VAT off, a job's FINAL bill (quotation + additional work). The quotation and anything the client signed are not edited.
import { useState } from 'react';
import { useAuth } from '@/lib/store';
import { Field, Modal, attempt } from '@/components/ui';
import { finalContract } from '@/lib/business';
import { setFinalVat } from '@/lib/workflow';
import { money } from '@/lib/util';
import type { Job } from '@/lib/types';

type Choice = 'with' | 'without' | null;
export function FinalVatModal({ job, onClose }: { job: Job; onClose: () => void }) {
  const { db } = useAuth();
  const [choice, setChoice] = useState<Choice>(job.final_vat ?? null);
  const [reason, setReason] = useState('');
  const rate = db.settings.vat_rate ?? 12;
  const total = (c: Choice) => finalContract(db, { ...job, final_vat: c }).payableTotal;
  const now = total(job.final_vat ?? null);
  const OPTIONS: { v: Choice; label: string; hint: string }[] = [
    { v: null, label: 'As quoted', hint: 'VAT stays exactly as in the quotation and the additional work.' },
    { v: 'without', label: 'Remove VAT', hint: 'The client pays the amount before VAT.' },
    { v: 'with', label: `Add VAT ${rate}%`, hint: 'VAT is added on top where the quotation carries none. Amounts that already include VAT stay as they are.' },
  ];
  return (
    <Modal title={`VAT on the final bill — ${job.number}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={choice === (job.final_vat ?? null)} onClick={() => { if (attempt(() => setFinalVat(job.id, choice, reason), 'Final bill VAT updated')) onClose(); }}>Save</button></>}>
      <div className="stack">
        <div className="alert info">Only the Owner can do this. The quotation and anything the client already signed are not edited; the choice applies to the final bill and the invoice, and is recorded with your reason. Not possible once the job is invoiced.</div>
        <div role="radiogroup" aria-label="VAT on the final bill" style={{ display: 'grid', gap: 8 }}>
          {OPTIONS.map((o) => (
            <label key={String(o.v)} className="check" style={{ alignItems: 'flex-start', padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 8, background: choice === o.v ? 'var(--panel-2, rgba(20,184,166,.12))' : undefined }}>
              <input type="radio" name="finalvat" checked={choice === o.v} onChange={() => setChoice(o.v)} />
              <span style={{ flex: 1 }}><b>{o.label}</b><div className="small muted">{o.hint}</div></span>
              <b className="mono">{money(total(o.v))}</b>
            </label>
          ))}
        </div>
        <div className="row between small"><span className="muted">Final bill now</span><b>{money(now)}</b></div>
        <Field label="Reason" required hint="Shown in the job history, e.g. the client is non-VAT / needs a VAT receipt."><textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Client is non-VAT registered" /></Field>
      </div>
    </Modal>
  );
}
