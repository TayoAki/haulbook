# Writes remittance.xlsx: a factor's remittance report as Excel saves it (title rows, real date cells, a total row).
# Run: python3 make_remittance.py (needs openpyxl). The .xlsx is committed; this is how it was made.
import datetime, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = 'Remittance'
ws.append(['Triumph Pay Remittance Report'])
ws.append(['Client: Test Carrier LLC', None, None, 'Run date', datetime.date(2026, 12, 10)])
ws.append([])
ws.append(['Invoice No', 'PO Number', 'Customer', 'Invoice Amt', 'Amount Paid', 'Reserve Released', 'Payment Date', 'Transaction Type'])
rows = [
    ['INV-1001', 'L-501', 'Bluewater Logistics', 2500, 2500, 25, datetime.date(2026, 12, 8), 'Paid'],
    ['INV-1002', 'L-502', 'Summit Freight', 3100, 2900, 31, datetime.date(2026, 12, 8), 'Short Pay'],
    [1004, 'L-504', 'Bluewater Logistics', 2200, None, None, datetime.date(2026, 12, 9), 'Chargeback'],
    ['INV-1005', 'L-505', 'Summit Freight', 2750, 2750, None, datetime.date(2026, 12, 9), 'Recourse'],
]
for r in rows:
    ws.append(r)
ws.append(['Total', None, None, '=SUM(D5:D8)', '=SUM(E5:E8)'])
ws['D9'].value = '=SUM(D5:D8)'
for row in ws.iter_rows(min_row=5, max_row=8):
    row[6].number_format = 'mm/dd/yyyy'
    row[3].number_format = row[4].number_format = '"$"#,##0.00'
ws['E2'].number_format = 'mm/dd/yyyy'
wb.save('remittance.xlsx')
