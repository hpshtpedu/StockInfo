"""Recent daily closes of SOX, KOSPI and Nikkei (月線 badges), the four holdings (月線／季線 page), USD/TWD and US 10Y (5-day moves);
SOX also keeps open/high/low, long enough for 18 weekly candles plus the 60-day line (its card's 週K); writes docs/global_history.json.

Yahoo daily bars, two requests per symbol, 3 s apart. Only finished sessions are kept: the
frontend adds the live quote (and its previous close, if this file lags) on top. Yahoo now and
then leaves a day's close empty; for a 20-day average a missing day hardly matters.
USD/TWD is built from hourly bars instead (one request): Yahoo's daily FX "close" is really that day's open.
"""
import datetime as dt
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

OUT = pathlib.Path(__file__).resolve().parent.parent / 'docs' / 'global_history.json'
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
KEEP = 30
SYMBOLS = {'sox': '^SOX', 'kospi': '^KS11', 'nikkei': '^N225', 'us10y': '^TNX',
           'tw2330': '2330.TW', 'tw0056': '0056.TW', 'tw00878': '00878.TW', 'tw00685l': '00685L.TW'}
# 自選股和國際指數要算季線（60 日），多抓一點
LONG = {'tw2330': ('6mo', 70), 'tw0056': ('6mo', 70), 'tw00878': ('6mo', 70), 'tw00685l': ('6mo', 70), 'sox': ('1y', 160), 'kospi': ('6mo', 70), 'nikkei': ('6mo', 70)}  # 國際指數的季線 badge
# 要開高低的（週 K 用）
OHLC = {'sox'}


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=60) as res:
        return json.loads(res.read())


def closes(symbol, rng='3mo', keep=KEEP, ohlc=False):
    base = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}'
    chart = get_json(base + f'?interval=1d&range={rng}')['chart']['result'][0]
    off = chart['meta']['gmtoffset']
    time.sleep(3)
    live = get_json(base + '?interval=5m&range=1d')['chart']['result'][0]['meta']
    prev = live.get('chartPreviousClose') or live.get('previousClose')
    start = (live.get('currentTradingPeriod') or {}).get('regular', {}).get('start', 0)

    q = chart['indicators']['quote'][0]
    bars = [(t, c) for t, c in zip(chart['timestamp'], q['close']) if c is not None]
    hlo = {t: (o, h, l) for t, o, h, l in zip(chart['timestamp'], q['open'], q['high'], q['low'])}
    # Up to the session that closed at `prev` (the one before the live quote's session).
    match = [i for i, (_, c) in enumerate(bars) if prev is not None and abs(c - prev) <= abs(prev) * 1e-6]
    if match:
        bars = bars[:match[-1] + 1]
    else:
        bars = [(t, c) for t, c in bars if t < start]
        # FX trades around the clock, so Yahoo's "previous close" is not any daily bar's close;
        # appending it would count a day twice.
        if prev is not None and not symbol.endswith('=X'):
            bars.append((start - 1, prev))
    def row(t, c):
        r = {'date': dt.datetime.fromtimestamp(t + off, dt.timezone.utc).date().isoformat(), 'close': round(c, 3)}
        o, h, l = hlo.get(t, (None, None, None))
        if ohlc and None not in (o, h, l):
            r.update(open=round(o, 3), high=round(h, 3), low=round(l, 3))
        return r
    return [row(t, c) for t, c in bars][-keep:]


def fx_sessions(symbol='TWD=X', keep=120):
    """Finished USD/TWD sessions ending at 16:00 Taipei (08:00 UTC), same as the Worker's fxSession:
    16:00 to the next weekday's 16:00, so Friday night belongs to Monday."""
    url = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?interval=60m&range=6mo'
    chart = get_json(url)['chart']['result'][0]
    q = chart['indicators']['quote'][0]

    def session(t):
        d = (dt.datetime.fromtimestamp(t, dt.timezone.utc) + dt.timedelta(hours=16)).date()
        while d.weekday() > 4:
            d += dt.timedelta(days=1)
        return d.isoformat()

    days = {}
    for t, o, h, l, c in zip(chart['timestamp'], q['open'], q['high'], q['low'], q['close']):
        if None in (o, h, l, c):
            continue
        d = days.setdefault(session(t), {'open': o, 'high': h, 'low': l})
        d.update(high=max(d['high'], h), low=min(d['low'], l), close=c)
    now = session(time.time())
    rows = [{'date': k, **{f: round(v[f], 3) for f in ('close', 'open', 'high', 'low')}}
            for k, v in sorted(days.items()) if k < now]
    return rows[1:][-keep:]  # the first session is cut off by the range


def main():
    old = json.loads(OUT.read_text(encoding='utf-8')) if OUT.exists() else {}
    out = dict(old)
    for i, (key, symbol) in enumerate(SYMBOLS.items()):
        if i:
            time.sleep(3)
        try:
            out[key] = closes(symbol, *LONG.get(key, ('3mo', KEEP)), ohlc=key in OHLC)
        except Exception as err:  # keep the previous list for this symbol
            print(f'{key}: {err}')
    time.sleep(3)
    try:
        out['usdtwd'] = fx_sessions() or out.get('usdtwd', [])
    except Exception as err:
        print(f'usdtwd: {err}')
    OUT.write_text(json.dumps(out) + '\n', encoding='utf-8')
    print({k: (len(v), v[-1]) for k, v in out.items() if v})
    return 0


if __name__ == '__main__':
    sys.exit(main())
