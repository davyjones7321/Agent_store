"use client";

import { useState } from "react";

const fixtures = {
  accepted: {
    name: "Domestic B2B invoice", total: "₹118.00", state: "Accepted",
    receipt: { outcome: "accepted", billed_units: 1, charged_paise: 250, released_paise: 0 },
    result: {
      invoice_number: "DEMO-001", invoice_date: "2026-01-12", currency: "INR", pages: 1,
      taxable_paise: 10000, cgst_paise: 900, sgst_paise: 900, grand_total_paise: 11800,
      checks: [{ code: "grand_total", status: "pass", delta_paise: 0 }],
    },
  },
  review: {
    name: "Invoice with inconsistent total", total: "₹120.00", state: "Needs review",
    receipt: { outcome: "needs_review", billed_units: 0, charged_paise: 0, released_paise: 250 },
    result: { check: "Grand total", expected_paise: 11800, printed_paise: 12000, delta_paise: 200 },
  },
} as const;
type Fixture = keyof typeof fixtures;

export default function Playground() {
  const [selected,setSelected] = useState<Fixture>("accepted");
  const [revealed,setRevealed] = useState(false);
  const fixture = fixtures[selected];
  return <>
    <section className="panel">
      <div className="actions">
        <label>Fabricated sample<select value={selected} onChange={event => {
          setSelected(event.target.value as Fixture);
          setRevealed(false);
        }}>
          {Object.entries(fixtures).map(([id,item]) => <option key={id} value={id}>{item.name}</option>)}
        </select></label>
        <button type="button" className="primary" onClick={() => setRevealed(true)}>Show sample extraction</button>
      </div>
      <p className="spaced">Free preview. Pilot billing is ₹2.50 per accepted physical page.</p>
    </section>
    <div className="grid">
      <section className="panel"><h2>Source fixture</h2>
        <div className="sample"><h3>Sample supplier · DEMO-001</h3>
          <p>Bill to Sample buyer · 12 January 2026</p>
          <table><tbody>
            <tr><th scope="row">Office supplies</th><td>₹100.00</td></tr>
            <tr><th scope="row">CGST · 9%</th><td>₹9.00</td></tr>
            <tr><th scope="row">SGST · 9%</th><td>₹9.00</td></tr>
            <tr><th scope="row">Printed total</th><td className="tally">{fixture.total}</td></tr>
          </tbody></table>
        </div>
      </section>
      <section className="panel" aria-live="polite"><h2>Sample output</h2>
        {revealed ? <>
          <h3>{fixture.state}</h3><p>Simulated receipt and extracted fields</p>
          <pre>{JSON.stringify({ receipt:fixture.receipt, fields:fixture.result },null,2)}</pre>
        </> : <p>Show the sample extraction to inspect the receipt.</p>}
      </section>
    </div>
  </>;
}
