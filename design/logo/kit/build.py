"""Builds the dbweave spool logo kit (SVG masters). Run: python3 build.py"""
import math
IND, TEAL, AMB, INK = '#4F46E5', '#14B8A6', '#F59E0B', '#1C2024'
DARK = {IND: '#3B33C4', TEAL: '#0E9384', AMB: '#C97F06'}   # winding lines: a darker shade of each band
LIGHT_INK = '#EDEEF0'

def svg(body, vb, title='dbweave'):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}" role="img" aria-label="{title}">\n<title>{title}</title>\n{body}\n</svg>\n'

# ---------------- symbol: a spool whose three bands are three databases; the loose thread is the API
def band(y, c, windings=True, mono=None):
    fill = mono or c
    s = [f'<path d="M72 {y} H184 V{y+34} A56 9 0 0 1 72 {y+34} Z" fill="{fill}"/>']
    if windings and not mono:
        for k in (12, 23):
            s.append(f'<path d="M72 {y+k} A56 9 0 0 0 184 {y+k}" fill="none" stroke="{DARK[c]}" stroke-width="3"/>')
    return s

def symbol(flange=INK, mono=None, small=False):
    s = []
    for y, c in ((64, IND), (108, TEAL), (152, AMB)):
        s += band(y, c, windings=not small, mono=mono)
    s.append(f'<rect x="52" y="38" width="152" height="24" rx="12" fill="{mono or flange}"/>')
    s.append(f'<rect x="52" y="196" width="152" height="24" rx="12" fill="{mono or flange}"/>')
    tw = 14 if small else 10
    s.append(f'<path d="M184 177 C212 177 210 142 230 142" fill="none" stroke="{mono or AMB}" stroke-width="{tw}" stroke-linecap="round"/>')
    return '\n'.join(s)

# ---------------- wordmark: custom geometric monoline letters (x-height 100, ascender 150, stroke 24)
SW, R = 24, 38   # stroke, bowl radius (to stroke centre)
def letters(x, color_db, color_rest):
    out = []; base = 200; mid = 150
    def st(d, c): out.append(f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{SW}" stroke-linecap="round" stroke-linejoin="round"/>')
    def bowl(cx, c): out.append(f'<circle cx="{cx}" cy="{mid}" r="{R}" fill="none" stroke="{c}" stroke-width="{SW}"/>')
    # d
    cx = x + R + SW/2; bowl(cx, color_db); st(f'M{cx+R} 50 V{base}', color_db); x = cx + R + SW/2 + 14
    # b
    cx = x + SW/2 + R; st(f'M{cx-R} 50 V{base}', color_db); bowl(cx, color_db); x = cx + R + SW/2 + 16
    # w
    w0 = x + SW/2
    st(f'M{w0} 100 L{w0+26} {base} L{w0+52} 112 L{w0+78} {base} L{w0+104} 100', color_rest); x = w0 + 104 + SW/2 + 12
    # e
    def e(x):
        cx = x + R + SW/2; a = math.radians(38)
        ex, ey = cx + R*math.cos(a), mid + R*math.sin(a)
        st(f'M{cx-R} {mid} H{cx+R} A{R} {R} 0 1 0 {ex:.2f} {ey:.2f}', color_rest)
        return cx + R + SW/2 + 14
    x = e(x)
    # a (single storey)
    cx = x + R + SW/2; bowl(cx, color_rest); st(f'M{cx+R} 100 V{base}', color_rest); x = cx + R + SW/2 + 12
    # v
    v0 = x + SW/2; st(f'M{v0} 100 L{v0+30} {base} L{v0+60} 100', color_rest); x = v0 + 60 + SW/2 + 12
    x = e(x)
    return '\n'.join(out), x

def wordmark(db=IND, rest=INK):
    body, w = letters(0, db, rest)
    return body, w

def write(name, body, vb, title='dbweave'):
    open(name, 'w').write(svg(body, vb, title))

# symbol variants
write('dbweave-symbol.svg', symbol(), '0 0 256 256')
write('dbweave-symbol-small.svg', symbol(small=True), '0 0 256 256')
write('dbweave-symbol-dark.svg', symbol(flange=LIGHT_INK), '0 0 256 256')
write('dbweave-symbol-black.svg', symbol(mono='#000000', small=True), '0 0 256 256')
write('dbweave-symbol-white.svg', symbol(mono='#FFFFFF', small=True), '0 0 256 256')

# wordmark + lockups (symbol height 256; wordmark scaled so x-height ~ 0.42 of the symbol)
def lockups(db, rest, flange, suffix):
    wm, w = wordmark(db, rest)
    write(f'dbweave-wordmark{suffix}.svg', wm, f'-4 38 {w+8} 174')
    k = 0.92
    gx = 270
    total = gx + w*k + 8
    body = f'<g>{symbol(flange=flange)}</g>\n<g transform="translate({gx} {128-125*k:.1f}) scale({k})">\n{wm}\n</g>'
    write(f'dbweave-horizontal{suffix}.svg', body, f'0 0 {total:.0f} 256')
    k2 = 0.62; ww = w*k2; W = max(256, ww) + 32
    body = (f'<g transform="translate({(W-256)/2:.1f} 0)">{symbol(flange=flange)}</g>\n'
            f'<g transform="translate({(W-ww)/2:.1f} {236-38*k2:.1f}) scale({k2})">\n{wm}\n</g>')
    write(f'dbweave-stacked{suffix}.svg', body, f'0 0 {W:.0f} {236+174*k2+12:.0f}')
lockups(IND, INK, INK, '')
lockups('#8B7CF6', LIGHT_INK, LIGHT_INK, '-dark')
lockups('#000000', '#000000', '#000000', '-black')
print('ok')
