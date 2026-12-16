import { useEffect, useMemo, useRef, useState } from 'react';
import { LOGO_SMALL_URL } from '@/lib/logo';
import { LineItems } from '@/components/LineItems';
import { useAuth } from '@/lib/store';
import { Badge, Field, Modal, SignaturePad, attempt } from '@/components/ui';
import { DraftBar, PresetChips, Stepper, Toggle } from '@/components/touch';
import { useDraft } from '@/lib/useDraft';
import { confirmLeave } from '@/lib/sync';
import { getGeo } from '@/lib/geo';
import { billRows, syncReviewItems, ADDITIONAL_CATEGORIES, UNIT_OPTIONS, categoryDefaults, currentRequest, discountBlock, jobRequests, categoryLabel, finalQuoteSummary, lineTotals, packagePanels, panelBreakdown, resolveReviewItems, baseBooked, rowPanels } from '@/lib/business';
import { DISCOUNT_NOTICE, DeclineJobModal } from './DiscountPanel';
import { applyDiscount, approveFinalQuote, billBase, decideDiscount, declineAdditionalWork, requestFinalQuoteRevision, reviewVat, saveFinalReview } from '@/lib/workflow';
import { conformePdf } from '@/lib/export';
import { IncludeImagesToggle, QuoteImageGallery } from '@/components/QuoteImages';
import { fmtDateTime, fmtStamp, money } from '@/lib/util';
import type { AdditionalCategory, Job, JobWorkflow, QuoteItem, Variation } from '@/lib/types';

export const NOTICE = 'Any additional work listed above has been discussed with and approved by the client before commencement.';
const DECLINE = ['Not needed', 'Too expensive', 'Will decide later', 'Will arrange separately'] as const;
const REVISE = ['Reduce the quantity', 'Remove an item', 'Adjust the price', 'Need approval from my manager'] as const;
const deviceInfo = () => { try { const n = navigator as Navigator & { userAgentData?: { platform?: string } }; const ua = n.userAgent.match(/\(([^)]+)\)/)?.[1] ?? n.userAgent; return `${n.userAgentData?.platform ?? ua}`.slice(0, 80) + ` · ${screen.width}×${screen.height}`; } catch { return ''; } };

/** Open additions waiting for the client, plus the history of what was offered. */
export const useReview = (job: Job) => {
  const { db } = useAuth();
  const all = db.variations.filter((v) => v.job_id === job.id && v.source === 'final_review' && !v.deleted_at).sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { draft: all.find((v) => v.status === 'Draft'), history: all.filter((v) => v.status !== 'Draft'), all };
};

/* ---------------- shared tables ---------------- */
export function QuoteLines({ items, mode, rate }: { items: QuoteItem[]; mode: Variation['vat_mode']; rate: number }) {
  return (
    <div className="tbl-wrap"><table className="tbl compact"><thead><tr><th>Service</th><th>Description / area</th><th className="num">Qty</th><th>Unit</th><th className="num">Rate</th><th className="num">Discount</th><th className="num">VAT</th><th className="num">Line total</th></tr></thead><tbody>
      {items.map((i, k) => { const t = lineTotals(i, mode, rate); return (
        <tr key={k}><td>{categoryLabel(i.category)}</td>
          <td><b>{i.description}</b>{i.note && <div className="small muted">Reason: {i.note}</div>}{i.entered_qty !== undefined && i.entered_qty !== i.qty && <div className="small" style={{ color: 'var(--amber)' }}>Counted {i.entered_qty} — minimum of {i.qty} {i.unit} applies</div>}</td>
          <td className="num">{i.qty}</td><td>{i.unit}</td><td className="num">{money(i.rate)}</td><td className="num">{i.discount ? money(i.discount) : '—'}</td><td className="num">{money(t.vat)}</td><td className="num"><b>{money(t.total)}</b></td></tr>
      ); })}
    </tbody></table></div>
  );
}

export function FinalSummary({ sm, pendingLabel }: { sm: ReturnType<typeof finalQuoteSummary>; pendingLabel?: string }) {
  const rows = billRows(sm, { pendingLabel });
  return (
    <>
      {rows.length === 0 ? <div className="small muted">No additional work. The original quotation applies as agreed.</div> : <table className="tbl finalsum"><tbody>
        {rows.map((r) => <tr key={r.k} className={r.cls === 'neg' ? '' : r.cls}><td>{r.k}</td><td className="num">{r.v < 0 ? `− ${money(-r.v)}` : money(r.v)}</td></tr>)}
      </tbody></table>}
      {sm.granted > 0 && <p className="small" style={{ margin: '6px 0 0', color: 'var(--green)' }}>{DISCOUNT_NOTICE}</p>}
    </>
  );
}

/** The final billing summary in the premium look (client-facing review). */
function PremiumSummary({ sm, pendingLabel }: { sm: ReturnType<typeof finalQuoteSummary>; pendingLabel?: string }) {
  const rows = billRows(sm, { pendingLabel: pendingLabel ?? 'Additional work total' });
  return (
    <>
      {rows.length === 0 ? <div className="pd-small">No additional work. The original quotation applies as agreed.</div> : <div className="pd-tot">
        {rows.map((r) => r.cls === 'big' ? <div className="fin" key={r.k} style={r.k === 'Balance due' ? { marginTop: 6 } : undefined}><span>{r.k.toUpperCase()}</span><span>{money(r.v)}</span></div> : <div className="row" key={r.k}><span>{r.k}</span><span>{r.v < 0 ? `− ${money(-r.v)}` : money(r.v)}</span></div>)}
      </div>}
      {sm.granted > 0 && <p className="pd-small" style={{ color: '#1f7a3a' }}>{DISCOUNT_NOTICE}</p>}
      {sm.vatChoice === 'without' && <p className="pd-small">VAT has been removed from this final bill.</p>}{sm.vatChoice === 'with' && <p className="pd-small">VAT has been added to this final bill.</p>}
    </>
  );
}

export function PanelBreakdown({ wf, job }: { wf: JobWorkflow; job: Job }) {
  const { db } = useAuth();
  const q = db.quotations.find((x) => x.id === job.quotation_id);
  const b = panelBreakdown(db, q, wf.panels, packagePanels(db, job, wf));
  const cell = (k: string, v: number, tone?: string) => <div className={`pbk ${tone ?? ''}`}><span>{k}</span><b>{v}</b></div>;
  return <div className="pbks" aria-label="Panel breakdown">{cell('Original panels', b.original)}{cell('Additional panels', b.additional, b.additional ? 'warn' : '')}{cell('External', b.external)}{cell('Internal', b.internal)}{cell('Total counted', b.total, 'navy')}</div>;
}

/* ---------------- Team Leader / Admin: prepare additional work ---------------- */
const MEASURE_CATEGORY: Record<string, AdditionalCategory> = { WALL: 'wall', FLOOR: 'floor', ROOF: 'roof', SOLAR: 'solar' };
export function AdditionalWork({ wf, job, run, onPresent }: { wf: JobWorkflow; job: Job; run: boolean; onPresent: () => void }) {
  const { db } = useAuth();
  const { draft, history } = useReview(job);
  const vat = reviewVat(job);
  const [items, setItems] = useState<QuoteItem[]>(() => draft?.items ?? []);
  // the list was only read ONCE, so "Add N to bill" (panel counter, same screen) saved the line but this list stayed empty, and presenting the final quote saved the empty list over it: the additional panels never reached the bill
  const savedJson = JSON.stringify(draft?.items ?? []); const lastSaved = useRef(savedJson);
  useEffect(() => { if (savedJson === lastSaved.current) return; const prev = JSON.parse(lastSaved.current) as QuoteItem[]; lastSaved.current = savedJson; setItems((cur) => syncReviewItems(cur, prev, JSON.parse(savedJson) as QuoteItem[])); }, [savedJson]);
  const [deposit, setDeposit] = useState<number | undefined>(wf.conf_deposit);
  const [depNote, setDepNote] = useState(wf.conf_deposit_note ?? '');
  const [edit, setEdit] = useState<{ idx: number | null; line?: QuoteItem } | null>(null);
  const quote = db.quotations.find((x) => x.id === (wf.conf_quotation_id ?? job.quotation_id));
  const measureLines = (quote?.items ?? []).map((it, idx) => ({ it, idx })).filter((x) => x.it.measure);
  const dr = useDraft(`d:${wf.id}:conf:extra`, { items, deposit, depNote }, (d) => { setItems(d.items); setDeposit(d.deposit); setDepNote(d.depNote); }, run && !wf.conf_at);
  const resolved = useMemo(() => resolveReviewItems(db, wf.panels, items, packagePanels(db, job, wf), baseBooked(db, job)), [db, wf, job, items]);
  const sm = finalQuoteSummary(db, job, { pending: { items: resolved, ...vat }, deposit });
  const save = () => { const ok = attempt(() => saveFinalReview(wf.id, { items, deposit, deposit_note: depNote }), 'Additional work saved'); if (ok) dr.markSaved(); return !!ok; };
  const present = () => { if (save()) onPresent(); };
  return (
    <div className="stack">
      <div className="row between"><div><b>Additional work (optional)</b><div className="small muted">Work requested or found on site. It is only billed if the client approves and signs.</div></div>{run && <button className="btn navy" onClick={() => setEdit({ idx: null })}>+ Add additional work</button>}</div>
      {run && <DraftBar d={dr} />}
      {measureLines.map(({ it, idx }) => {
        const done = items.findIndex((x) => x.from_measure === idx);
        return (
          <div key={idx} className={`alert ${done >= 0 ? 'info' : 'warn'}`}>
            <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
              <span><b>Measure on site:</b> {it.description} — agreed rate {money(it.rate)} per {it.unit}. {done >= 0 ? <>Measured: <b>{items[done].entered_qty ?? items[done].qty} {items[done].unit}</b> (billed in the final bill).</> : 'Enter the measured quantity — this line is billed from the measurement, not the quotation.'}</span>
              {run && (done >= 0
                ? <button className="btn sm" onClick={() => setEdit({ idx: done, line: items[done] })}>Change measurement</button>
                : <button className="btn sm primary" onClick={() => setEdit({ idx: null, line: { service_code: it.service_code, category: MEASURE_CATEGORY[it.service_code] ?? 'other', description: `${it.description} – measured on site`, qty: 0, unit: it.unit, rate: it.rate, discount: 0, from_measure: idx } })}>Enter measured quantity</button>)}
            </div>
          </div>
        );
      })}
      {draft?.revision_open && <div className="alert warn"><b>The client asked for a revision:</b> “{draft.revision_note}”. Update the lines below, then present the final quote again.</div>}
      {resolved.length ? <QuoteLines items={resolved} mode={vat.vat_mode} rate={vat.vat_rate} /> : <div className="muted">No additional work. The original quotation is the final bill.</div>}
      {run && resolved.length > 0 && <div className="row">{items.map((it, k) => <span key={k} className="row" style={{ gap: 6 }}><button className="btn sm" onClick={() => setEdit({ idx: k, line: it })}>Edit line {k + 1}</button><button className="btn sm danger" onClick={() => setItems(items.filter((_, x) => x !== k))}>Remove {k + 1}</button></span>)}</div>}
      {draft ? <QuoteImageGallery target={{ variation_id: draft.id }} items={draft.items} title="Images for the additional work (optional)" /> : resolved.length === 0 ? null : <div className="small muted">Save the additional work to attach pictures to it (optional).</div>}
      {history.length > 0 && <div className="small muted">Previously offered: {history.map((h) => `${h.number} ${h.status === 'Rejected' ? 'declined' : h.status.toLowerCase()}`).join(' · ')}</div>}
      <div className="form-grid">
        <Field label="Deposit / prior payment (₱), if any" hint="Shown on the client's final bill and noted on the invoice."><input type="number" inputMode="decimal" min="0" disabled={!run} value={deposit ?? ''} onChange={(e) => setDeposit(e.target.value === '' ? undefined : Math.max(0, +e.target.value))} /></Field>
        <Field label="Payment reference"><input disabled={!run} value={depNote} onChange={(e) => setDepNote(e.target.value)} placeholder="e.g. OR-2026-0123, bank transfer" /></Field>
      </div>
      <div className="card" style={{ padding: 12 }}><div className="small muted" style={{ marginBottom: 6 }}>Final bill preview</div><FinalSummary sm={sm} pendingLabel={resolved.length ? 'Additional work (pending client approval)' : 'Additional work'} /></div>
      {run && <button className="btn primary lg" onClick={present}>Present final quote to client →</button>}
      {edit && <LineModal wf={wf} job={job} initial={edit.line} onClose={() => setEdit(null)} onSave={(l) => { setItems(edit.idx === null ? [...items, l] : items.map((x, k) => (k === edit.idx ? l : x))); setEdit(null); }} />}
    </div>
  );
}

function LineModal({ wf, job, initial, onClose, onSave }: { wf: JobWorkflow; job: Job; initial?: QuoteItem; onClose: () => void; onSave: (l: QuoteItem) => void }) {
  const { db, can } = useAuth();
  const authorised = can('admin.settings') || can('dispatch.approve');
  const canDiscount = can('discount.approve');
  const canNegotiate = authorised || can('dispatch.run');
  const q = db.quotations.find((x) => x.id === job.quotation_id);
  const vat = reviewVat(job);
  const pb = panelBreakdown(db, q, wf.panels, packagePanels(db, job, wf));
  const [cat, setCat] = useState<AdditionalCategory>(initial?.category ?? (pb.additional > 0 ? 'glass' : 'solar'));
  const def = categoryDefaults(db.services, cat);
  const known = (UNIT_OPTIONS as readonly string[]).includes(initial?.unit ?? '');
  const [unitSel, setUnitSel] = useState<string>(initial ? (known ? initial.unit : 'custom') : def.unit);
  const [customUnit, setCustomUnit] = useState(initial && !known ? initial.unit : '');
  const [desc, setDesc] = useState(initial?.description ?? '');
  const [qty, setQty] = useState<number | undefined>(initial?.entered_qty ?? initial?.qty);
  const [linked, setLinked] = useState(initial?.linked_panels ?? true);
  const [rate, setRate] = useState<number>(initial?.rate ?? def.rate);
  const [disc, setDisc] = useState<number>(initial?.discount ?? 0);
  const [note, setNote] = useState(initial?.note ?? '');
  const [custom, setCustom] = useState(!!initial?.negotiated);
  const [cmin, setCmin] = useState<number | undefined>(initial?.custom_min);
  const dr = useDraft(`d:${wf.id}:conf:line:${initial ? 'edit' : 'new'}`, { cat, unitSel, customUnit, desc, qty, linked, rate, disc, note, custom, cmin }, (d) => { setCustom(!!d.custom); setCmin(d.cmin); setCat(d.cat); setUnitSel(d.unitSel); setCustomUnit(d.customUnit); setDesc(d.desc); setQty(d.qty); setLinked(d.linked); setRate(d.rate); setDisc(d.disc); setNote(d.note); });
  const pickCat = (k: AdditionalCategory) => { const d = categoryDefaults(db.services, k); setCat(k); setRate(d.rate); setUnitSel(d.unit); setLinked(k === 'glass'); };
  const unit = unitSel === 'custom' ? customUnit.trim() : unitSel;
  const line: QuoteItem = { service_code: ADDITIONAL_CATEGORIES.find((c) => c.key === cat)!.code, category: cat, description: desc, qty: qty ?? 0, entered_qty: qty ?? 0, unit, rate, discount: disc, note: note.trim() || undefined, linked_panels: cat === 'glass' && linked, ...(custom && canNegotiate ? { negotiated: true, custom_min: cmin ?? def.min } : {}), ...(initial?.from_measure !== undefined ? { from_measure: initial.from_measure } : {}) };
  const effMin = custom && canNegotiate ? (cmin ?? def.min) : def.min;
  const [res] = resolveReviewItems(db, wf.panels, [line], packagePanels(db, job, wf), baseBooked(db, job));
  const t = lineTotals(res, vat.vat_mode, vat.vat_rate);
  const minApplied = effMin > 0 && (res.entered_qty ?? 0) > 0 && res.qty > (res.entered_qty ?? 0);
  const close = () => { if (dr.dirty && !confirmLeave()) return; onClose(); };
  const ok = () => {
    if (!desc.trim() && !(cat === 'glass' && linked)) return attempt(() => { throw new Error('Describe the area or work.'); });
    if (!unit) return attempt(() => { throw new Error('Enter the unit of measure.'); });
    dr.markSaved(); onSave(res);
  };
  return (
    <Modal title={initial ? 'Edit additional work' : 'Add additional work'} size="wide" onClose={close} footer={<><button className="btn" onClick={close}>Cancel</button><button className="btn primary" onClick={ok}>Add to final quote</button></>}>
      <div className="stack">
        <DraftBar d={dr} />
        <Field label="Service category" required><div className="chips" role="group" aria-label="Service category">{ADDITIONAL_CATEGORIES.map((c) => <button key={c.key} type="button" className={cat === c.key ? 'on' : ''} onClick={() => pickCat(c.key)}>{c.label}</button>)}</div></Field>
        {cat === 'glass' && (
          <div className="card" style={{ padding: 12 }}>
            <div className="row between"><b>Panel-counting table</b><Toggle checked={linked} onChange={setLinked}>Use the counted additional panels</Toggle></div>
            <PanelBreakdown wf={wf} job={job} />
            {linked && pb.additional === 0 && <div className="alert warn" style={{ marginTop: 8 }}>No panels beyond the starter package. Set the starter package in the panel counter, mark rows “Extra”, or turn the switch off to type a quantity.</div>}
            {linked && pb.additional > 0 && pb.auto && <div className="small muted" style={{ marginTop: 6 }}>{pb.total} counted − {pb.original} in the starter package = {pb.additional} additional</div>}
            {linked && pb.additional > 0 && !pb.auto && <div className="small muted" style={{ marginTop: 6 }}>Additional rows: {wf.panels.filter((p) => p.additional).map((p) => `${p.area} ${p.side} (${rowPanels(p)})`).join(', ')}</div>}
          </div>
        )}
        <div className="form-grid">
          <Field label="Description / area" required={!(cat === 'glass' && linked)} className="full"><input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder={cat === 'glass' && linked ? 'Filled in from the panel table' : 'e.g. Roof deck, east wing'} /></Field>
          <Field label="Quantity">{cat === 'glass' && linked ? <input disabled value={`${pb.additional} (from panel table)`} /> : <Stepper label="Quantity" min={0} step={1} value={qty} onChange={setQty} />}</Field>
          <Field label="Unit of measure"><div className="stack" style={{ gap: 6 }}><select value={unitSel} onChange={(e) => setUnitSel(e.target.value)}>{UNIT_OPTIONS.map((u) => <option key={u}>{u}</option>)}</select>{unitSel === 'custom' && <input value={customUnit} onChange={(e) => setCustomUnit(e.target.value)} placeholder="e.g. window, door, set" aria-label="Custom unit" />}</div></Field>
          <Field label="Unit rate (₱)" hint={authorised ? `Price-list default ${money(def.rate)}${def.min ? `, minimum ${def.min} ${def.unit}` : ''}` : `Price-list rate ${money(def.rate)}${def.min ? `, minimum ${def.min} ${def.unit}` : ''} — only an Operations Manager / Admin can change it`}><input type="number" inputMode="decimal" min="0" disabled={!authorised && cat !== 'other'} value={rate || ''} onChange={(e) => setRate(+e.target.value)} /></Field>
          {canDiscount && <Field label="Line discount (₱)" hint="Owner / Admin only. Team Leaders use the Discount Request instead."><input type="number" inputMode="decimal" min="0" value={disc || ''} onChange={(e) => setDisc(Math.max(0, +e.target.value))} /></Field>}
        </div>
        {canNegotiate && cat !== 'other' && (
          <div className="card" style={{ padding: 12 }}>
            <div className="row between"><div><b>Customize price</b><div className="small muted">For a negotiated deal (for example when the client takes other services). Sets the rate and the minimum for this line only — the price list is not changed.</div></div><Toggle checked={custom} onChange={(v) => { setCustom(v); if (v && cmin === undefined) setCmin(def.min); if (!v) { setRate(def.rate); setCmin(undefined); } }}>Negotiated</Toggle></div>
            {custom && <div className="form-grid" style={{ marginTop: 8 }}>
              <Field label="Agreed rate (₱)"><input type="number" inputMode="decimal" min="0" value={rate || ''} onChange={(e) => setRate(Math.max(0, +e.target.value))} /></Field>
              <Field label={`Minimum quantity (${unit || def.unit})`} hint={`Price list: ${def.min || 'none'}. Enter 0 for no minimum.`}><Stepper label="Minimum quantity" min={0} step={1} value={cmin} onChange={(v) => setCmin(v ?? 0)} /></Field>
              <div className="full small muted">Tip: for one agreed price, use unit “lot”, quantity 1 and put the agreed price as the rate.</div>
            </div>}
          </div>
        )}
        {minApplied && <div className="alert info">Minimum of {effMin} {unit || def.unit} applies — counted {res.entered_qty}, billed {res.qty}.</div>}
        <div className="finalsum card" style={{ padding: 12 }}>
          <div className="row between"><span>Line amount ({res.qty} × {money(rate)}{disc ? ` − ${money(disc)}` : ''})</span><b>{money(t.amount)}</b></div>
          {vat.vat_mode !== 'none' && <div className="row between"><span>VAT {vat.vat_rate}%{vat.vat_mode === 'inclusive' ? ' included' : ''}</span><b>{money(t.vat)}</b></div>}
          <div className="row between big"><span>Line total</span><b>{money(t.total)}</b></div>
        </div>
        <Field label="Notes / reason for additional work"><textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why this work is needed" /><PresetChips replace options={['Client requested at site', 'Found on site – not in original scope', 'Quantity higher than quoted', 'Safety / access requirement']} value={note} onChange={setNote} /></Field>
      </div>
    </Modal>
  );
}

/* ---------------- client-facing Final Quote Review ---------------- */
export function ClientReview({ wf, job, run, onClose }: { wf: JobWorkflow; job: Job; run: boolean; onClose: () => void }) {
  const { db, can } = useAuth();
  const q = db.quotations.find((x) => x.id === (wf.conf_quotation_id ?? job.quotation_id));
  const client = db.clients.find((c) => c.id === job.client_id); const site = db.sites.find((s) => s.id === job.site_id);
  const { draft, history } = useReview(job);
  const vat = reviewVat(job);
  const signed = !!wf.conf_at;
  const pendingItems = useMemo(() => (draft && !signed ? resolveReviewItems(db, wf.panels, draft.items, packagePanels(db, job, wf), baseBooked(db, job)) : []), [db, wf, job, draft, signed]);
  const approved = db.variations.filter((v) => v.job_id === job.id && v.status === 'Approved' && !v.deleted_at);
  const sm = finalQuoteSummary(db, job, { pending: pendingItems.length ? { items: pendingItems, ...vat } : undefined, deposit: wf.conf_deposit });
  const pb = panelBreakdown(db, q, wf.panels, packagePanels(db, job, wf));
  const hasAdds = pendingItems.length > 0;
  const revision = !!draft?.revision_open;
  const block = signed ? undefined : discountBlock(db, job, wf, billBase(job).base);
  const discReq = currentRequest(db, job.id); const canApproveDisc = can('discount.approve');
  const currentRejected = !currentRequest(db, job.id) && jobRequests(db, job.id).some((r) => r.status === 'Rejected');
  const [mode, setMode] = useState<'approve' | 'decline' | 'revise' | null>(null);
  const [declining, setDeclining] = useState(false);
  const [pdfImg, setPdfImg] = useState(false);
  const [name, setName] = useState(site?.contact_person ?? ''); const [sig, setSig] = useState<string>();
  const [agree, setAgree] = useState(false); const [panelsOk, setPanelsOk] = useState(false);
  const needsCount = job.service_codes.some((c) => c === 'GLASS_EXT' || c === 'GLASS_INT') && !wf.panels.length; const [reason, setReason] = useState(''); const [busy, setBusy] = useState(false);
  const dr = useDraft(`d:${wf.id}:conf`, { name, sig }, (d) => { setName(d.name); setSig(d.sig); }, run && !signed);
  useEffect(() => { document.body.classList.add('noscroll'); return () => document.body.classList.remove('noscroll'); }, []);
  const close = () => { if (dr.dirty && !confirmLeave()) return; onClose(); };
  const geo = async () => { const g = await getGeo(); return { lat: g.lat, lng: g.lng, gps_note: g.lat === undefined ? 'Location unavailable on this device' : undefined, device: deviceInfo() }; };
  const doApprove = async () => { setBusy(true); const g = await geo(); const r = attempt(() => approveFinalQuote(wf.id, { name, signature: sig, confirmed: agree, panels_ok: panelsOk, ...g }), hasAdds ? 'Final quote approved — additional work recorded as a change order' : 'Final quote signed'); setBusy(false); if (r) { dr.markSaved(); onClose(); } };
  const doDecline = async () => { setBusy(true); const g = await geo(); const r = attempt(() => declineAdditionalWork(wf.id, { client_name: name, reason, ...g }), 'Additional work declined — recorded as offered and declined'); setBusy(false); if (r) { setMode(null); setReason(''); } };
  const doRevise = () => { if (attempt(() => requestFinalQuoteRevision(wf.id, reason), 'Revision requested')) onClose(); };
  const adds = signed ? approved : [];

  return (
    <div className="clientreview" role="dialog" aria-modal="true" aria-label="Client Final Quote Review">
      {declining && <DeclineJobModal wf={wf} job={job} onClose={() => setDeclining(false)} onDone={() => { setDeclining(false); onClose(); }} />}
      <div className="crbar"><b>Client Final Quote Review</b><span className="grow" />{!signed && run && <DraftBar d={dr} />}<button className="btn" onClick={close}>{signed ? 'Close' : '← Back to editing'}</button></div>
      <div className="crpaper"><div className="pd">
        <div className="pd-head">
          <div className="pd-brand"><img src={LOGO_SMALL_URL} alt="TopMop" width={54} height={54} /><div><div className="pd-co">{db.settings.company.name}</div><div className="s">{db.settings.company.tagline}</div><div className="s">{db.settings.company.phone} · {db.settings.company.email}</div></div></div>
          <div className="pd-title"><div className="t1">FINAL QUOTE</div><div className="no">{q?.number ?? '—'} · Job {job.number}</div><div className="s">{signed ? fmtDateTime(wf.conf_at) : fmtStamp(new Date().toISOString())}</div></div>
        </div>
        <div className="pd-two"><div className="pd-card"><div className="pd-k">Client</div><b className="n">{client?.name ?? '—'}</b>{client?.address && <div>{client.address}</div>}</div><div className="pd-card"><div className="pd-k">Site</div><b className="n">{site?.name}</b><div>{site?.address}</div></div></div>

        <div className="pd-h">1 · Original scope of work <span className="pd-small" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 600 }}>— approved quotation, unchanged</span></div>
        <p className="pd-scope">{q?.scope ?? job.scope}</p>
        {q && <LineItems title="Services" rows={q.items.map((i) => ({ description: i.description, qty: i.qty, unit: i.unit, rate: i.rate, amount: i.qty * i.rate - i.discount, measure: i.measure }))} hideAmounts={sm.hideOriginal} />}
        {q && <QuoteImageGallery target={{ quotation_id: q.id }} items={q.items} client />}
        {wf.panels.length > 0 && <div style={{ marginTop: 8 }}><div className="small muted">Glass panels counted on site</div><div className="pbks"><div className="pbk"><span>Original</span><b>{pb.original}</b></div><div className={`pbk ${pb.additional ? 'warn' : ''}`}><span>Additional</span><b>{pb.additional}</b></div><div className="pbk"><span>External</span><b>{pb.external}</b></div><div className="pbk"><span>Internal</span><b>{pb.internal}</b></div><div className="pbk navy"><span>Total</span><b>{pb.total}</b></div></div></div>}

        <div className="pd-h">2 · Additional work requested / confirmed at site</div>
        {revision && <div className="alert warn">A revision was requested: “{draft?.revision_note}”. The additional work is being updated.</div>}
        {draft && hasAdds && <div style={{ marginBottom: 8 }}><QuoteImageGallery target={{ variation_id: draft.id }} items={draft.items} client /></div>}
        {hasAdds ? <LineItems title="Additional work (for your approval)" rows={pendingItems.map((i) => ({ description: i.description + (i.note ? ` — ${i.note}` : ''), qty: i.qty, unit: i.unit, rate: i.rate, amount: lineTotals(i, vat.vat_mode, vat.vat_rate).total }))} /> : adds.length ? adds.map((v) => <div key={v.id}><div className="small muted">{v.number} · approved {fmtDateTime(v.signed_at)}</div><QuoteImageGallery target={{ variation_id: v.id }} items={v.items} client /><QuoteLines items={v.items} mode={v.vat_mode} rate={v.vat_rate} /></div>) : <p className="muted">No additional work.</p>}
        {history.filter((h) => h.status === 'Rejected').map((h) => <div key={h.id} className="alert info" style={{ marginTop: 8 }}>Offered and declined by the client ({h.number}): {h.items.map((i) => i.description).join('; ')} — <b>not included</b> in the final bill.</div>)}

        <div className="pd-h">3 · Final billing summary</div>
        <PremiumSummary sm={sm} pendingLabel={hasAdds ? 'Additional work total (for your approval)' : undefined} />
        <div className="pd-note" style={{ marginTop: 10 }}><div className="pd-k">Please note</div>{NOTICE}</div>

        <div className="pd-h">4 · Client approval and signature</div>

        {signed && wf.conf_mode === 'declined' ? (
          <div className="alert err"><b>The client declined the job</b> — {wf.conf_name}, {fmtDateTime(wf.conf_at)}{wf.conf_notes ? `: ${wf.conf_notes}` : ''}. No work was started and nothing is billed.</div>
        ) : signed ? (
          <div className="card" style={{ padding: 14 }}>
            <b>Approved and signed</b>
            <dl className="kv" style={{ marginTop: 8 }}><dt>Client</dt><dd>{wf.conf_name}</dd><dt>Date & time</dt><dd>{fmtDateTime(wf.conf_at)}</dd><dt>Location</dt><dd>{wf.conf_lat !== undefined ? `${wf.conf_lat}, ${wf.conf_lng}` : wf.conf_gps_note ?? '—'}</dd><dt>Device</dt><dd>{wf.conf_device || '—'}</dd></dl>
            {wf.conf_signature && <img src={wf.conf_signature} alt="Client signature" style={{ maxHeight: 90, border: '1px solid var(--line)', borderRadius: 6 }} />}
            <div className="row" style={{ marginTop: 10 }}><IncludeImagesToggle target={[...(q ? [{ quotation_id: q.id }] : []), ...approved.map((v) => ({ variation_id: v.id }))]} checked={pdfImg} onChange={setPdfImg} /><button className="btn" onClick={() => attempt(() => conformePdf(db, job, { includeImages: pdfImg }))}>Download scope &amp; final quote (PDF)</button></div>
          </div>
        ) : run ? (
          <div className="cractions">
            {!mode && <>
              <button className="btn primary lg" disabled={revision || !!block} onClick={() => setMode('approve')}>{currentRejected ? 'Approve Original Quotation and Sign' : 'Approve Final Quote and Sign'}</button>
              {hasAdds && <button className="btn lg" onClick={() => setMode('decline')}>Decline Additional Work</button>}
              {hasAdds && <button className="btn lg" onClick={() => setMode('revise')}>Request Revision</button>}
            </>}
            {block && !mode && <div className="alert warn">
              This quotation is being finalized by TopMop management. The client can sign as soon as it is ready.
              <details style={{ marginTop: 8 }}><summary className="small" style={{ cursor: 'pointer' }}>For TopMop staff — why and what to do</summary>
              <div className="small" style={{ marginTop: 6 }}>{block}</div>
              <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                {discReq?.status === 'Approved' && <button className="btn primary" onClick={() => attempt(() => applyDiscount(discReq.id), 'Discount applied — the client can now sign the revised amount')}>Apply discount to the final bill</button>}
                {discReq?.status === 'Applied' && canApproveDisc && <button className="btn primary" onClick={() => attempt(() => decideDiscount(discReq.id, { approve: true, note: 'Re-approved on the revised total' }), 'Discount re-approved on the revised total')}>Re-approve the discount on this total</button>}
                {discReq?.status === 'Pending Admin Approval' && !canApproveDisc && <span className="small">Ask the Owner / Admin to approve it.</span>}
              </div></details>
            </div>}
            {currentRejected && !mode && run && <button className="btn danger lg" onClick={() => setDeclining(true)}>Client declines the job</button>}
            {revision && !mode && <div className="small muted">Present the updated additional work again before the client can sign.</div>}
            {mode === 'approve' && (
              <div className="stack card" style={{ padding: 14 }}>
                <b>Client approval{hasAdds ? ` — final total ${money(sm.finalTotal)}` : ''}</b>
                <Field label="Client name" required><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
                <div><div className="small muted" style={{ fontWeight: 600, marginBottom: 6 }}>Client signature</div><SignaturePad value={sig} onChange={setSig} /></div>
                <Toggle checked={agree} onChange={setAgree}>{hasAdds ? 'I have reviewed the original quotation, the additional work and the final bill, and I approve them.' : 'I have reviewed the quotation and I agree to its scope, rates and terms.'}</Toggle>
                {needsCount && <Toggle checked={panelsOk} onChange={setPanelsOk}>No panel count needed — the panels are as quoted and there are none beyond the quotation.</Toggle>}
                <div className="small muted">Date, time, device and GPS location are recorded when you tap Approve.</div>
                <div className="row"><button className="btn lg" onClick={() => setMode(null)}>Back</button><button className="btn primary lg" disabled={busy} onClick={doApprove}>{busy ? 'Saving…' : 'Approve & Sign'}</button></div>
              </div>
            )}
            {mode === 'decline' && (
              <div className="stack card" style={{ padding: 14 }}>
                <b>Decline additional work</b><div className="small muted">The additional work is removed from the final bill and kept on record as offered and declined. You can then sign the original quotation.</div>
                <Field label="Client name" required><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
                <Field label="Reason (optional)"><input value={reason} onChange={(e) => setReason(e.target.value)} /><PresetChips replace options={DECLINE} value={reason} onChange={setReason} /></Field>
                <div className="row"><button className="btn lg" onClick={() => setMode(null)}>Back</button><button className="btn danger lg" disabled={busy} onClick={doDecline}>Decline additional work</button></div>
              </div>
            )}
            {mode === 'revise' && (
              <div className="stack card" style={{ padding: 14 }}>
                <b>Request revision</b><div className="small muted">The final quote stays open. The Team Leader updates the additional work and presents it again.</div>
                <Field label="What should change?" required><textarea value={reason} onChange={(e) => setReason(e.target.value)} /><PresetChips replace options={REVISE} value={reason} onChange={setReason} /></Field>
                <div className="row"><button className="btn lg" onClick={() => setMode(null)}>Back</button><button className="btn navy lg" onClick={doRevise}>Send revision request</button></div>
              </div>
            )}
          </div>
        ) : <div className="alert info">Only the Team Leader or a manager can record the client's decision.</div>}
      </div></div>
    </div>
  );
}
