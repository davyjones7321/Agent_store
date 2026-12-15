const zero = { rate_pct: null, amount_paise: 0 };

export function invoice(pages = 1) {
  return {
    supplier: { legal_name: "Fabricated Supplier", gstin: "27AAAAA0000A1Z0", state_code: "27" },
    buyer: { legal_name: "Fabricated Buyer", gstin: "27BBBBB0000B1Z0", state_code: "27" },
    invoice_number: "TEST-001", invoice_date: "2026-12-01", place_of_supply: "27", currency: "INR", pages,
    items: [{
      description: "Fabricated row", hsn_sac: "0012", qty: "1", taxable_paise: 10000,
      cgst: zero, sgst: { ...zero, local_tax_kind: null }, igst: zero, cess: zero,
    }],
    totals: {
      taxable_paise: 10000, cgst_paise: 0, sgst_paise: 0, igst_paise: 0, cess_paise: 0,
      other_charges_paise: 0, discount_paise: 0, round_off_paise: 0, grand_total_paise: 10000,
    },
    checks: [{ code: "grand_total", field_path: "/totals/grand_total_paise", status: "pass" }],
    evidence: [{ field_path: "/invoice_number", page: 1, span_id: "fabricated-1" }],
    pipeline_version: "invoice-offline-v1", schema_version: 1,
  };
}

function makePdf(pages) {
  const lines = [
    "Sample GST Invoice TEST-001  2026-12-01",
    "Fabricated Supplier  27AAAAA0000A1Z0",
    "Fabricated Buyer  27BBBBB0000B1Z0",
    "Place of supply 27",
    "Fabricated row  HSN 0012  Qty 1  INR 100.00",
    "CGST 0.00  SGST 0.00  IGST 0.00  Cess 0.00",
    "Grand total INR 100.00",
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const kids = [];
  for (let page = 1; page <= pages; page++) {
    const pageId = objects.length + 1;
    const pageLines = page === 1 ? lines : [`Fabricated invoice TEST-001 continuation page ${page}`];
    const stream = `BT /F1 12 Tf 18 TL 40 780 Td ${pageLines.map(line => `(${line}) Tj`).join(" T* ")} ET\n`;
    kids.push(`${pageId} 0 R`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`;
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdf.length;
  const size = objects.length + 1;
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Root 1 0 R /Size ${size} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

export const fixturePdf = makePdf(1);
export const fixtureThreePagePdf = makePdf(3);
