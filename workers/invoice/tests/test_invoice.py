from decimal import Decimal
from io import BytesIO
import os
import unittest

from pypdf import PdfReader, PdfWriter

from evidence import verify_source
from extract import Review, map_invoice, valid_gstin
from fixtures import (
    HEADER, NOTE, RCM_APPLICABLE_NOTE, RCM_DECLARATION, RCM_FLAG_NOTE, RCM_SUBJECT_NOTE,
    REVERSE_CHARGE_NOTE, ROW, TOTALS, pdf, raster,
)
from worker import process


def read_pdf(pages, max_pages=5):
    return process(pdf(pages), "application/pdf", max_pages)


class InvoiceTest(unittest.TestCase):
    def test_one_page_with_inert_instruction(self):
        completion = read_pdf([HEADER + [NOTE] + ROW + TOTALS])
        self.assertEqual(completion["outcome"], "accepted", completion)
        result = completion["result"]
        self.assertEqual(result["pages"], 1)
        self.assertEqual(result["totals"]["grand_total_paise"], 11800)
        self.assertEqual(result["items"][0]["qty"], "2")
        self.assertNotIn(NOTE, str(result))
        evidence = next(item for item in result["evidence"] if item["field_path"] == "/invoice_number")
        self.assertEqual(evidence["page"], 1)
        left, top, right, bottom = evidence["bbox"]
        self.assertTrue(0.06 < left < right < 0.5 and 0.24 < top < bottom < 0.30)

    def test_three_physical_pages_include_blank(self):
        pages = [HEADER + ROW, [], TOTALS]
        completion = read_pdf(pages)
        self.assertEqual(completion["outcome"], "accepted", completion)
        self.assertEqual(completion["result"]["pages"], 3)
        evidence = {item["field_path"]: item["page"] for item in completion["result"]["evidence"]}
        self.assertEqual(evidence["/totals/grand_total_paise"], 3)
        self.assertEqual(read_pdf(pages, 2)["outcome"], "unsupported")

    def test_unrelated_notes_page(self):
        self.assertEqual(read_pdf([HEADER + ROW + TOTALS, [NOTE]]), {
            "outcome": "unsupported", "reason_codes": ["unattributed_invoice_page"],
        })

    def test_reverse_charge_parses_the_trimmed_value(self):
        for flag in ("Reverse Charge: No", "Reverse Charge:No", "RCM: No", "Note: RCM: No",
                     "Note: Reverse charge: Not applicable.", "Note: RCM applicable: No",
                     "RCM applicable - Not applicable", "Note: Payment terms: 30 days. RCM: No."):
            with self.subTest(flag=flag):
                completion = read_pdf([HEADER + [flag] + ROW + TOTALS])
                self.assertEqual(completion["outcome"], "accepted", completion)
        self.assertEqual(read_pdf([HEADER + ["Reverse Charge: Yes"] + ROW + TOTALS]), {
            "outcome": "unsupported", "reason_codes": ["excluded_invoice_class"],
        })

    def test_reverse_charge_note_overrides_a_negative_flag(self):
        prefix = HEADER + ["Reverse Charge: No"] + ROW + TOTALS
        self.assertEqual(read_pdf([prefix + [REVERSE_CHARGE_NOTE]]), {
            "outcome": "unsupported", "reason_codes": ["excluded_invoice_class"],
        })
        self.assertEqual(read_pdf([prefix + ["Note: Reverse charge does not apply."]])["outcome"], "accepted")
        for declaration in (RCM_DECLARATION, f"Note: {RCM_DECLARATION}", RCM_FLAG_NOTE,
                            RCM_APPLICABLE_NOTE, RCM_SUBJECT_NOTE, "Note: RCM - Yes",
                            "Note: RCM applicable: Yes", "Note: RCM: No. RCM: Yes."):
            with self.subTest(declaration=declaration):
                self.assertEqual(read_pdf([prefix + [declaration]]), {
                    "outcome": "unsupported", "reason_codes": ["excluded_invoice_class"],
                })

    def test_png_must_end_at_its_first_parsed_iend(self):
        image = raster()
        self.assertEqual(process(image * 2, "image/png", 1), {
            "outcome": "unsupported", "reason_codes": ["invalid_png_container"],
        })

    def test_math_tolerance_and_source_evidence(self):
        for printed, outcome in (("118.01", "accepted"), ("118.02", "needs_review")):
            result = read_pdf([HEADER + ROW + TOTALS[:-1] + [f"Grand Total: {printed}"]])
            self.assertEqual(result["outcome"], outcome, result)
        result = read_pdf([HEADER[:-2] + HEADER[-1:] + ROW + TOTALS])
        self.assertEqual(result, {"outcome": "needs_review", "reason_codes": ["missing_source_evidence"]})
        result = read_pdf([HEADER + ROW + ROW + TOTALS])
        self.assertEqual(result["outcome"], "needs_review")

    def test_exact_decimal_rates_and_signed_adjustments(self):
        row = ROW[:-2] + ["CGST: 9.00 @ 9.005%", "SGST: 9.00 @ 9%"]
        totals = TOTALS[:-1] + ["Other Charges: 0.30", "Discount: 0.14", "Round Off: -0.16", TOTALS[-1]]
        result = read_pdf([HEADER + row + totals])
        self.assertEqual(result["outcome"], "accepted", result)
        self.assertEqual(Decimal(result["result"]["items"][0]["cgst"]["rate_pct"]), Decimal("9.005"))
        self.assertEqual(result["result"]["totals"]["round_off_paise"], -16)

    def test_gstin_and_state(self):
        self.assertTrue(valid_gstin("27AAAAA1233A1ZP"))
        self.assertFalse(valid_gstin("27AAAAA1233A1Z0"))
        lines = [line.replace("Supplier State: 27", "Supplier State: 29") for line in HEADER]
        result = read_pdf([lines + ROW + TOTALS])
        self.assertEqual(result["reason_codes"], ["gstin_or_state_mismatch"])

    def test_rejected_inputs(self):
        single = pdf([HEADER + ROW + TOTALS])
        writer = PdfWriter(clone_from=PdfReader(BytesIO(single)))
        writer.encrypt("fabricated")
        encrypted = BytesIO()
        writer.write(encrypted)
        fixture = [
            (single, "image/png"),
            (b"%PDF-1.7\n", "application/pdf"),
            (pdf([[]] * 6), "application/pdf"),
            (encrypted.getvalue(), "application/pdf"),
            (pdf([HEADER], catalog="/OpenAction 4 0 R", extra=("<< /S /JavaScript /JS (inert) >>",)), "application/pdf"),
            (pdf([HEADER], catalog="/Names << /EmbeddedFiles << >> >>"), "application/pdf"),
            (pdf([HEADER], page_options="/MediaBox [0 0 9999 9999]"), "application/pdf"),
            (raster(frames=2), "image/png"),
            (b"a" * (5 * 1024 * 1024 + 1), "application/pdf"),
        ]
        for index, (data, media) in enumerate(fixture):
            with self.subTest(index=index):
                self.assertEqual(process(data, media, 5)["outcome"], "unsupported")

    def test_png_and_jpeg_ocr(self):
        for media in ("PNG", "JPEG"):
            with self.subTest(media=media):
                result = process(raster(media=media), f"image/{media.lower()}", 1, os.environ.get("INVOICE_TESSDATA"))
                self.assertEqual(result["outcome"], "accepted", result)
                self.assertEqual(result["result"]["invoice_number"], "TEST-123")
                self.assertEqual(result["result"]["totals"]["grand_total_paise"], 11800)

    def test_rotated_raster_evidence_uses_display_coordinates(self):
        weights = os.environ.get("INVOICE_TESSDATA")
        upright = process(raster(), "image/png", 1, weights)
        rotated = process(raster(rotated=True), "image/png", 1, weights)
        self.assertEqual(upright["outcome"], "accepted", upright)
        self.assertEqual(rotated["outcome"], "accepted", rotated)
        self.assertEqual(upright, rotated)
        evidence = next(item for item in rotated["result"]["evidence"] if item["field_path"] == "/invoice_number")
        left, top, right, bottom = evidence["bbox"]
        # The invoice number is drawn at x=40, baseline y=622 on the 595 by 842 pt page.
        self.assertTrue(0.06 < left < right < 0.5 and 0.24 < top < bottom < 0.28, evidence)

    def test_hidden_amount_cannot_disagree_with_visible_amount(self):
        data = pdf([["Grand Total: 118.00"]], hidden_line="Grand Total: 118.02")
        result = process(data, "application/pdf", 1, os.environ.get("INVOICE_TESSDATA"))
        self.assertEqual(result, {"outcome": "needs_review", "reason_codes": ["text_layer_disagreement"]})

    def test_unaccounted_visible_lines_fail(self):
        lines = HEADER + ROW + ["An unrelated attachment"] + TOTALS
        with self.assertRaisesRegex(Review, "unmapped_source_line"):
            map_invoice([[(line, [0.1, 0.2, 0.8, 0.9]) for line in lines]])

    def test_cited_legal_name_must_match_the_source_line(self):
        pages = [[(line, [0.1, i / 30, 0.8, (i + 0.5) / 30])
                  for i, line in enumerate(HEADER + ROW + TOTALS)]]
        result = map_invoice(pages)
        verify_source(pages, result)
        result["supplier"]["legal_name"] = "Fabricated Altered Legal Name"
        with self.assertRaisesRegex(Review, "source_evidence_mismatch"):
            verify_source(pages, result)
