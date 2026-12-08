"""Small OOXML package with deliberately independent source coordinates."""
import sys
import struct
from zipfile import ZIP_DEFLATED, ZipFile

NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
P = "http://schemas.openxmlformats.org/package/2006/relationships"

def part(tag, body):
    return f'<w:{tag} xmlns:w="{NS}" xmlns:r="{R}" xmlns:v="urn:schemas-microsoft-com:vml">{body}</w:{tag}>'

def p(text):
    return f'<w:p><w:r><w:t>{text}</w:t></w:r></w:p>'

def rels(items):
    return f'<Relationships xmlns="{P}">' + ''.join(
        f'<Relationship Id="{i}" Type="{R}/{t}" Target="{target}"/>' for i, t, target in items
    ) + '</Relationships>'

with ZipFile(sys.argv[1], 'w') as z:
    links = [('rH', 'header', 'header1.xml'), ('rF', 'footer', 'footer1.xml'),
             ('rC', 'comments', 'comments.xml'), ('rBad', 'header', 'header2.xml'),
             ('rS', 'styles', 'styles.xml')]
    if "long" in sys.argv[2:]:
        links.append(('rLong', 'header', 'header3.xml'))
    z.writestr('[Content_Types].xml',
               '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
               '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
               '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
               + ''.join(f'<Override PartName="/word/{name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.{kind}+xml"/>'
                         for _, kind, name in links) + '</Types>')
    z.writestr('_rels/.rels', rels([('rMain', 'officeDocument', 'word/document.xml')]))
    z.writestr('word/_rels/document.xml.rels', rels(links if len(sys.argv) > 2 else [x for x in links if x[0] != 'rBad']))
    z.writestr('word/styles.xml', part('styles',
        '<w:style w:type="paragraph" w:styleId="Criteria"><w:name w:val="Criteria"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>'))
    z.writestr('word/document.xml', part('document',
        '<w:body><w:p><w:pPr><w:pStyle w:val="Criteria"/></w:pPr><w:r><w:t>Limits</w:t></w:r></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">Body requires </w:t></w:r><w:r><w:t>bronze.</w:t></w:r></w:p>'
        '<w:tbl><w:tr><w:tc>' + p('Fit twin seals.') + '</w:tc><w:tc>' + p('Fit twin seals.') + '</w:tc></w:tr></w:tbl>'
        '<w:p><w:r><w:pict><v:shape><v:textbox><w:txbxContent>' + p('Box requires a drain.') +
        '</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">Pressure </w:t></w:r><w:commentRangeStart w:id="7"/>'
        '<w:del w:id="9" w:author="A. Reviewer" w:date="2025-02-03T04:05:06Z"><w:r><w:delText>80 kPa</w:delText></w:r></w:del>'
        '<w:ins w:id="10" w:author="B. Reviewer" w:date="2025-02-04T04:05:06Z"><w:r><w:t>95 kPa</w:t></w:r></w:ins>'
        '<w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r></w:p>'
        '<w:sectPr><w:headerReference w:type="default" r:id="rH"/><w:footerReference w:type="default" r:id="rF"/></w:sectPr></w:body>'))
    z.writestr('word/header1.xml', part('hdr', p('Header requires identification.')))
    z.writestr('word/footer1.xml', part('ftr', p('Footer requires sign-off.')))
    z.writestr('word/comments.xml', part('comments',
        '<w:comment w:id="7" w:author="C. Reviewer" w:date="2025-02-05T04:05:06Z">' +
        p('Confirm with survey.') + '</w:comment>'))
    if len(sys.argv) > 2:
        z.writestr('word/header2.xml', '<broken', compress_type=ZIP_DEFLATED)
        header_offset = z.getinfo('word/header2.xml').header_offset
    if "long" in sys.argv[2:]:
        edits = ''.join(f'<w:ins w:id="{i}" w:author="Reviewer"><w:r><w:t>🧰</w:t></w:r></w:ins>'
                        for i in range(500))
        anchored = ('<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>Start</w:t></w:r></w:p>'
                    + p('Next') * 179 + '<w:p><w:commentRangeEnd w:id="7"/></w:p>')
        z.writestr('word/header3.xml', part('hdr', '<w:p>' + edits + '</w:p>' + anchored))

if "deflate" in sys.argv[2:]:
    with open(sys.argv[1], "r+b") as package:
        package.seek(header_offset + 26)
        name_length, extra_length = struct.unpack("<HH", package.read(4))
        package.seek(header_offset + 30 + name_length + extra_length)
        package.write(b"\x07")  # Reserved DEFLATE block type.
