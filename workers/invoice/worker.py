"""Single-use worker protocol: media and max pages as arguments, bytes on stdin."""

import argparse
import json
import logging
import sys

from documents import MAX_BYTES, read_document
from evidence import verify_source
from extract import Review, Unsupported, map_invoice


RESULT_MAX_BYTES = 256 * 1024


def failure(outcome, code):
    return {"outcome": outcome, "reason_codes": [code]}


def process(data, media, max_pages, tessdata=None):
    try:
        pages = read_document(data, media, max_pages, tessdata)
        result = map_invoice(pages)
        verify_source(pages, result)
        return {"outcome": "accepted", "result": result}
    except Unsupported as error:
        return failure("unsupported", str(error))
    except Review as error:
        return failure("needs_review", str(error))


def main():
    logging.disable(logging.CRITICAL)
    parser = argparse.ArgumentParser()
    parser.add_argument("media", choices=("application/pdf", "image/png", "image/jpeg"))
    parser.add_argument("max_pages", type=int, choices=range(1, 6))
    parser.add_argument("--tessdata")
    parser.add_argument("--byte-length", type=int)
    options = parser.parse_args()
    length = options.byte_length
    if length is not None and not 1 <= length <= MAX_BYTES:
        completion = failure("unsupported", "input_size")
    else:
        data = sys.stdin.buffer.read(MAX_BYTES + 1 if length is None else length)
        completion = (failure("unsupported", "input_size") if length is not None and len(data) != length
                      else process(data, options.media, options.max_pages, options.tessdata))
    encoded = json.dumps(completion, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(encoded) > RESULT_MAX_BYTES:
        encoded = b'{"outcome":"needs_review","reason_codes":["result_size_limit"]}'
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    main()
