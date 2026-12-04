import io
import json
import pathlib
import subprocess
import unittest
import zipfile

from openpyxl import Workbook

PARSER = pathlib.Path(__file__).resolve().parents[1] / 'server' / 'attachment-text.py'
if not PARSER.exists():
    PARSER = pathlib.Path('/opt/maildesk/dist/server/attachment-text.py')

def read(name, data):
    return json.loads(subprocess.check_output(['python3', '-I', str(PARSER), name], input=data))

class StatementAttachments(unittest.TestCase):
    def test_zip_spreadsheet_and_notice(self):
        book = Workbook()
        book.active.append(['结算单号', '期间', '结算金额 CNY'])
        book.active.append(['A02', '2026年11月', 25.30])
        sheet = io.BytesIO()
        book.save(sheet)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as z:
            z.writestr('结算明细.xlsx', sheet.getvalue())
            z.writestr('通知.csv', '结算单号,结算金额\nA1,CNY 100.20'.encode('gb18030'))
            z.writestr('扫描件.png', b'fixture')
        sheet, csv, image = read('邮件附件.zip', buf.getvalue())
        self.assertIn('A02\t2026年11月\t25.3', sheet['text'])
        self.assertIn('结算金额', csv['text'])
        self.assertIn('error', image)

    def test_pdf(self):
        content=b'BT /F1 12 Tf 10 100 Td (Settlement amount CNY 37.50) Tj ET'
        objects=[b'<< /Type /Catalog /Pages 2 0 R >>',b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                 b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
                 b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', b'<< /Length %d >>\nstream\n'%len(content)+content+b'\nendstream']
        pdf=b'%PDF-1.4\n'; offsets=[]
        for i, value in enumerate(objects,1):
            offsets.append(len(pdf));pdf+=b'%d 0 obj\n'%i+value+b'\nendobj\n'
        start=len(pdf)
        pdf+=b'xref\n0 6\n0000000000 65535 f \n'+b''.join(b'%010d 00000 n \n'%n for n in offsets)
        pdf+=b'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF'%start
        self.assertIn('CNY 37.50',read('statement.pdf',pdf)[0]['text'])

if __name__ == '__main__':
    unittest.main()
