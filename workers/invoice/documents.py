"""Bounded PDF/image decoding and coordinate extraction."""

from contextlib import closing
from io import BytesIO
from math import ceil, isfinite
from pathlib import Path
import hashlib
import os
import re
import zlib

from PIL import Image, ImageOps
from pypdf import PdfReader
from pypdf.errors import PyPdfError
from pypdf.generic import ArrayObject, ContentStream, DictionaryObject, IndirectObject, NameObject, StreamObject
import pypdfium2 as pdfium
from pypdfium2 import raw

from extract import Review, Unsupported


MAX_BYTES = 5 * 1024 * 1024
MAX_PAGE_PIXELS = 12_000_000
MAX_DOCUMENT_PIXELS = 40_000_000
MAX_STREAM_BYTES = 256 * 1024 * 1024
MAX_CHARS = 30_000
RENDER_SCALE = 2
TESSDATA_SHA256 = "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2"
FORBIDDEN_KEYS = {
    "/A", "/AA", "/OpenAction", "/JS", "/JavaScript", "/EmbeddedFiles", "/EF", "/AF",
    "/AcroForm", "/XFA", "/Annots", "/URI", "/F", "/FFilter", "/FDecodeParms", "/Ref",
    "/Collection", "/OPI", "/Requirements", "/RichMediaContent", "/XRefStm", "/Prev",
}
FORBIDDEN_NAMES = {
    "/Action", "/JavaScript", "/Launch", "/Filespec", "/EmbeddedFile", "/GoToR", "/GoToE",
    "/SubmitForm", "/ImportData", "/Rendition", "/RichMedia", "/ObjStm", "/XRef", "/Form",
}
SIMPLE_TEXT_OPS = {b"BT", b"ET", b"Tf", b"TL", b"Td", b"TD", b"T*", b"Tj", b"TJ"}
STANDARD_FONTS = {"/Helvetica", "/Helvetica-Bold", "/Times-Roman", "/Times-Bold", "/Courier", "/Courier-Bold"}


def normal_bbox(box, width, height):
    left, top, right, bottom = box
    if not all(isfinite(value) for value in box) or not (0 <= left < right <= width and 0 <= top < bottom <= height):
        raise Review("invalid_source_bbox")
    result = [round(left / width, 6), round(top / height, 6),
              round(right / width, 6), round(bottom / height, 6)]
    if result[0] >= result[2] or result[1] >= result[3]:
        raise Review("invalid_source_bbox")
    return result


def line_text(value):
    if len(value) > 4096 or any(not (char.isprintable() or char in "\t\r\n") for char in value):
        raise Review("unreadable_source_text")
    return " ".join(value.split())


def pixel_count(width, height):
    if not all(isfinite(dim) and 0 < dim <= 12_000 for dim in (width, height)):
        raise Unsupported("image_dimensions")
    count = ceil(width) * ceil(height)
    if count > MAX_PAGE_PIXELS:
        raise Unsupported("image_dimensions")
    return count


def ocr(image, tessdata):
    if image.getextrema() == ((255, 255), (255, 255), (255, 255)):
        return []
    weights = Path(tessdata) / "eng.traineddata" if tessdata else None
    if not weights or not weights.is_file() or weights.stat().st_size > 5 * 1024 * 1024:
        raise Review("ocr_unavailable")
    if hashlib.sha256(weights.read_bytes()).hexdigest() != TESSDATA_SHA256:
        raise Review("ocr_unavailable")
    os.environ["OMP_THREAD_LIMIT"] = "2"
    from tesserocr import OEM, PSM, RIL, PyTessBaseAPI

    with PyTessBaseAPI(path=str(weights.parent), lang="eng", oem=OEM.LSTM_ONLY, psm=PSM.SINGLE_COLUMN) as engine:
        engine.SetImage(image)
        engine.Recognize()
        cursor = engine.GetIterator()
        lines = []
        remaining = MAX_CHARS
        while cursor is not None:
            text = line_text(cursor.GetUTF8Text(RIL.TEXTLINE) or "")
            remaining -= len(text) + 1
            if remaining < 0:
                raise Review("source_text_limit")
            if text:
                if cursor.Confidence(RIL.TEXTLINE) < 85:
                    raise Review("low_ocr_confidence")
                lines.append((text, normal_bbox(cursor.BoundingBox(RIL.TEXTLINE), *image.size)))
            if not cursor.Next(RIL.TEXTLINE):
                break
        if not lines:
            raise Review("no_readable_text")
        return lines


def scan_jpeg(data):
    # Walk JPEG markers, skipping metadata and byte-stuffed entropy data.
    # Pillow can fall back from a damaged MPO index to a single JPEG.
    position, in_scan, has_scan = 2, False, False
    while position < len(data):
        if in_scan:
            position = data.find(b"\xff", position)
        if position < 0 or data[position] != 255:
            break
        while position < len(data) and data[position] == 255:
            position += 1
        if position == len(data):
            break
        marker = data[position]
        position += 1
        if in_scan and (marker == 0 or 0xD0 <= marker <= 0xD7):
            continue
        if marker == 0xD9 and has_scan and position == len(data):
            return
        if marker in (0, 1) or 0xD0 <= marker <= 0xD9 or position + 2 > len(data):
            break
        length = int.from_bytes(data[position:position + 2], "big")
        if length < 2 or position + length > len(data):
            break
        if marker == 0xE2 and length >= 6 and data[position + 2:position + 6] == b"MPF\0":
            raise Unsupported("unsupported_image_frames")
        in_scan = marker == 0xDA
        has_scan |= in_scan
        position += length
    raise Unsupported("invalid_jpeg_container")


def image_lines(data, expected, tessdata):
    Image.MAX_IMAGE_PIXELS = MAX_PAGE_PIXELS
    if expected == "JPEG":
        scan_jpeg(data)
    with Image.open(BytesIO(data), formats=[expected]) as image:
        pixel_count(*image.size)
        if image.format != expected or getattr(image, "n_frames", 1) != 1 or getattr(image, "is_animated", False):
            raise Unsupported("unsupported_image_frames")
        image.verify()
    with Image.open(BytesIO(data), formats=[expected]) as image:
        image.load()
        # Use the displayed orientation as the coordinate system.
        with ImageOps.exif_transpose(image) as oriented, oriented.convert("RGBA") as rgba:
            with Image.new("RGB", rgba.size, "white") as rgb, rgba.getchannel("A") as alpha:
                rgb.paste(rgba, mask=alpha)
                return ocr(rgb, tessdata)


def check_stream(obj, remaining):
    if "/DecodeParms" in obj:
        raise Unsupported("unsupported_pdf_filter")
    data = obj._data  # The pinned pypdf version exposes encoded bytes here.
    encoding = obj.get("/Filter")
    if isinstance(encoding, IndirectObject):
        encoding = encoding.get_object()
    if encoding == "/FlateDecode":
        decoder = zlib.decompressobj()
        count = 0
        for start in range(0, len(data), 65536):
            chunk = data[start:start + 65536]
            while chunk:
                count += len(decoder.decompress(chunk, min(1024 * 1024, remaining - count + 1)))
                if count > remaining:
                    raise Unsupported("decoded_stream_limit")
                chunk = decoder.unconsumed_tail
        if not decoder.eof or decoder.unused_data:
            raise Unsupported("invalid_pdf_stream")
    elif encoding == "/DCTDecode" and obj.get("/Subtype") == "/Image":
        if not data.startswith(b"\xff\xd8\xff"):
            raise Unsupported("invalid_pdf_stream")
        scan_jpeg(data)
        with Image.open(BytesIO(data), formats=["JPEG"]) as image:
            count = pixel_count(*image.size) * 4
    elif encoding is None:
        count = len(data)
    else:
        raise Unsupported("unsupported_pdf_filter")
    if obj.get("/Subtype") == "/Image":
        count = max(count, pixel_count(int(obj["/Width"]), int(obj["/Height"])) * 4)
    if count > remaining:
        raise Unsupported("decoded_stream_limit")
    return count


def inspect_pdf(data, max_pages):
    # The baseline accepts conventional cross-reference tables. Reject hybrid
    # and incremental files before pypdf could decode a cross-reference stream.
    start = re.search(rb"startxref\s+(\d{1,8})\s+%%EOF\s*\Z", data)
    if not start or not re.match(rb"xref[\r\n\x20]", data[int(start[1]):int(start[1]) + 5]):
        raise Unsupported("unsupported_pdf_structure")
    names = re.finditer(rb"/([^\x00\s()<>\[\]{}/%]+)", data)
    for name in names:
        decoded = re.sub(rb"#([0-9a-fA-F]{2})", lambda match: bytes([int(match[1], 16)]), name[1])
        if decoded in {b"XRefStm", b"Prev"}:
            raise Unsupported("unsupported_pdf_structure")

    reader = PdfReader(BytesIO(data), strict=True, xref_rebuild_maximum_entries=20_000)
    if reader.is_encrypted:
        raise Unsupported("encrypted_pdf")
    refs = [(generation, identifier) for generation, group in reader.xref.items() for identifier in group if identifier]
    if len(refs) > 20_000:
        raise Unsupported("pdf_object_limit")
    stack = [reader.trailer, *(IndirectObject(identifier, generation, reader) for generation, identifier in refs)]
    seen = set()
    stream_sizes = {}
    remaining = MAX_STREAM_BYTES
    simple_fonts = True
    while stack:
        obj = stack.pop()
        if isinstance(obj, IndirectObject):
            key = (obj.generation, obj.idnum)
            if key not in seen:
                seen.add(key)
                stack.append(obj.get_object())
        elif isinstance(obj, DictionaryObject):
            if FORBIDDEN_KEYS.intersection(obj):
                raise Unsupported("active_or_external_pdf")
            if obj.get("/Type") == "/Font" and (
                obj.get("/Subtype") != "/Type1" or obj.get("/BaseFont") not in STANDARD_FONTS or
                any(k in obj for k in ("/Encoding", "/ToUnicode", "/FontDescriptor", "/Widths"))
            ):
                simple_fonts = False
            if isinstance(obj, StreamObject):
                size = check_stream(obj, remaining)
                stream_sizes[id(obj)] = size
                remaining -= size
            stack.extend(obj.values())
        elif isinstance(obj, ArrayObject):
            stack.extend(obj)
        elif isinstance(obj, NameObject) and obj in FORBIDDEN_NAMES:
            raise Unsupported("active_or_external_pdf")

    # Bound the page tree before flattening it and reject repeated/cyclic kids.
    pending, seen_pages, count = [reader.root_object.raw_get("/Pages")], set(), 0
    while pending:
        ref = pending.pop()
        if not isinstance(ref, IndirectObject) or (ref.idnum, ref.generation) in seen_pages:
            raise Unsupported("invalid_pdf_page_tree")
        seen_pages.add((ref.idnum, ref.generation))
        node = ref.get_object()
        if node.get("/Type") == "/Pages":
            pending.extend(node["/Kids"])
        elif node.get("/Type") == "/Page":
            count += 1
            if count > max_pages:
                raise Unsupported("page_limit_exceeded")
        else:
            raise Unsupported("invalid_pdf_page_tree")
    if not count or count != len(reader.pages):
        raise Unsupported("invalid_pdf_page_tree")

    simple_pages = []
    for page in reader.pages:
        content = page.get("/Contents")
        if isinstance(content, IndirectObject):
            content = content.get_object()
        if content is None:
            simple_pages.append(True)
        else:
            streams = content if isinstance(content, ArrayObject) else [content]
            resolved = [item.get_object() for item in streams]
            if any(not isinstance(item, StreamObject) or "/Subtype" in item for item in resolved):
                raise Unsupported("invalid_pdf_page_stream")
            if sum(stream_sizes[id(item)] for item in resolved) > 2 * 1024 * 1024:
                raise Unsupported("decoded_stream_limit")
            operations = ContentStream(content, reader).operations
            if any(op == b"INLINE IMAGE" for _, op in operations):
                raise Unsupported("unsupported_inline_pdf_image")
            simple_pages.append(simple_fonts and all(op in SIMPLE_TEXT_OPS for _, op in operations))
    return simple_pages


def text_lines(page):
    left, bottom, right, top = page.get_bbox()
    width, height = right - left, top - bottom
    result, chars, boxes = [], [], []
    ordered_glyphs = True

    def flush():
        nonlocal ordered_glyphs
        text = line_text("".join(chars))
        if text:
            if not boxes:
                raise Review("missing_source_bbox")
            box = (min(b[0] for b in boxes) - left, top - max(b[3] for b in boxes),
                   max(b[2] for b in boxes) - left, top - min(b[1] for b in boxes))
            ordered_glyphs &= all(a[0] + a[2] < b[0] + b[2] for a, b in zip(boxes, boxes[1:]))
            result.append((text, normal_bbox(box, width, height)))
        chars.clear()
        boxes.clear()

    with closing(page.get_textpage()) as textpage:
        count = textpage.count_chars()
        if not 0 <= count <= MAX_CHARS:
            raise Review("source_text_limit")
        for index in range(count):
            char = chr(raw.FPDFText_GetUnicode(textpage, index))
            if char in "\r\n":
                flush()
            else:
                chars.append(char)
                if not char.isspace():
                    boxes.append(textpage.get_charbox(index))
        flush()
    return result, ordered_glyphs


def pdf_lines(data, max_pages, tessdata):
    simple = inspect_pdf(data, max_pages)
    with closing(pdfium.PdfDocument(data)) as document:
        if len(document) != len(simple):
            raise Unsupported("pdf_page_count_disagreement")
        if sum(pixel_count(*(dim * RENDER_SCALE for dim in document.get_page_size(i)))
               for i in range(len(simple))) > MAX_DOCUMENT_PIXELS:
            raise Unsupported("document_pixel_limit")
        result = []
        seen_text = set()
        for index, is_simple in enumerate(simple):
            with closing(document[index]) as page:
                lines, ordered_glyphs = text_lines(page)
                boxes = [bbox for _, bbox in lines]
                ordered = all(a[3] <= b[1] for a, b in zip(boxes, boxes[1:]))
                # Compressed, rotated, overlapping, or graphical pages need
                # visual agreement before their text can authorise capture.
                if not is_simple or page.get_rotation() or not ordered or not ordered_glyphs or not lines:
                    with closing(page.render(scale=RENDER_SCALE, grayscale=True)) as bitmap:
                        with bitmap.to_pil().convert("RGB") as image:
                            visible = ocr(image, tessdata)
                    if lines and [text for text, _ in lines] != [text for text, _ in visible]:
                        raise Review("text_layer_disagreement")
                    lines = visible
                if lines:
                    page_text = tuple(text for text, _ in lines)
                    if page_text in seen_text:
                        raise Review("duplicate_source_page")
                    seen_text.add(page_text)
                result.append(lines)
        return result


def validate_png_container(data):
    offset = 8  # PNG signature
    while offset + 12 <= len(data):
        length = int.from_bytes(data[offset:offset + 4], "big")
        kind = data[offset + 4:offset + 8]
        offset += length + 12  # Length, type, chunk data and CRC.
        if kind == b"IEND":
            if length == 0 and offset == len(data) and data[offset - 4:offset] == b"\xae\x42\x60\x82":
                return
            break
        if kind in {b"acTL", b"fcTL", b"fdAT"}:
            raise Unsupported("unsupported_image_frames")
    raise Unsupported("invalid_png_container")


def read_document(data, media, max_pages, tessdata):
    if not data or len(data) > MAX_BYTES:
        raise Unsupported("input_size")
    if not 1 <= max_pages <= 5:
        raise Unsupported("page_limit")
    try:
        if media == "application/pdf" and data.startswith(b"%PDF-"):
            return pdf_lines(data, max_pages, tessdata)
        if media == "image/png" and data.startswith(b"\x89PNG\r\n\x1a\n"):
            validate_png_container(data)
            return [image_lines(data, "PNG", tessdata)]
        if media == "image/jpeg" and data.startswith(b"\xff\xd8\xff"):
            return [image_lines(data, "JPEG", tessdata)]
    except (PyPdfError, pdfium.PdfiumError, Image.DecompressionBombError, OSError, ValueError,
            KeyError, IndexError, TypeError, OverflowError, RecursionError, zlib.error) as error:
        raise Unsupported("invalid_document") from error
    raise Unsupported("media_type_mismatch")
