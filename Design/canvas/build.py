from pathlib import Path
import sys,json,shutil,zipfile
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
r=Path(__file__).resolve().parents[2]; d=r/'Design/canvas'; p=r/'Web/public/brand/canvas'
f=TTFont(d/'fonts/FragmentMono-Regular.ttf')
if 'fvar' in f: f=instantiateVariableFont(f,{a.axisTag:a.defaultValue for a in f['fvar'].axes},inplace=False)
f.save(d/'fonts/FragmentMono-Regular.ttf'); f.flavor='woff2';f.save(d/'fonts/FragmentMono.woff2');f.flavor=None
# Outlined lowercase wordmark keeps the font identical in every export.
g=f.getGlyphSet();cm=f.getBestCmap();sc=24/f['head'].unitsPerEm;x=0;paths=[]
for c in 'canvas':
 n=cm[ord(c)]; pen=SVGPathPen(g);g[n].draw(TransformPen(pen,(sc,0,0,-sc,x,29)));paths.append('<path d="'+pen.getCommands()+'"/>');x+=f['hmtx'][n][0]*sc
word=''.join(paths);w=round(x)
pixels=[(3,25,3),(12,20,2),(20,26,2),(25,14,3),(31,22,2),(39,9,3),(45,21,2),(53,2,3),(20,35,2),(36,32,3),(31,42,2)]
mark=''.join(f'<rect x="{a+2}" y="{b+2}" width="{s}" height="{s}"/>' for a,b,s in pixels)
def svg(body,w=64,h=64):return f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{body}</svg>\n'
for n,c in [('mark','#202020'),('mark-monochrome','#202020'),('mark-inverse','#f5f4f0')]: (d/(n+'.svg')).write_text(svg(f'<g fill="{c}">{mark}</g>'))
for v,c in [('light','#202020'),('dark','#f5f4f0')]: (d/f'logo-{v}.svg').write_text(svg(f'<g fill="{c}">{word}<g transform="translate({w+9} 0) scale(.65)">{mark}</g></g>',w+53,44))
(d/'app-icon.svg').write_text(svg('<rect width="512" height="512" fill="#f5f4f0"/><g fill="#202020" transform="translate(96 96) scale(5)">'+mark+'</g>',512,512))
(d/'paper.svg').write_text(svg('<filter id="paper"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="256" height="256" filter="url(#paper)" opacity=".16"/>',256,256))
lock=f'<g fill="#202020" transform="translate({(1200-(w+53)*1.4)/2} 267) scale(1.4)">{word}<g transform="translate({w+9} 0) scale(.65)">{mark}</g></g>'
# Use the actual bitmap outlines for the short invitation, too.
def letters(text,size,x,y):
 out=[];k=size/f['head'].unitsPerEm
 for c in text:
  n=cm[ord(c)];pen=SVGPathPen(g);g[n].draw(TransformPen(pen,(k,0,0,-k,x,y)));out.append('<path d="'+pen.getCommands()+'"/>');x+=f['hmtx'][n][0]*k
 return ''.join(out)
msg='what shall we make?';mw=sum(f['hmtx'][cm[ord(c)]][0] for c in msg)*18/f['head'].unitsPerEm
card='<rect width="1200" height="630" fill="#f5f4f0"/>'+lock+'<g fill="#202020">'+letters(msg,18,(1200-mw)/2,375)+'</g>'
(d/'brand-board.svg').write_text(svg(card,1200,630))
tokens={'name':'canvas','invitation':msg,'colors':{'ink':'#202020','paper':'#f5f4f0','muted':'#686868','line':'#d9d8d4'},'type':{'brand':'Fragment Mono','license':'SIL Open Font License 1.1'},'principles':['all lowercase','as few words as possible','leave room','small, deliberate details','instructions appear when needed'],'motion':'a few pixels quietly taking shape; respect reduced motion','scope':'brand chrome only; never transform user-authored content, code, names, URLs or pairing credentials'}
(d/'tokens.json').write_text(json.dumps(tokens,indent=2)+'\n')
(d/'brand-guide.html').write_text('''<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>canvas / identity</title><style>@font-face{font-family:pixel;src:url(fonts/FragmentMono.woff2)}body{margin:0;background:#f5f4f0;color:#202020;font:20px/1.6 pixel,monospace}main{max-width:560px;margin:18vh auto;padding:32px}img{width:170px}h1,h2,p{font-size:inherit;font-weight:400;margin:48px 0}a{color:inherit;text-underline-offset:5px}small{font-size:16px;color:#686868}</style><main><img src="logo-light.svg" alt="canvas"><h1>what shall we make?</h1><p>all lowercase.<br>few words.<br>room to think.</p><p>paper / #f5f4f0<br>ink / #202020<br>type / fragment mono</p><p>a few pixels, quietly taking shape.</p><p><small>keep instructions clear. preserve codes, links and whatever people create. motion is optional.</small></p><a href="canvas-brand-kit.zip" download>brand files ↓</a></main></html>''')
# Remove the retired typeface from the active kit.
for folder in [d/'fonts',p/'fonts']:
 for old in ['Manrope.ttf','Manrope.woff2','OFL.txt']:
  (folder/old).unlink(missing_ok=True)
for a in d.glob('*.svg'):shutil.copy2(a,p/a.name)
for a in [d/'tokens.json',d/'brand-guide.html']:shutil.copy2(a,p/a.name)
for a in (d/'fonts').iterdir():
 if a.name!='FragmentMono-Regular.ttf':shutil.copy2(a,p/'fonts'/a.name)
shutil.copy2(d/'fonts/FragmentMono-Regular.ttf',r/'LocalConnector/android-receiver/app/src/main/assets/fonts/FragmentMono-Regular.ttf')
(r/'LocalConnector/android-receiver/app/src/main/assets/fonts/Manrope.ttf').unlink(missing_ok=True)
print('generated lowercase identity')
