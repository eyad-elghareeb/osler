#!/usr/bin/env python3
"""Regenerate assets/body-v3.svg from the owner's 548x1041 body PNG.

Eyad asked for the SVG to be identical to the raster body, not a
redraw: this traces pixel-edge contours per quantized colour
(96-colour median cut, near-identical dark shading merged with
area-weighted averages, Douglas-Peucker simplification), so the
silhouette, key shapes, colours and every printed legend keep the
original geometry while scaling sharply. Yellow COPY is added above
= for Osler's SHIFT+= copy gesture. Requires Pillow and NumPy; it is
a maintenance tool, never part of the build.

Usage: generate-body-svg.py <body.png> <body.svg>
"""
from PIL import Image
import numpy as np,sys
from collections import defaultdict
input_path=sys.argv[1] if len(sys.argv)>1 else 'body-v2.png'
output_path=sys.argv[2] if len(sys.argv)>2 else 'body-v3.svg'
colors_n=96
eps=0.9
bright_eps=0.45
im=Image.open(input_path).convert('RGBA');arr=np.array(im);alpha=arr[:,:,3];mask_alpha=alpha>128
q=Image.fromarray(arr[:,:,:3],'RGB').quantize(colors=colors_n,method=Image.MEDIANCUT,dither=Image.NONE)
pal=q.getpalette()[:colors_n*3];idx=np.array(q)

def loops(mask):
    edges=defaultdict(list);ys,xs=np.nonzero(mask);m=np.pad(mask,1)
    for x,y in zip(xs,ys):
        if not m[y,x+1]:edges[(x,y)].append((x+1,y))
        if not m[y+1,x+2]:edges[(x+1,y)].append((x+1,y+1))
        if not m[y+2,x+1]:edges[(x+1,y+1)].append((x,y+1))
        if not m[y+1,x]:edges[(x,y+1)].append((x,y))
    result=[];dirs=[(1,0),(0,1),(-1,0),(0,-1)]
    while edges:
        start=next(iter(edges));end=edges[start].pop()
        if not edges[start]:del edges[start]
        loop=[start,end];prev=(end[0]-start[0],end[1]-start[1])
        while loop[-1]!=start:
            cur=loop[-1];outs=edges.get(cur,[])
            if not outs:break
            di=dirs.index(prev);chosen=None
            for turn in [1,0,3,2]:
                nd=dirs[(di+turn)%4];cand=(cur[0]+nd[0],cur[1]+nd[1])
                if cand in outs:chosen=cand;prev=nd;break
            if chosen is None:chosen=outs[0];prev=(chosen[0]-cur[0],chosen[1]-cur[1])
            outs.remove(chosen)
            if not outs:del edges[cur]
            loop.append(chosen)
        if len(loop)>3:result.append(loop)
    return result

def dp(points,eps):
    pts=[tuple(map(float,p)) for p in points]
    if pts and pts[0]==pts[-1]:pts=pts[:-1]
    if len(pts)<4:return pts+[pts[0]] if pts else pts
    def rec(chain):
        if len(chain)<=2:return chain
        a=np.array(chain[0]);b=np.array(chain[-1]);ab=b-a;den=np.hypot(*ab);aarr=np.array(chain)
        d=np.hypot(*(aarr-a).T) if den==0 else np.abs(np.cross(ab,aarr-a))/den
        i=int(np.argmax(d))
        return [chain[0],chain[-1]] if d[i]<=eps else rec(chain[:i+1])[:-1]+rec(chain[i:])
    aarr=np.array(pts);i=int(np.argmax(np.hypot(*(aarr-aarr[0]).T)))
    out=rec(pts[:i+1])[:-1]+rec(pts[i:]+[pts[0]])[:-1]
    return out+[out[0]]

def area(pts):
    a=np.array(pts);return abs(np.dot(a[:,0],np.roll(a[:,1],-1))-np.dot(a[:,1],np.roll(a[:,0],-1)))/2
def fmt(v):
    return f'{v:.1f}'.rstrip('0').rstrip('.')
def path_for(mask,eps_use):
    parts=[]
    for loop in loops(mask):
        if area(loop)<0.8:continue
        pts=dp(loop,eps_use)
        if len(pts)<4:continue
        x0,y0=pts[0];cmd=f'M{fmt(x0)} {fmt(y0)}';px,py=x0,y0;segs=[]
        for x,y in pts[1:-1]:
            dx,dy=x-px,y-py;px,py=x,y
            if abs(dy)<0.05:segs.append('h'+fmt(dx))
            elif abs(dx)<0.05:segs.append('v'+fmt(dy))
            else:segs.append(('' if segs and segs[-1][0] not in 'hv' else 'l')+fmt(dx)+' '+fmt(dy))
        parts.append(cmd+''.join(('' if seg[0] in 'hvl-' else ' ')+seg for seg in segs)+'Z')
    return ''.join(parts)

# Merge near-identical dark shading colours with area-weighted averages.
raw_counts=np.bincount(idx[mask_alpha],minlength=colors_n);groups=[];remap=np.zeros(colors_n,dtype=int)
for i in range(colors_n):
    c=np.array(pal[i*3:i*3+3],dtype=float);found=None
    if c.mean()<80:
        for j,g in enumerate(groups):
            if np.linalg.norm(c-(g[0]/max(g[1],1)))<8:found=j;break
    if found is None:groups.append([c*raw_counts[i],raw_counts[i]]);found=len(groups)-1
    else:groups[found][0]+=c*raw_counts[i];groups[found][1]+=raw_counts[i]
    remap[i]=found
idx=remap[idx];colors_n=len(groups);pal=[int(round(v)) for total,count in groups for v in total/max(count,1)]
counts=[(int(((idx==i)&mask_alpha).sum()),i) for i in range(colors_n)]
counts.sort(key=lambda ci:sum(pal[ci[1]*3:ci[1]*3+3]))
out=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 548 1041" role="img" aria-label="Scientific calculator">']
out.append(f'<path fill="#20242a" fill-rule="evenodd" d="{path_for(mask_alpha,eps)}"/>')
for count,i in counts:
    if count<20:continue
    r,g,b=pal[i*3:i*3+3];lum=(r+g+b)/3
    d=path_for((idx==i)&mask_alpha,bright_eps if lum>70 else eps)
    if d:out.append(f'<path fill="#{r:02x}{g:02x}{b:02x}" fill-rule="evenodd" d="{d}"/>')
    print(i,count,f'#{r:02x}{g:02x}{b:02x}',len(d))
out.append('<text x="458" y="897" text-anchor="middle" dominant-baseline="central" font-family="Arial, Helvetica, sans-serif" font-size="16" font-weight="700" letter-spacing="-.8" fill="#fff072">COPY</text></svg>')
open(output_path,'w').write('\n'.join(out));print('bytes',len('\n'.join(out)))
