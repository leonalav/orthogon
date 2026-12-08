// Generate a PDF with explicit content streams so the expected positions are
// independent of the extraction library. All offsets and streams are ASCII.
export function engineerPdf(scan?: { width: number; height: number; bytes: Buffer }): Buffer {
  const text = (x: number, y: number, value: string, size = 12) =>
    ['BT /F1 ' + size + ' Tf', x, y, 'Td (' + value + ') Tj ET'].join(' ');
  const stream = (data: string, fields = '') =>
    '<< /Length ' + Buffer.byteLength(data) + ' ' + fields + ' >>\nstream\n' + data + '\nendstream';
  const page = (content: number, fields = '') =>
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 8 0 R >> /XObject << /Im 14 0 R >> >> /Contents '
    + content + ' 0 R ' + fields + ' >>';
  const mixed = [
    text(50, 215, 'Shared citation'),
    text(50, 193, 'Keep clearance at 2 m.'),
    '50 120 m 210 120 l 50 145 m 210 145 l 50 170 m 210 170 l',
    '50 120 m 50 170 l 130 120 m 130 170 l 210 120 m 210 170 l S',
    text(55, 153, 'Item'), text(135, 153, 'Limit'),
    text(55, 128, 'Clearance'), text(135, 128, '2 m'),
    '0 0 1 rg 105 123 m 125 123 l 115 141 l h f',
    ...(scan ? [text(50, 268, 'Title: Lift Station'), text(50, 248, 'Sheet: D-02'),
      text(50, 231, 'Revision: B'), text(190, 195, '6.0 mm'), 'q 240 0 0 60 40 40 cm /Im Do Q'] : []),
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 15 0 R /PageLabels << /Nums [0 << /S /r /St 9 >> 1 << /P (A-) /S /D /St 20 >>] >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] /Count 5 /MediaBox [0 0 320 300] >>',
    page(9), page(10), page(11), page(12, '/Rotate 90 /CropBox [20 30 300 270]'), page(13),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(text(40, 248, 'Shared citation') + '\n' + Array.from({ length: 6 }, (_, i) =>
      text(40, 224 - i * 20, 'Fixture line ' + (i + 1) + ' keeps its original punctuation.')).join('\n')),
    stream(mixed), stream(scan ? 'q 240 0 0 60 40 120 cm /Im Do Q' : 'q 90 0 0 80 40 120 cm /Im Do Q'),
    stream(text(45, 100, 'Turned label') + '\n' + text(45, 15, 'Outside the crop')
      + (scan ? '\n' + text(140, 170, '6.0 mm', 5) : '')), stream(''),
    stream(scan ? scan.bytes.toString('hex') + '>' : '000000FFFFFF>', '/Type /XObject /Subtype /Image /Width '
      + (scan?.width ?? 2) + ' /Height ' + (scan?.height ?? 1)
      + ' /ColorSpace /Device' + (scan ? 'Gray' : 'RGB') + ' /BitsPerComponent 8 /Filter /ASCIIHexDecode'),
    '<< /Type /Outlines /First 16 0 R /Last 16 0 R /Count 1 >>',
    '<< /Title (Requirements) /Parent 15 0 R /Dest [4 0 R /Fit] >>',
    '<< /Title (Synthetic review) /CreationDate (D:20261206000000Z) >>',
  ];
  let contents = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, body] of objects.entries()) {
    offsets.push(String(Buffer.byteLength(contents)).padStart(10, '0') + ' 00000 n \n');
    contents += (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
  }
  return Buffer.from(contents + 'xref\n0 ' + offsets.length + '\n' + offsets.join('')
    + 'trailer\n<< /Root 1 0 R /Info 17 0 R /Size ' + offsets.length + ' >>\nstartxref\n'
    + Buffer.byteLength(contents) + '\n%%EOF\n');
}
