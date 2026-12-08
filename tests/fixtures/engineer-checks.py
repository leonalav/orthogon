"""Small OOXML and ZIP fixtures for deterministic hand-in tests."""
import sys
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED
from importlib.util import spec_from_file_location, module_from_spec

spec = spec_from_file_location('fixture', Path(__file__).with_name('engineer-workbooks.py'))
fixture = module_from_spec(spec)
spec.loader.exec_module(fixture)

action, target, *args = sys.argv[1:]
if action == 'workbook':
    value, cache, mode = args
    inputs = f'<sheetData><row r="1"><c r="A1"><v>{value}</v></c></row></sheetData>'
    formula = '' if mode == 'literal' else '<f>Inputs!A1*2</f>'
    stored = '' if mode == 'missing' else f'<v>{cache}</v>'
    attribute = 't="e"' if mode == 'error' else ''
    data = (f'<sheetData><row r="1"><c r="A1" {attribute}>{formula}{stored}</c>'
            '<c r="B1" t="inlineStr"><is><t>mm</t></is></c>'
            '<c r="C1"><v>20</v></c></row></sheetData>')
    fixture.make_package(target, [('Inputs', 'visible', inputs), ('Results', 'visible', data)])
elif action == 'archive':
    mode = args[0]
    with ZipFile(target, 'w', compression=ZIP_STORED) as archive:
        archive.writestr('docs/memo.txt', 'Memo approved.')
        if mode != 'missing':
            archive.writestr('docs/data.json', '{"value": 20}' if mode != 'corrupt' else '{broken')
        if mode == 'escaping':
            archive.writestr('../escape.txt', 'Invalid path')
        elif mode == 'ambiguous':
            archive.writestr('docs/MEMO.txt', 'Case collision')
    if mode == 'crc':
        file = Path(target)
        file.write_bytes(file.read_bytes().replace(b'Memo approved.', b'Memo modified.'))
