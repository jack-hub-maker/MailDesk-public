"""Extract bounded, read-only evidence from a single mail attachment."""
import csv
import io
import json
import resource
import subprocess
import sys
import zipfile
from pathlib import Path

resource.setrlimit(resource.RLIMIT_AS, (384 << 20, 384 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (12, 12))
LIMIT = 45000
MAX_BYTES = 16 << 20

def decode(data):
    for encoding in ('utf-8-sig', 'gb18030', 'utf-16'):
        try:
            return data.decode(encoding)
        except UnicodeError:
            pass
    raise ValueError('文本编码无法识别')

def text_of(name, data):
    ext = Path(name).suffix.lower()
    if ext in ('.txt', '.csv', '.tsv'):
        return decode(data)
    if ext == '.pdf':
        result = subprocess.run(['pdftotext', '-layout', '-', '-'], input=data, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=10, check=True)
        return result.stdout.decode('utf-8')
    if ext == '.xls':
        import xlrd
        book = xlrd.open_workbook(file_contents=data, on_demand=True)
        sheets = ((sheet.name, (sheet.row_values(i) for i in range(sheet.nrows))) for sheet in book.sheets())
    elif ext == '.xlsx':
        import openpyxl
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(i.file_size for i in archive.infolist()) > MAX_BYTES:
                raise ValueError('表格解压后过大')
        book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        sheets = ((s.title, s.values) for s in book.worksheets)
    else:
        raise ValueError('暂不支持此格式')
    output = io.StringIO()
    for title, rows in sheets:
        output.write(title + '\n')
        writer = csv.writer(output, delimiter='\t', lineterminator='\n')
        for row in rows:
            writer.writerow(row)
            if output.tell() > LIMIT:
                raise ValueError('表格超出单次核对范围')
    return output.getvalue()

def extract(name, data):
    try:
        text = text_of(name, data).strip()
        if not text:
            raise ValueError('未读到文字，可能是扫描件')
        if len(text) > LIMIT:
            raise ValueError('文字超出单次核对范围')
        return dict(name=name, text=text)
    except ValueError as exc:
        return dict(name=name, error=str(exc)[:80])
    except Exception:
        return dict(name=name, error='文件无法解析或受密码保护')

def documents(name, data):
    if not name.lower().endswith('.zip'):
        return [extract(name, data)]
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        items = [i for i in archive.infolist() if not i.is_dir() and not i.filename.startswith('__MACOSX/')]
        if len(items) > 12 or sum(i.file_size for i in items) > MAX_BYTES:
            raise ValueError('压缩包超出读取范围')
        return [extract(i.filename, archive.read(i)) for i in items]

if __name__ == '__main__':
    try:
        result = documents(sys.argv[1], sys.stdin.buffer.read(MAX_BYTES + 1))
        if not result:
            raise ValueError('空文件')
    except Exception:
        result = [dict(name=sys.argv[1], error='附件无法解析，可能已加密或超出读取范围')]
    print(json.dumps(result, ensure_ascii=False))
