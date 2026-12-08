"""Read archive members in memory, with exact path and CRC checks."""
import base64
import io
import json
import stat
import sys
import zipfile


def inspect(data):
    results = []
    seen = set()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        total = 0
        for info in archive.infolist():
            name = info.orig_filename
            components = name.rstrip('/').split('/')
            if (not name or name.startswith('/') or '\\' in name or ':' in name or
                    any(part in ('', '.', '..') for part in components) or
                    any(ord(character) < 32 for character in name) or
                    stat.S_ISLNK(info.external_attr >> 16) or name.rstrip('/').casefold() in seen):
                results.append({'path': name, 'error': 'Ambiguous, escaping, or unsupported archive member path.'})
                continue
            seen.add(name.rstrip('/').casefold())
            if info.is_dir():
                continue
            total += info.file_size
            if total > 95 * 1024 * 1024:
                results.append({'path': name, 'error': 'Archive exceeds local inspection size limit.'})
                continue
            try:
                results.append({'path': name, 'data': base64.b64encode(archive.read(info)).decode('ascii')})
            except Exception as error:
                results.append({'path': name, 'error': str(error)})
    return results


try:
    print(json.dumps({'members': inspect(sys.stdin.buffer.read())}))
except Exception as error:
    print(json.dumps({'error': str(error)}))
