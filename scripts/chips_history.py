"""外資台指期淨未平倉（外資淨OI）和小台散戶多空比的每日歷史 -> docs/chips_history.json。

每晚：讀我們自己 Worker 的 /quotes（Worker 15:00 後已經從期交所抓好當天的），有新的一天就加一筆。
不另外向期交所發請求。

補資料（只在自己電腦跑一次）：python scripts/chips_history.py --backfill inst.csv mtx_09.csv mtx_10.csv ...
  inst.csv：期交所「三大法人－區分各期貨契約－依日期」下載（futContractsDateDown，商品空白＝全部，可一次查一段日期）
  mtx_*.csv：期交所「期貨每日交易行情」下載（futDataDown，MTX，一次最多一個月）
算法跟 Worker 的 parseChips 一樣：
  外資淨OI＝臺股期貨／外資及陸資的多空未平倉口數淨額
  散戶多空比＝−（三大法人小型臺指未平倉淨額合計）÷ 小型臺指全市場未平倉（一般時段、非價差）× 100
"""
import csv
import datetime as dt
import json
import os
import pathlib
import sys
import tempfile
import urllib.request

DOCS = pathlib.Path(__file__).resolve().parent.parent / 'docs'
OUT = DOCS / 'chips_history.json'
QUOTES = 'https://stockinfo-quotes.hpshtpedu.workers.dev/quotes'
UA = 'StockInfo-nightly (personal dashboard)'
TW = dt.timezone(dt.timedelta(hours=8))


def load():
    if OUT.exists():
        return {d['date']: d for d in json.loads(OUT.read_text(encoding='utf-8'))['days']}
    return {}


def save(days):
    rows = [days[k] for k in sorted(days)]
    text = json.dumps({'days': rows}, ensure_ascii=False, separators=(',', ':')) + '\n'
    json.loads(text)
    fd, tmp = tempfile.mkstemp(dir=DOCS, suffix='.tmp')
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(text)
    os.replace(tmp, OUT)


def row(date, foreign_oi, retail):
    return {'date': date, 'foreignOi': int(foreign_oi), 'retail': round(retail, 2)}


def nightly():
    req = urllib.request.Request(QUOTES, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=60) as res:
        quotes = json.load(res)['quotes']
    by_id = {q.get('id'): q for q in (quotes if isinstance(quotes, list) else
                                      [dict(id=k, **v) for k, v in quotes.items()])}
    fo, rr = by_id.get('foreignOi'), by_id.get('retailRatio')
    if not fo or not rr or fo.get('stale') or rr.get('stale') or fo.get('time') != rr.get('time'):
        print(f'chips_history: Worker 沒有可用的數字，不更新（{fo and fo.get("staleReason")}）')
        return
    if not isinstance(fo.get('price'), (int, float)) or not isinstance(rr.get('price'), (int, float)):
        print('chips_history: 數字格式不對，不更新')
        return
    date = dt.datetime.fromtimestamp(fo['time'] / 1000, TW).date().isoformat()
    days = load()
    if date in days:
        print(f'chips_history: {date} 已經有了')
        return
    days[date] = row(date, fo['price'], rr['price'])
    save(days)
    print(f'chips_history: 加入 {days[date]}')


def read_csv(path):
    raw = pathlib.Path(path).read_bytes()
    text = raw.decode('cp950', errors='replace')
    if '<html' in text[:500].lower():
        raise ValueError(f'{path} 不是 CSV')
    rows = list(csv.reader(l for l in text.splitlines() if l.strip()))
    head = [h.strip() for h in rows[0]]
    return [dict(zip(head, (c.strip() for c in r))) for r in rows[1:] if len(r) >= len(head) - 1]


def backfill(paths):
    foreign, inst_net, mtx_oi = {}, {}, {}
    for p in paths:
        rows = read_csv(p)
        if '身份別' in rows[0]:
            for r in rows:
                d = r['日期'].replace('/', '-')
                oi_long, oi_short = int(r['多方未平倉口數']), int(r['空方未平倉口數'])
                if r['商品名稱'] == '臺股期貨' and r['身份別'].startswith('外資') and oi_long + oi_short:
                    foreign[d] = int(r['多空未平倉口數淨額'])
                if r['商品名稱'].startswith('小型臺指'):
                    inst_net[d] = inst_net.get(d, 0) + int(r['多空未平倉口數淨額'])
        else:
            for r in rows:
                oi = r.get('未沖銷契約數', '')
                if r.get('契約') == 'MTX' and '/' not in r.get('到期月份(週別)', '') and oi.isdigit():
                    d = r['交易日期'].replace('/', '-')
                    mtx_oi[d] = mtx_oi.get(d, 0) + int(oi)
    days = load()
    added = 0
    for d in sorted(foreign):
        if d in inst_net and mtx_oi.get(d):
            if d not in days:
                added += 1
            days[d] = row(d, foreign[d], -inst_net[d] / mtx_oi[d] * 100)
    save(days)
    print(f'chips_history: 補了 {added} 天，共 {len(days)} 天')


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] == '--backfill':
        backfill(sys.argv[2:])
    else:
        try:
            nightly()
        except Exception as err:
            print(f'chips_history: 失敗，不更新：{err}')
    sys.exit(0)
