// Structure's kinetic assembly. All geometry is solid triangle meshes; a shared
// reciprocal-depth buffer resolves intersections between independently moving parts.
const TAU = Math.PI * 2;
const add = (a,b) => a.map((v,i) => v+b[i]);
const sub = (a,b) => a.map((v,i) => v-b[i]);
const mul = (a,s) => a.map(v => v*s);
const dot = (a,b) => a.reduce((s,v,i) => s+v*b[i],0);
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm = a => mul(a,1/(Math.hypot(...a)||1));
const key = norm([-0.65,0.85,1.4]);
const rim = norm([0.9,-0.15,-0.6]);

function rotate([x,y,z], [ax,ay,az]) {
  [y,z]=[y*Math.cos(ax)-z*Math.sin(ax),y*Math.sin(ax)+z*Math.cos(ax)];
  [x,z]=[x*Math.cos(ay)+z*Math.sin(ay),-x*Math.sin(ay)+z*Math.cos(ay)];
  return [x*Math.cos(az)-y*Math.sin(az),x*Math.sin(az)+y*Math.cos(az),z];
}

function beam(a,b,r,material) {
  const axis = norm(sub(b,a));
  const u = mul(norm(cross(axis,Math.abs(axis[1])<0.9?[0,1,0]:[1,0,0])),r);
  const v = mul(norm(cross(axis,u)),r);
  const verts = [a,b].flatMap(p => [add(add(p,u),v),add(sub(p,u),v),sub(sub(p,u),v),add(sub(p,v),u)]);
  const faces=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]];
  return faces.map(f => ({points:f.map(i=>verts[i]),material}));
}
function frame(size,r,material) {
  const vertices = Array.from({length:8},(_,i)=>[i&1?size:-size,i&2?size:-size,i&4?size:-size]);
  return vertices.flatMap((v,i)=>[1,2,4].filter(bit=>!(i&bit)).flatMap(bit=>beam(v,vertices[i|bit],r,material)));
}
function loop(radius,sections,r,material) {
  return Array.from({length:sections},(_,i)=> {
    const point=n=>[Math.cos(n*TAU/sections)*radius,Math.sin(n*TAU/sections)*radius,0];
    return beam(point(i),point(i+1),r,material);
  }).flat();
}
const outer=frame(1.58,0.105,0);
const inner=frame(1.12,0.085,1);
// Unequal square and hexagonal loops prevent a torus/atom silhouette.
const square=loop(2.05,4,0.075,2);
const hexagon=loop(1.78,6,0.055,0);
const bridges=[...beam([-2.15,0.28,-0.38],[1.9,0.28,0.55],0.13,1),
  ...beam([0.35,-1.95,0.6],[-0.28,1.95,-0.5],0.09,0)];
const coreVertices=[[0.72,0,0],[-0.72,0,0],[0,0.92,0],[0,-0.92,0],[0,0,0.72],[0,0,-0.72]];
const core=[[0,2,4],[4,2,1],[1,2,5],[5,2,0],[4,3,0],[1,3,4],[5,3,1],[0,3,5]]
  .map(f=>({points:f.map(i=>coreVertices[i]),material:2}));

export function machineFaces(time) {
  const yaw=time*TAU/24;
  const nested=time*TAU/(37+Math.SQRT2/10);
  const counter=-time*TAU/(53+Math.sqrt(3)/10);
  const systems=[
    [outer,[0.28,yaw,0.13]],
    [inner,[nested+0.65,0.35,Math.PI/4+nested*0.37]],
    [square,[1.15,nested*0.61,-0.35+counter*0.4]],
    [hexagon,[0.35+counter*0.7,1.12,yaw*0.29]],
    [bridges,[0.4,nested*0.4,-0.3+counter*0.2]],
    [core,[counter,0.6+counter*0.73,0.2]],
  ];
  return systems.flatMap(([mesh,rotation]) => mesh.map(face=>({...face,points:face.points.map(p=>rotate(p,rotation))})));
}

export function createSurface(width,height) {
  return {width,height,cells:Array.from({length:width*height},()=>({char:' ',fg:[0,0,0],bg:[0,0,0]})),depth:new Float64Array(width*height)};
}

// Perspective-correct reciprocal depth also works on oblique, intersecting faces.
export function rasterTriangle(surface, points, shade) {
  const {width,height,depth,cells}=surface;
  const [a,b,c]=points;
  const area=(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  if (Math.abs(area)<1e-8) return;
  const minX=Math.max(0,Math.floor(Math.min(a[0],b[0],c[0])));
  const maxX=Math.min(width-1,Math.ceil(Math.max(a[0],b[0],c[0])));
  const minY=Math.max(0,Math.floor(Math.min(a[1],b[1],c[1])));
  const maxY=Math.min(height-1,Math.ceil(Math.max(a[1],b[1],c[1])));
  for(let y=minY;y<=maxY;y++) for(let x=minX;x<=maxX;x++) {
    const px=x+0.5,py=y+0.5;
    const u=((b[0]-px)*(c[1]-py)-(b[1]-py)*(c[0]-px))/area;
    const v=((c[0]-px)*(a[1]-py)-(c[1]-py)*(a[0]-px))/area;
    const w=1-u-v;
    if(u<0||v<0||w<0) continue;
    const reciprocal=u*a[2]+v*b[2]+w*c[2];
    const index=y*width+x;
    if(reciprocal>depth[index]) {
      depth[index]=reciprocal;
      cells[index]=shade(reciprocal);
    }
  }
}

export function renderMachine(surface,time,{centerX=surface.width/2,centerY=surface.height*0.53,scale=Math.min(surface.width/6.7,surface.height/2.6),reverse=false}={}) {
  const {width,height,cells,depth}=surface;
  const project=([x,y,z])=> {
    const reciprocal=1/(7-z);
    return [centerX+x*scale*7*reciprocal,centerY-y*scale*0.5*7*reciprocal,reciprocal];
  };
  const meshes=machineFaces(time);
  if(reverse) meshes.reverse();
  const ramp='.:-=+*#%@';
  const bases=[[39,187,210],[96,91,191],[143,71,176]];
  for(const face of meshes) {
    let normal=norm(cross(sub(face.points[1],face.points[0]),sub(face.points[2],face.points[0])));
    const center=mul(face.points.reduce((sum,p)=>add(sum,p),[0,0,0]),1/face.points.length);
    const view=norm(sub([0,0,7],center));
    // Outward box faces only. The core winding is similarly consistent.
    if(dot(normal,view)<=0) continue;
    const diffuse=Math.max(0,dot(normal,key));
    const warm=Math.pow(Math.max(0,dot(normal,rim)),5)*0.24;
    const specular=Math.pow(Math.max(0,dot(normal,norm(add(key,view)))),28)*0.32;
    const shade=(reciprocal,edge=false)=> {
      const attenuation=Math.max(0.42,Math.min(1,(reciprocal-0.07)*10));
      const light=Math.pow((0.22+diffuse*0.73+specular+(edge?0.12:0))*attenuation,0.8);
      const base=bases[face.material];
      const fg=base.map((v,i)=>Math.min(230,Math.round(v*light+[80,132,145][i]*specular+[185,117,31][i]*warm)));
      // Amber is confined to real grazing highlights, never a screen-space band.
      if(warm>0.19&&attenuation>0.65) fg.splice(0,3,170,139,88);
      return {char:ramp[Math.min(ramp.length-1,Math.floor(light*8))],fg,bg:[0,0,0]};
    };
    const projected=face.points.map(project);
    for(let i=1;i<projected.length-1;i++) rasterTriangle(surface,[projected[0],projected[i],projected[i+1]],shade);
    // Structural edges share the depth buffer, so rear edges cannot shine through.
    for(let i=0;i<projected.length;i++) {
      const a=projected[i],b=projected[(i+1)%projected.length];
      const steps=Math.ceil(Math.max(Math.abs(a[0]-b[0]),Math.abs(a[1]-b[1]))*2);
      for(let step=0;step<=steps;step++) {
        const t=steps?step/steps:0;
        const x=Math.floor(a[0]+(b[0]-a[0])*t),y=Math.floor(a[1]+(b[1]-a[1])*t);
        if(x<0||x>=width||y<0||y>=height) continue;
        const reciprocal=a[2]+(b[2]-a[2])*t;
        const index=y*width+x;
        if(reciprocal+0.00006>=depth[index]) {
          depth[index]=reciprocal;
          const pixel=shade(reciprocal,true);
          const dx=b[0]-a[0],dy=b[1]-a[1];
          pixel.char=Math.abs(dy)<Math.abs(dx)*0.22?'_':Math.abs(dx)<Math.abs(dy)*0.55?'|':dx*dy>0?'\\':'/';
          cells[index]=pixel;
        }
      }
    }
  }
  return surface;
}
