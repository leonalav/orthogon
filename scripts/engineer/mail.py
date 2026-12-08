"""Read RFC 5322 mail using the standard library MIME parser."""

import base64
from email import policy
from email.parser import BytesParser
from email.utils import parsedate_to_datetime
import json
import re
import sys


ID = re.compile(r"<[^<>\s]+>")
LINE = re.compile(r"[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$")
MAX_MIME_DEPTH = 40


def header(message, name):
    try:
        value = message.get(name)
        return str(value) if value is not None else None
    except (ValueError, LookupError, IndexError):
        return None


def source_date(message):
    result = {"locator": {"mimePart": "1", "header": "Date"}}
    raw = next((value for name, value in message.raw_items() if name.lower() == "date"), None)
    if raw is not None:
        result["raw"] = raw
        try:
            parsed = parsedate_to_datetime(raw)
            if parsed.tzinfo is not None:
                result["iso"] = parsed.isoformat()
        except (TypeError, ValueError, OverflowError):
            pass
    return result


def decode_attachment(part):
    transfer = (header(part, "Content-Transfer-Encoding") or "").strip().lower()
    payload = part.get_payload()
    if part.is_multipart():
        if (part.get_content_type() == "message/rfc822" and transfer == "base64"
                and len(payload) == 1 and not payload[0].keys()):
            payload = payload[0].get_payload()
        else:
            # Reserializing an unencoded structured attachment would change its bytes.
            raise ValueError("structured MIME attachment lacks a byte payload")
    if transfer == "base64":
        return base64.b64decode(re.sub(r"[ \t\r\n]", "", payload), validate=True)
    if transfer not in {"", "7bit", "8bit", "binary", "quoted-printable"}:
        raise ValueError("unknown MIME transfer encoding")
    payload = part.get_payload(decode=True)
    if not isinstance(payload, bytes):
        raise ValueError("missing MIME payload")
    return payload


def extract(message):
    records = []
    diagnostics = []
    attachments = []
    sent = source_date(message)
    metadata = {
        "subject": header(message, "Subject"),
        "from": header(message, "From"),
        "messageId": next(iter(ID.findall(header(message, "Message-ID") or "")), None),
        "references": ID.findall(header(message, "References") or ""),
        "inReplyTo": ID.findall(header(message, "In-Reply-To") or ""),
        "sent": sent,
    }

    def diagnostic(part, description):
        diagnostics.append({"locator": {"mimePart": part}, "message": description})

    def visit(part, number, depth, body_selection=True):
        if depth > MAX_MIME_DEPTH:
            diagnostic(number, "MIME nesting exceeds the supported depth.")
            return
        for defect in part.defects:
            diagnostic(number, "Malformed MIME structure (" + type(defect).__name__ + ").")
        name = part.get_filename()
        content_type = part.get_content_type()
        if name is not None or part.get_content_disposition() == "attachment":
            try:
                payload = decode_attachment(part)
                attachments.append({"name": name or "attachment", "mimePart": number, "mediaType": content_type,
                                    "encoded": base64.b64encode(payload).decode("ascii")})
            except (ValueError, TypeError, UnicodeError):
                diagnostic(number, "Malformed or unsupported MIME attachment data.")
        elif part.is_multipart():
            if body_selection is True and content_type in {"multipart/alternative", "multipart/related"}:
                body_selection = part.get_body(preferencelist=("plain", "html"))
            if part.get_content_maintype() == "message":
                body_selection = None
            for idx, nested in enumerate(part.iter_parts(), 1):
                visit(nested, f"{number}.{idx}", depth + 1, body_selection)
        elif ((body_selection is True or body_selection is part) and content_type in {"text/plain", "text/html"}):
            try:
                body = decode_attachment(part).decode(part.get_content_charset() or "ascii", errors="strict")
            except (ValueError, TypeError, UnicodeError, LookupError):
                diagnostic(number, "Unreadable MIME body charset or transfer encoding.")
                return
            for idx, line in enumerate(LINE.findall(body), 1):
                region = "quote" if re.match(r"^[ \t]*>", line) else "body"
                if content_type == "text/html":
                    region = "html"
                line_number = len(records) + 1
                locator = {"line": line_number, "mimePart": number, "region": region}
                if line_number != idx:
                    locator["partLine"] = idx
                records.append({"kind": "text", "locator": locator, "text": line})

    visit(message, "1", 0)
    return {"status": "partial" if diagnostics else "extracted", "email": metadata, "lineCount": len(records),
            "dates": {"sent": sent["iso"]} if "iso" in sent else {}, "records": records,
            "diagnostics": diagnostics, "attachments": attachments}


def main():
    try:
        message = BytesParser(policy=policy.default).parsebytes(sys.stdin.buffer.read())
        result = extract(message)
    except (ValueError, LookupError, RecursionError):
        result = {"status": "failed", "records": [], "diagnostics": [{"message": "Malformed RFC 5322 email."}]}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
