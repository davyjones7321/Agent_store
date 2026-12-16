"""Check mapped values against the exact source lines at their cited locations."""

from decimal import Decimal, InvalidOperation

from extract import HEADER, TOTALS, Review


def value_at(result, parts):
    value = result
    for part in parts:
        value = value[int(part)] if isinstance(value, list) else value[part]
    return value


def source_value(parts, line):
    label, _, value = line.partition(":")
    label, value = label.strip().casefold(), value.strip()
    path = "/".join(parts)
    if label in HEADER and HEADER[label] == path:
        return value
    if parts[0] == "totals" and label in TOTALS and parts[1:] == [TOTALS[label] + "_paise"]:
        return Decimal(value.replace(",", "")) * 100
    if parts[0] == "items":
        field = parts[2:]
        if (label, field) in (("item", ["description"]), ("hsn/sac", ["hsn_sac"]), ("qty", ["qty"])):
            return value
        if field == ["taxable_paise"] and label == "taxable":
            return Decimal(value.replace(",", "")) * 100
        tax = "sgst" if label == "utgst" else label
        if tax in {"cgst", "sgst", "igst", "cess"} and len(field) == 2 and field[0] == tax:
            amount, _, rate = value.partition("@")
            if field[1] == "amount_paise":
                return Decimal(amount.strip().replace(",", "")) * 100
            if field[1] == "rate_pct" and rate:
                return rate.strip().removesuffix("%").strip()
            if field[1] == "local_tax_kind" and label in {"sgst", "utgst"}:
                return label.upper()
    raise Review("source_evidence_mismatch")


def verify_source(pages, result):
    if result["pages"] != len(pages):
        raise Review("source_evidence_mismatch")
    locations = [{tuple(box): line for line, box in lines} for lines in pages]
    cited = set()
    try:
        for entry in result["evidence"]:
            path = entry["field_path"]
            page = entry["page"]
            if path in cited or not 1 <= page <= len(pages):
                raise Review("source_evidence_mismatch")
            cited.add(path)
            parts = path.removeprefix("/").split("/")
            line = locations[page - 1][tuple(entry["bbox"])]
            if value_at(result, parts) != source_value(parts, line):
                raise Review("source_evidence_mismatch")
    except (InvalidOperation, KeyError, ValueError, IndexError, TypeError) as error:
        raise Review("source_evidence_mismatch") from error
