"""Give each object in a 3MF more room on the bed. usage: spread.py in.3mf out.3mf [gap] [bed]"""
import sys,re,zipfile
src,dst=sys.argv[1:3]; gap=float(sys.argv[3]) if len(sys.argv)>3 else 14; bed=float(sys.argv[4]) if len(sys.argv)>4 else 256
z=zipfile.ZipFile(src); M='3D/3dmodel.model'; x=z.read(M).decode()
box={}
for m in re.finditer(r'<object id="(\d+)"[^>]*>(.*?)</object>',x,re.S):
    v=[(float(a),float(b)) for a,b in re.findall(r'<vertex x="([^"]+)" y="([^"]+)"',m[2])]
    if v: box[m[1]]=(min(p[0] for p in v),min(p[1] for p in v),max(p[0] for p in v),max(p[1] for p in v))
ids=re.findall(r'<item objectid="(\d+)"/>',x); assert ids and all(i in box for i in ids),"unexpected 3MF layout"
place={};cx=cy=10;row=0
for i in sorted(ids,key=lambda i:-(box[i][3]-box[i][1])):
    a=box[i];w=a[2]-a[0];h=a[3]-a[1]
    if cx+w>bed-10: cx=10;cy+=row+gap;row=0
    place[i]=(cx-a[0],cy-a[1]);cx+=w+gap;row=max(row,h)
assert cy+row<=bed-10,"does not fit the bed"
for i,(dx,dy) in place.items(): x=x.replace(f'<item objectid="{i}"/>',f'<item objectid="{i}" transform="1 0 0 0 1 0 0 0 1 {dx:.3f} {dy:.3f} 0"/>')
with zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED) as o:
    for n in z.infolist(): o.writestr(n.filename,x if n.filename==M else z.read(n))
print("placed",len(place),"used",round(cy+row),"mm of",bed)
