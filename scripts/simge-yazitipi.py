#!/usr/bin/env python3
"""Uygulamanın kullandığı simgelerden küçük bir yazı tipi üretir (www/assets/fonts/simgeler.woff2).

Yeni bir simge ui/icons.js'e eklenince çalıştırılır:
  npm pack material-symbols && tar xf material-symbols-*.tgz
  pip install fonttools brotli
  python3 scripts/simge-yazitipi.py package/material-symbols-outlined.woff2
"""
import re, sys, pathlib
from fontTools.ttLib import TTFont
from fontTools import subset
from fontTools.varLib import instancer

root = pathlib.Path(__file__).resolve().parent.parent
icons = (root / "www/src/ui/icons.js").read_text(encoding="utf8").split("const ICON_MAP")[1].split("};")[0]
css = "".join(p.read_text(encoding="utf8") for p in (root / "www/src/ui/styles").glob("*.css"))
names = sorted(set(re.findall(r":\s*'([a-z0-9_]+)'", icons)) | set(re.findall(r"content:\s*['\"]([a-z0-9_]+)['\"]", css)))

font = TTFont(sys.argv[1])
cmap = font.getBestCmap()
glyphs = {cmap[ord(c)] for n in names for c in n}
wanted = {}
for lookup in font["GSUB"].table.LookupList.Lookup:
    for st in lookup.SubTable:
        st = getattr(st, "ExtSubTable", st)
        for first, ligs in getattr(st, "ligatures", {}).items():
            for lig in ligs:
                wanted[tuple([first, *lig.Component])] = lig.LigGlyph
for n in names:
    key = tuple(cmap[ord(c)] for c in n)
    if key not in wanted:
        sys.exit(f"Simge bulunamadı: {n}")
    glyphs.add(wanted[key])

font = instancer.instantiateVariableFont(font, {a.axisTag: {"FILL": 0, "wght": 400, "GRAD": 0, "opsz": 24}[a.axisTag] for a in font["fvar"].axes})
opts = subset.Options(layout_closure=False, layout_features=["*"], flavor="woff2", notdef_outline=True)
sub = subset.Subsetter(opts)
sub.populate(glyphs=glyphs, unicodes={ord(c) for n in names for c in n})
sub.subset(font)
font.flavor = "woff2"
out = root / "www/assets/fonts"
font.save(out / "simgeler.woff2")
(out / "simgeler.txt").write_text("\n".join(names) + "\n", encoding="utf8")
print(len(names), "simge,", (out / "simgeler.woff2").stat().st_size, "bayt")
