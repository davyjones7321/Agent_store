"""Deterministic mapping and accounting for the supported invoice layout."""

from datetime import date
from decimal import Decimal
import re


STATES = frozenset(f"{code:02}" for code in range(1, 39)) - {"25", "28"}
UTGST_STATES = {"04", "26", "31", "35", "38"}
TAXES = ("cgst", "sgst", "igst", "cess")
ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"


class Unsupported(Exception):
    pass


class Review(Exception):
    pass


def valid_gstin(value):
    if not re.fullmatch(r"[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[A-Z0-9]", value):
        return False
    digits = (ALPHABET.index(char) * (1 + index % 2) for index, char in enumerate(value[:14]))
    return value[:2] in STATES and ALPHABET[-sum(digit // 36 + digit % 36 for digit in digits) % 36] == value[-1]


def money(value):
    if not re.fullmatch(r"-?(?:[0-9]{1,11}|[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,2}(?:,[0-9]{2})+,[0-9]{3})(?:\.[0-9]{1,2})?", value) or len(value) > 18:
        raise Review("unreadable_amount")
    paise = int(Decimal(value.replace(",", "")) * 100)
    if abs(paise) > 10**12:
        raise Review("amount_out_of_range")
    return paise


def decimal_text(value, pattern):
    if not re.fullmatch(pattern, value):
        raise Review("unreadable_decimal")
    return value


HEADER = {
    "supplier": "supplier/legal_name", "supplier gstin": "supplier/gstin",
    "supplier state": "supplier/state_code", "buyer": "buyer/legal_name",
    "buyer gstin": "buyer/gstin", "buyer state": "buyer/state_code",
    "invoice number": "invoice_number", "invoice date": "invoice_date",
    "place of supply": "place_of_supply", "currency": "currency",
}
TOTALS = {
    "total taxable": "taxable", "total cgst": "cgst", "total sgst": "sgst",
    "total utgst": "sgst", "total igst": "igst", "total cess": "cess",
    "other charges": "other_charges", "discount": "discount", "round off": "round_off",
    "grand total": "grand_total",
}
ROW_FIELDS = {"hsn/sac", "qty", "taxable", *TAXES, "utgst"}
EXCLUDED_CLASSES = {"credit note", "debit note", "pro forma", "bill of supply", "export invoice", "sez invoice"}
REVERSE_CHARGE_FLAGS = {"reverse charge", "reverse-charge", "rcm"}
CLASS_FLAGS = REVERSE_CHARGE_FLAGS | {"export", "sez"}
REVERSE_CHARGE_FLAG = re.compile(
    r"\b(?:reverse[ -]charge(?: mechanism)?|rcm)(?: (?:is )?applicable)?"
    r"(?:\s*[:=]\s*|\s+[-–—]\s*)"
)
NEGATIVE_REVERSE_CHARGE_FLAG = re.compile(
    REVERSE_CHARGE_FLAG.pattern + r"(?:no|not applicable)(?=\s*(?:[.,;!?]|$))"
)
EXCLUDED_NOTE = re.compile(
    r"\b(?:reverse[ -]charge|export (?:invoice|supply)|(?:invoice|supply) for export|"
    r"sez (?:invoice|supply|unit|developer)|credit note|debit note|pro forma|bill of supply)\b"
)
NEGATIVE_REVERSE_CHARGE = re.compile(
    r"\b(?:no reverse[ -]charge|reverse[ -]charge\s*:\s*(?:no|not applicable)|"
    r"reverse[ -]charge (?:does not apply|is not applicable))\b"
)
REVERSE_CHARGE_DECLARATION = re.compile(
    r"(?:\b(?:tax|gst) (?:is )?payable (?:by (?:the )?recipient )?under "
    r"(?:rcm|reverse[ -]charge(?: mechanism)?)|\brcm (?:applies|(?:is )?applicable)|"
    r"(?:^|[.!?]\s+|\b(?:is|are) )subject to (?:rcm|reverse[ -]charge(?: mechanism)?))\b"
)


def map_invoice(pages):
    header, totals, items, evidence, checks = {}, {}, [], [], []
    title, current, local_kind, total_local_kind = False, None, None, None

    def record(target, key, value, path, page, bbox):
        if key in target:
            raise Review("duplicate_field")
        target[key] = value
        evidence.append({"field_path": "/" + path, "page": page, "bbox": bbox})

    for page, lines in enumerate(pages, 1):
        evidence_before = len(evidence)
        for text, bbox in lines:
            if text.casefold() == "tax invoice":
                if title or header or items or totals:
                    raise Unsupported("multiple_invoice_documents")
                title = True
                continue
            label, colon, value = text.partition(":")
            label, value = label.strip().casefold(), value.strip()
            note = label in {"notes", "note"}
            declaration = value.casefold() if note else text.casefold()
            if note:
                declaration = NEGATIVE_REVERSE_CHARGE_FLAG.sub("", declaration)
                if REVERSE_CHARGE_FLAG.search(declaration):
                    raise Unsupported("excluded_invoice_class")
            reverse_charge = REVERSE_CHARGE_FLAG.match(declaration) if not note else None
            if reverse_charge:
                if declaration[reverse_charge.end():].strip().removesuffix(".") not in {"no", "not applicable"}:
                    raise Unsupported("excluded_invoice_class")
                continue
            flag, _, answer = declaration.replace("=", ":", 1).partition(":")
            flag, answer = flag.strip(), answer.strip().removesuffix(".")
            negative_flag = answer == "no" or (flag in REVERSE_CHARGE_FLAGS and answer == "not applicable")
            if (label in EXCLUDED_CLASSES or (flag in CLASS_FLAGS and not negative_flag)
                    or REVERSE_CHARGE_DECLARATION.search(declaration)
                    or (note and EXCLUDED_NOTE.search(NEGATIVE_REVERSE_CHARGE.sub("", declaration)))):
                raise Unsupported("excluded_invoice_class")
            if not colon or not value:
                raise Review("unmapped_source_line")
            if note or label in CLASS_FLAGS:
                continue
            if label in HEADER and title and not items and not totals:
                path = HEADER[label]
                record(header, path, value, path, page, bbox)
            elif label == "item" and title and not totals and len(items) < 100:
                current = {}
                items.append(current)
                record(current, "description", value, f"items/{len(items)-1}/description", page, bbox)
            elif label in ROW_FIELDS and current is not None and not totals:
                root = f"items/{len(items)-1}/"
                if label in {"cgst", "sgst", "utgst", "igst", "cess"}:
                    tax = "sgst" if label == "utgst" else label
                    if tax == "sgst":
                        if local_kind and local_kind != label.upper():
                            raise Review("conflicting_local_tax")
                        local_kind = label.upper()
                        evidence.append({"field_path": "/" + root + "sgst/local_tax_kind", "page": page, "bbox": bbox})
                    amount, separator, rate = value.partition("@")
                    rate = decimal_text(rate.strip().removesuffix("%").strip(), r"[0-9]{1,3}(?:\.[0-9]{1,4})?") if separator else None
                    record(current, tax, {"amount_paise": money(amount.strip()), "rate_pct": rate},
                           root + tax + "/amount_paise", page, bbox)
                    if rate is not None:
                        evidence.append({"field_path": "/" + root + tax + "/rate_pct", "page": page, "bbox": bbox})
                else:
                    key = {"hsn/sac": "hsn_sac", "qty": "qty", "taxable": "taxable_paise"}[label]
                    parsed = money(value) if label == "taxable" else decimal_text(
                        value, r"[0-9]{1,32}" if label == "hsn/sac" else r"[0-9]{1,20}(?:\.[0-9]{1,4})?")
                    record(current, key, parsed, root + key, page, bbox)
            elif label in TOTALS and items:
                key = TOTALS[label] + "_paise"
                record(totals, key, money(value), "totals/" + key, page, bbox)
                if key == "sgst_paise":
                    total_local_kind = label.split()[-1].upper()
            else:
                raise Review("unmapped_source_line")
        if lines and len(evidence) == evidence_before:
            raise Unsupported("unattributed_invoice_page")

    if set(header) != set(HEADER.values()) or not title or not items:
        raise Review("missing_source_evidence")
    if header["currency"] != "INR":
        raise Unsupported("excluded_currency")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", header["invoice_date"]):
        raise Review("ambiguous_invoice_date")
    try:
        date.fromisoformat(header["invoice_date"])
    except ValueError as error:
        raise Review("ambiguous_invoice_date") from error
    if any(len(header[key]) > size for key, size in (
        ("supplier/legal_name", 512), ("buyer/legal_name", 512), ("invoice_number", 256)
    )):
        raise Review("field_too_long")

    parties = {}
    for role in ("supplier", "buyer"):
        party = {key: header[f"{role}/{key}"] for key in ("legal_name", "gstin", "state_code")}
        if not valid_gstin(party["gstin"]) or party["state_code"] != party["gstin"][:2]:
            raise Review("gstin_or_state_mismatch")
        parties[role] = party
        checks.append({"code": "gstin_state", "field_path": f"/{role}/gstin", "status": "pass"})

    place = header["place_of_supply"]
    if place not in STATES:
        raise Review("unknown_place_of_supply")
    interstate = place != parties["supplier"]["state_code"]
    required = {"igst"} if interstate else {"cgst", "sgst"}
    expected_kind = "UTGST" if place in UTGST_STATES else "SGST"
    if interstate and (local_kind or total_local_kind):
        # An explicitly printed zero local column is allowed, but the kind
        # must still agree with the supplier jurisdiction.
        expected_kind = "UTGST" if parties["supplier"]["state_code"] in UTGST_STATES else "SGST"
    if any(kind and kind != expected_kind for kind in (local_kind, total_local_kind)):
        raise Review("local_tax_kind_mismatch")
    checks.append({"code": "supply_tax_kind", "field_path": "/place_of_supply", "status": "pass"})
    if "cess_paise" in totals or any("cess" in item for item in items):
        required.add("cess")

    def compare(code, path, delta):
        if abs(delta) > 1:
            raise Review(code)
        check = {"code": code, "field_path": "/" + path, "status": "pass"}
        if delta == int(delta):
            check["delta_paise"] = int(delta)
        checks.append(check)

    warnings = set()
    for index, item in enumerate(items):
        if "taxable_paise" not in item or required - item.keys():
            raise Review("missing_source_evidence")
        if item["taxable_paise"] < 0:
            raise Review("negative_taxable")
        for name in ("hsn_sac", "qty"):
            if name not in item:
                warnings.add("optional_field_absent")
                item[name] = None
        for tax in TAXES:
            component = item.setdefault(tax, {"rate_pct": None, "amount_paise": 0})
            rate, amount = component["rate_pct"], component["amount_paise"]
            if amount < 0 or (tax not in required and (amount or (rate and Decimal(rate)))):
                raise Review("unexpected_tax_component")
            if tax == "sgst":
                component["local_tax_kind"] = expected_kind if tax in required or any(
                    location["field_path"] == f"/items/{index}/sgst/local_tax_kind" for location in evidence
                ) else None
            if rate is not None:
                compare("line_tax_math", f"items/{index}/{tax}/amount_paise",
                        amount - (Decimal(item["taxable_paise"]) * Decimal(rate) / 100))
            elif tax in required:
                warnings.add("optional_field_absent")

    for name in ("taxable", "grand_total", *required):
        if name + "_paise" not in totals:
            raise Review("missing_source_evidence")
    for tax in TAXES:
        field = tax + "_paise"
        totals.setdefault(field, 0)
        if totals[field] < 0 or (tax not in required and totals[field]):
            raise Review("unexpected_tax_component")
        compare("tax_bucket_sum", "totals/" + field,
                totals[field] - sum(item[tax]["amount_paise"] for item in items))
    compare("taxable_sum", "totals/taxable_paise",
            totals["taxable_paise"] - sum(item["taxable_paise"] for item in items))

    # In this layout these labels identify adjustments outside the tax base.
    # An omitted adjustment is inapplicable. Discount is a positive deduction.
    for key in ("other_charges_paise", "discount_paise", "round_off_paise"):
        totals.setdefault(key, 0)
    if min(totals[key] for key in ("other_charges_paise", "discount_paise", "grand_total_paise")) < 0:
        raise Review("ambiguous_adjustment")
    expected = (totals["taxable_paise"] + sum(totals[tax + "_paise"] for tax in TAXES)
                + totals["other_charges_paise"] - totals["discount_paise"] + totals["round_off_paise"])
    compare("grand_total_math", "totals/grand_total_paise", totals["grand_total_paise"] - expected)
    return {
        **parties, **{key: header[key] for key in ("invoice_number", "invoice_date", "place_of_supply", "currency")},
        "pages": len(pages), "items": items, "totals": totals, "evidence": evidence, "checks": checks,
        "warnings": sorted(warnings), "pipeline_version": "invoice-offline-v1", "schema_version": 1,
    }
