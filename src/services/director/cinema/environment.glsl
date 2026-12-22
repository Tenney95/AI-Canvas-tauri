// Original Tidegate landscape, WebGL 2 edition. Metres, positive Z along the fjord.
// First pass stores linear radiance and a reversible distance in alpha. The surface
// pass reuses that buffer for reflections instead of tracing a second fjord.
precision highp float;
precision highp sampler3D;
out vec4 frag;
uniform sampler3D texNoise;
uniform sampler2D backdrop;
uniform vec2 res;
uniform vec3 eye,forward,right,up,ship;
uniform float lens,t,fogAmount;
uniform int steps,normalTaps,landscape,skyTone;
uniform bool hasPortal,hasJets;
const float TAU=6.2831853;
const float PI=3.14159265;
const vec3 amber=vec3(1.0,.391,.096);
const vec3 pearl=vec3(1.0,.73,.39);
const vec3 haze=vec3(.104,.184,.225);
const vec3 gate=vec3(17.,84.,689.);
float sat(float x){return clamp(x,0.,1.);}
float sq(float x){return x*x;}
float pulse(float x,float w){return exp(-sq(x/w));}
float n3(vec3 p){return textureLod(texNoise,(p+.5)/128.,0.).r;}
float n2(vec2 p){return n3(vec3(p,4.));}
float hash(float p){return fract(sin(p*127.1)*43758.545);}
mat2 rot(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
float fb(vec3 p){
    float a=.5,f=0.;
    for(int i=0;i<6;i++){f+=a*n3(p); p=p.zxy*2.06+vec3(12.1,6.4,7.2); a*=.5;}
    return f;
}
float peak(float x,float z){return fb(vec3(x,z,11.5));}
float flare=0.;
vec3 gateAxis=vec3(0.,0.,1.);
vec3 key=vec3(0.,0.,1.);
float channel(float z){
    return -53.+56.*smoothstep(19.,151.,z)+6.*sin(z*.041-1.9)*(1.-smoothstep(97.,172.,z));
}
float carve(float z){
    return 16.0+3.6*sin(z*.082)+3.8*sin(z*.164+.8)+14.*smoothstep(92.,132.,z)
        + 125.*smoothstep(103.,219.,z) + 140.*smoothstep(215.,400.,z);
}
// Needle-shaped sea stacks. A narrow basalt colonnade on the approach.
float stack(vec3 p,vec2 base,float radius,float h,float lean){
    vec2 q=p.xz-base;
    q.x+=p.y*lean;
    q.y-=p.y*.087;
    float k=clamp(p.y/h,0.,1.);
    float side=max(length(q)*.91,max(abs(q.x),abs(q.y)));
    float relief=radius*(1.-.32*k-.26*sqrt(k));
    return max(side-relief,p.y-h+.46*q.x+.57*q.y);
}
float pillars(vec3 p){
    float a=stack(p,vec2(-45.,208.),11.,37.,.14);
    a=min(a,stack(p,vec2(-30.,218.),6.,16.,-.03));
    a=min(a,stack(p,vec2(-58.,202.),17.,26.,-.02));
    a=min(a,stack(p,vec2(69.,284.),13.,38.,-.07));
    a=min(a,stack(p,vec2(53.,272.),8.,21.,-.15));
    a=min(a,stack(p,vec2(87.,291.),22.,25.,-.03));
    a=min(a,stack(p,vec2(-94.,422.),24.,41.,-.21));
    a=min(a,stack(p,vec2(-65.,429.),8.,11.,-.04));
    a=min(a,stack(p,vec2(131.,509.),32.,26.,.07));
    a=min(a,stack(p,vec2(-109.,409.),9.,57.,-.09));
    a=min(a,stack(p,vec2(122.,491.),11.,24.,-.1));
    a=min(a,stack(p,vec2(97.,479.),6.,12.,.0));
    return a;
}
// Ridge distance in a sinuous fjord with slanting volcanic strata.
float cliff(vec3 p){
    float z=p.z;
    float u=p.x-channel(z);
    vec2 q=vec2(z+sign(u)*44.2,u*.4);
    float mountain=44.+26.*sin(.053*z+sign(u)*1.35)+34.*n2(.063*q);
    float bank=carve(z)-abs(u)+p.y*.14;
    vec3 l=vec3(p.x-.09*p.y,p.y*.26,z+p.y*.11);
    float stacks=pillars(p);
    float d=min(stacks,max(bank, p.y-mountain));
    if(d>34.)return d-12.;
    float k=(n3(l*.098)-.49)*10.+(n3(l*.23)-.5)*4.7+(n3(l*.672)-.5)*1.45;
    float j=(n3(l*1.91)-.45)*.61;
    d=min(max(bank+k+j,p.y-mountain+k*1.4+j),stacks+1.11*k+1.5*j+.46*n3(l*4.5)+2.48*(n3(p*.27)-.5));
    return d;
}
vec3 rockN(vec3 p,float e){
    // Keep the gradient loop dynamic. Some D3D drivers otherwise inline the whole
    // landscape six times into the same program at the first editor open.
    vec3 n=vec3(0.);
    for(int i=0;i<normalTaps;i++){
        vec3 a=i==0?vec3(1.,0.,0.):i==1?vec3(0.,1.,0.):vec3(0.,0.,1.);
        n+=a*(cliff(p+a*e)-cliff(p-a*e));
    }
    return normalize(n+.0001);
}
float traceRock(vec3 ro,vec3 rd,float farT){
    if(landscape!=0)return 1e5;
    float d=.18;
    for(int i=0;i<steps;i++){
        vec3 p=ro+rd*d;
        if(d>=farT||p.z>560.||p.y>120.||p.y<-.55)break;
        float e=cliff(p);
        if(e<.021+d*.00062)return d;
        d+=max(.026,e*.392);
    }
    return 1e5;
}
vec3 cliffColor(vec3 p,vec3 rd,float d){
    float e=.035+.00054*d;
    vec3 N=rockN(p,e);
    vec3 q=p+vec3(p.y*-.1,.0,p.y*.155);
    vec3 r=q*vec3(2.,.91,1.29);
    float b=fb(r);
    vec3 chip=vec3(n3(r+.12),n3(r.zxy+.12),n3(r.yzx+.12))-.5;
    N=normalize(N+chip*.48);
    float cracks=pow(n3(q*vec3(4.,1.,3.)),2.);
    float strata=sin(2.41*p.y+.82*p.z-.59*p.x+4.*n3(p*.3));
    float rough=smoothstep(.04,.76,b+strata*.08+cracks*.17);
    float ao=.26+.74*sat(cliff(p+N*2.)/2.);
    float openSky=sat(.38+N.y*.72);
    float edge=pow(1.-sat(dot(N,-rd)),4.);
    vec3 c=vec3(.022,.043,.055)*(.16+1.43*rough)*openSky*ao;
    c+=vec3(.24,.24,.225)*max(N.y-.66,0.)*rough*ao;
    c+=vec3(.05,.092,.115)*edge*(.27+cracks)*openSky;
    c+=vec3(.141,.109,.072)*pow(sat(dot(N,key)),2.)*(.1+.9*rough)*ao;
    float scatter=smoothstep(.42,.75,fb(q*.54));
    float wet=pow(sat(dot(reflect(rd,N),key)),20.);
    c+=vec3(.285,.266,.225)*smoothstep(.25,.94,N.y)*(.3+scatter)*ao;
    c+=pearl*wet*(.16+.30*smoothstep(132.,238.,p.z));
    c*=.54+.46*smoothstep(0.,2.4,p.y);
    return c;
}
// High, wind-sheared shelves of clouds. Each layer is anchored in the same world as the ring.
vec3 clouds(vec3 ro,vec3 rd){
    float h=max(.002,rd.y);
    vec3 p=ro+rd*((194.-ro.y)/(h+.048));
    vec3 v=p*vec3(.0028,.003,.0037)+vec3(-t*.009,3.,8.);
    float bulk=fb(v);
    float streaks=fb(v*3.+bulk*.76);
    float edge=fb(v*10.+streaks*2.);
    float density=smoothstep(.38,.665,bulk*.63+streaks*.35+edge*.18+.11*h);
    float light=pow(sat(dot(rd,key)),14.);
    vec3 base=mix(vec3(.302,.33,.331),vec3(.024,.061,.104),smoothstep(.05,.38,h));
    base+=pearl*light*(.68+.16*edge);
    vec3 shadow=vec3(.017,.04,.056)*(.6+1.3*streaks);
    float rim=pow(1.-density,2.)*(.23+streaks);
    vec3 c=mix(base,shadow+vec3(1.,.54,.23)*light*rim,smoothstep(.057,.27,h)*density);
    c+=vec3(.271,.111,.038)*pow(sat(dot(rd,gateAxis)),16.);
    return c;
}
// The relief of each ridge is lit by sampling the rising and falling strata.
vec3 ranges(vec3 ro,vec3 rd,vec3 sky,float limit){
    vec3 c=sky;
    for(int i=0;i<5;i++){
        float k=float(i);
        float depth=1490.-k*252.;
        if(depth-ro.z>limit*rd.z)continue;
        vec3 p=ro+rd*((depth-ro.z)/max(.035,rd.z));
        float u=p.x/depth-.016;
        float w=1.-.93*exp(-sq((u+.032-.014*k)*(3.2+.54*k)));
        float a=u*(7.8+k*.76)+28.*k;
        float y=p.y/depth;
        float high=peak(a,9.35+k);
        float mountain=(.016+.26*high+.142*n2(vec2(a*.39,9.4)))*w*(1.37-k*.207);
        mountain+=.062*(peak(a*6.,17.+k)-.43);
        mountain+=.045*peak(a*13.,13.+k)*w;
        if(y>mountain+.002)continue;
        vec2 q=vec2(a*1.7+sign(u)*y*3.,y*11.+k*13.);
        vec3 warp=vec3(q,3.52*k);
        float s1=fb(warp*1.71);
        float s2=fb(warp*4.7);
        vec3 v=vec3(q*vec2(2.92,1.52)+s1*3.52+s2*.56,k*19.4);
        float ravine=fb(v);
        float rag=fb(v*3.+2.*ravine);
        float stone=.55*ravine+.45*rag;
        float nd=sat(.53-5.*(fb(v+vec3(.14*sign(u),.07,.0))-ravine)-.54*rag);
        float snow=smoothstep(.128,.19,y+.27*(stone-.56)+nd*.041-.28*(mountain-y));
        vec3 m=vec3(.008,.017,.029)+vec3(.10,.117,.128)*nd*sq(stone)+vec3(.143,.157,.161)*snow*nd;
        if(landscape==2){
            float cap=smoothstep(.027,.14,y+.24*(stone-.47)+nd*.05-.34*(mountain-y));
            m=mix(m,vec3(.234,.37,.55)+nd*vec3(.96,.73,.452),cap*.88);
        }
        float f=sat(.683-.151*k+.39*(1.-smoothstep(.0,.058,y+.03*(s1-.5))));
        vec3 mist=haze+pearl*.164*pow(sat(dot(rd,gateAxis)),28.);
        m=mix(m,mist,f);
        c=mix(c,m,smoothstep(-.001,.001,mountain-y));
    }
    return c;
}
// A unit-sphere slice through a scattered 3D field. The direction stays continuous when the camera
// turns past the horizon. The pixel footprint prevents small points from flickering in the preview.
vec3 starlight(vec3 dir, float scale){
    vec3 p=dir*scale;
    vec3 cell=fract(floor(p)*vec3(.1031,.11369,.13787));
    cell+=dot(cell,cell.zyx+31.32);
    vec3 h=fract((cell.xxy+cell.yzz)*cell.zyx);
    vec3 delta=fract(p)-(.18+.64*h);
    float power=fract(dot(h,vec3(137.61,37.11,43.53)));
    float heat=fract(dot(h,vec3(27.7,13.5,65.2)));
    float strength=pow(power,6.);
    float area=sq(.033+.052*strength);
    float width=area+sq(min(.082,.43*scale/max(1.,res.x*lens)));
    vec3 tint=mix(vec3(.53,.73,1.),vec3(1.,.73,.47),heat*heat);
    return tint*(.08+1.41*strength)*area/width*exp(-dot(delta,delta)/width);
}
// The unbounded orbit can turn past both poles of the lens. Intersect a real sphere
// in view-direction space so a broadside view cannot flatten or mirror the clouds.
vec3 orbitSky(vec3 rd){
    vec3 centre=normalize(vec3(-.335,-.942,.024));
    vec3 sun=normalize(vec3(-.148,-.18,.973));
    float plane=dot(rd,centre);
    float edge=.252-plane;
    float sunrise=sat(dot(rd,sun));
    float light=pow(sunrise,21.);
    vec3 c=vec3(0.);
    if(edge>0.){
        float band=dot(rd,vec3(-.4,1.,-.16));
        c=vec3(.005,.009,.022)+vec3(.085,.173,.26)*pow(fb(rd*3.4),2.)*exp(-sq(band/.49));
        c+=starlight(rd,118.)+.37*starlight(rd.zxy,241.);
        c+=.025*vec3(.3,.24,.87)*pow(fb(rd*19.),2.);
    }else{
        // Unit distance to centre, radius sqrt(1 - .252²). Rotate the entire globe
        // before sampling so that coasts and weather remain registered through the arc.
        float nearT=plane-sqrt(max(0.,plane*plane-sq(.252)));
        vec3 n=normalize(rd*nearT-centre);
        float day=smoothstep(-.24,.38,dot(n,sun));
        n.xz=rot(.006*t)*n.xz;
        float land=fb(n*13.);
        float ridges=fb(n*76.+land*3.);
        float clouds=fb(n*219.+ridges*2.+vec3(t*.035,0.,0.));
        float mass=smoothstep(.454,.609,.68*ridges+.32*land);
        vec3 ground=mix(vec3(.003,.032,.073),vec3(.085,.123,.115),mass);
        float vapour=smoothstep(.422,.65,.56*clouds+.44*ridges);
        c=mix(ground,vec3(.465,.576,.67),vapour);
        c*=vec3(.038,.056,.092)+day*vec3(.342,.383,.446);
        c+=vec3(.75,.404,.159)*light*exp(edge*7.)*(.28+vapour);
        // Group night lights into small coastal clusters under the cloud layer.
        float coast=pulse(mass-.61,.25)*smoothstep(.54,.68,fb(n*105.));
        float cities=smoothstep(.56,.83,n3(n*1340.))*coast;
        c+=vec3(1.12,.56,.184)*cities*(1.-vapour)*(1.-day)*smoothstep(.016,.092,-edge);
    }
    c+=vec3(.048,.32,.83)*(.72+.28*sunrise)*(.16*exp(-abs(edge)*21.)+.79*exp(-abs(edge)*121.));
    c+=vec3(1.,.878,.711)*light*(.45*exp(-abs(edge)*22.)+2.1*exp(-abs(edge)*108.));
    c+=vec3(1.,.63,.294)*exp(-length(rd-sun)*22.)*3.;
    return c;
}
// Beyond the gate: an alien limb in orbit, visible after the ignition front.
vec3 farSide(vec2 q, float r, vec3 dir) {
    vec2 a=q/66.;
    vec2 starpos=a*52.;
    float star=hash(floor(starpos.x)*11.+floor(starpos.y)*223.);
    float mag=length(fract(starpos)-.5);
    vec3 field=vec3(.006,.011,.023);
    field+=vec3(.083,.167,.254)*pow(fb(vec3(a*2.,3.2)),2.)*exp(-sq((a.y-.4*a.x)/.65));
    if(landscape==3)field+=starlight(dir,118.)+.37*starlight(dir.zxy,241.);
    else field+=vec3(.67,.86,1.)*step(.925,star)*exp(-sq(mag*10.))*(.21+star);
    vec2 p=a-vec2(-.82,-1.45+.017*(t-9.));
    float R=1.78;
    float rad=length(p);
    float delta=rad-R;
    vec3 col=field;
    vec2 sun=vec2(.52,.85);
    float sunrise=pow(sat(dot(normalize(p),sun)),32.);
    if(delta<0.){
        vec3 n=vec3(p,sqrt(max(.0,R*R-rad*rad)))/R;
        float land=fb(n*8.+vec3(0,0,t*.018));
        float f=fb(n*61.+land*3.);
        vec3 surf=mix(vec3(.006,.025,.042),vec3(.15,.236,.281),smoothstep(.415,.634,.54*land+.46*f));
        surf+=vec3(.231,.232,.205)*smoothstep(.58,.68,f+.13*land);
        col=surf*(.12+sunrise*(.09+.63*exp(delta*7.)));
    }
    col+=vec3(.074,.456,.92)*(.13*exp(-abs(delta)*9.)+.57*exp(-abs(delta)*49.));
    col+=vec3(.86,.974,1.)*sunrise*(.38*exp(-abs(delta)*8.)+2.1*exp(-abs(delta)*59.));
    col+=vec3(1.,.55,.179)*exp(-length(p-sun*R)*12.)*2.;
    if(landscape!=3)col+=amber*pow(sat(r/66.),13.)*.86;
    return col;
}
// Eroded concentric metal plates, a recessed source, and the travelling ignition wave.
vec3 portal(vec3 ro,vec3 rd,vec3 bg){
    vec3 gn=normalize(vec3(-.236,.067,-1.));
    vec3 gx=normalize(cross(gn,vec3(0,1,0)));
    vec3 gy=cross(gx,gn);
    float dist=dot(gate-ro,gn)/min(-.075,dot(rd,gn));
    vec3 at=ro+rd*dist-gate;
    vec2 q=vec2(dot(at,gx),dot(at,gy));
    float r=length(q),a=atan(q.y,q.x);
    float da=abs(a-PI*.5);
    da=min(da,TAU-da);
    float opening=smoothstep(5.75,8.56,t);
    float hot=smoothstep(5.45+da*.86,6.06+da*.86,t);
    float flash=pulse(t-8.63,.27);
    vec3 c=bg;
    vec3 warm=vec3(1.,.227,.031);
    float glow= (.075+hot*.79+.9*flare);
    c+=warm*glow*(.66*exp(-abs(r-68.)*.089)+1.27*exp(-abs(r-67.)*.56));
    float beams=fb(vec3(normalize(q+.001)*9.,.3*t));
    c+=pearl*.14*beams*(1.-smoothstep(45.,103.,r))*opening;
    if(r<66.){
        float i=fb(vec3(q*.035,12.+.13*t));
        float w=.85+.15*sin(58.*log(1.+r*.19)-t*3.+i*15.);
        c=mix(c,vec3(.173,.109,.061)+.25*pearl*i,.30+opening*.34);
        c+=warm*(.42+flare)*pow(r/66.,6.)*w+vec3(1.,.28,.025)*exp(-abs(q.x)*.34)*flare*.28;
    }
    float contact=smoothstep(8.66,9.53,t);
    if(r<66.&&t>8.66){
        float hole=73.*contact;
        float blend=smoothstep(-6.,6.,hole-r);
        c=mix(c,farSide(q,r,rd),blend);
        c+=pearl*1.6*exp(-abs(hole-r)*.43)*(1.-contact);
    }
    float az=(a+PI)/TAU;
    float edge=az*54.;
    float s=hash(floor(edge)+2.);
    float b=mod(edge,1.);
    float slot=smoothstep(.028,.063,min(b,1.-b));
    float front=(r-72.7)+.4*s;
    float f=abs(front);
    float sector=abs(fract(az*12.)-.5);
    float depth=4.85+(.28+s)*slot+.74*step(.44,sector);
    float p=az*513.;
    float detail=n2(vec2(p,front*1.7));
    if(f<depth || (f<8.3&&sector>.436) || (f<7.31&&b<.115&&s>.4)){
        float groove=step(.945,fract(p*.33))+.42*step(.88,fract(r*1.05));
        float polish=sat(.18+sin(a+.2)*.36+cos(a-.5)*.4);
        vec3 metal=mix(vec3(.015,.023,.030),vec3(.136,.122,.097),polish);
        c=metal*(.32+.88*slot)*(.38+.84*detail)*max(.15,1.-.61*groove);
        c+=.068*pearl*(pulse(f-depth,.27)+pulse(f-4.7,.18));
        c+=warm*glow*(.30*pulse(front+4.8,1.15)+.41*pulse(front-3.94,.27));
        if(fract(p)<.35&&s>.25)c+=pearl*(.33+1.8*hot)*pulse(front-1.2,.44);
        c+=warm*hot*step(.44,sector)*.24*step(.65,fract(p*.5));
    }
    // Broken outer annuli and moving satellites.
    float phase=az*29.+.02*t;
    float h=hash(floor(phase));
    if(abs(r-82.-2.*h)<(.35+1.09*h)&&fract(phase)>.083&&h>.24)
        c=vec3(.071,.082,.086)*(.45+detail)+.12*pearl*step(.88,fract(phase));
    if(abs(r-86.)<.36&&sector>.24)c=vec3(.114,.114,.104);
    if(abs(r-63.)<.65&&fract(az*24.)<.90)c=mix(c,vec3(.072,.066,.061),.83);
    c+=warm*(pulse(r-66.69,.76)*9.+pulse(r-67.,2.3)*1.72)*glow;
    c+=pearl*hot*(1.+2.*flare)*pulse(r-66.72,.42);
    c+=warm*glow*pulse(r-80.2,.42)*.84;
    float mist=1.-smoothstep(-2.,22.,at.y+gate.y);
    c=mix(c,vec3(.52,.401,.28),.48*mist);
    c+=pearl*(1.5*flash+.22*flare)*(1.-contact)*exp(-r*.029);
    if(t>8.53){
        float wave=(t-8.53)*92.;
        c+=amber*exp(-abs(r-wave)*.21)*.45*exp(-wave*.012);
    }
    return c;
}
vec3 highland(vec3 ro,vec3 rd){
    vec3 sky=clouds(ro,rd);
    vec3 relative=vec3(ro.xy,landscape==0?ro.z:ro.z*.12);
    vec3 dir=vec3(rd.xy,abs(rd.z));
    if(landscape==2){
        // Cylindrical panorama also holds up when the tracking camera swings broadside.
        dir=vec3(atan(rd.x,-rd.z)+.38,rd.y*1.21,1.);
    }
    if(landscape!=3)sky=ranges(relative,dir,sky,1e5);
    if(landscape==2){
        float sun=length(rd-key);
        sky+=pearl*(.64*exp(-sun*8.)+4.8*exp(-sun*47.));
    }
    if(skyTone==1)sky*=vec3(1.18,1.59,1.81);
    if(skyTone==2)sky*=vec3(1.52,.92,.76);
    if(skyTone==3 || landscape==3){
        sky*=vec3(.081,.163,.274);
        sky+=starlight(rd,162.)*smoothstep(.09,.23,rd.y);
    }
    if(hasPortal && rd.z>.35 && ro.z<gate.z-2.)sky=portal(ro,rd,sky);
    return sky;
}
// Mists attenuate with accumulated path and gather at the base of the cliffs.
vec3 atmosphere(vec3 ro,vec3 rd,float depth,vec3 c){
    float d=min(depth,520.);
    vec3 p=ro+rd*d;
    float gold=pow(sat(dot(rd,gateAxis)),27.);
    vec3 scatter=haze*(.43+.4*smoothstep(30.,170.,ro.z))+pearl*gold*(.23+.31*flare);
    float fall=exp(-max(.0,.5*(p.y+ro.y))*.047);
    float low=fb(p*vec3(.022,.1,.026)+vec3(t*.065,3.,0.));
    float a=1.-exp(-d*(.0021+.0036*exp(-.007*ro.z)+.006*fall*(.33+low)));
    float fogbank=smoothstep(.14,.68,low)*exp(-.091*max(.01,p.y))*smoothstep(12.,82.,d);
    a=mix(a,.91,fogbank*.73);
    float stackMask=smoothstep(128.,180.,p.z);
    a*=1.-stackMask*.62*(.76+.24*smoothstep(0.,16.,p.y));
    a=mix(a,.87,fogbank*stackMask);
    scatter=mix(scatter,vec3(.102,.172,.205)+pearl*gold*.54,stackMask*.36);
    return mix(c,scatter,sat(a*fogAmount));
}
vec3 world(vec3 ro,vec3 rd,float depth){
    vec3 c=vec3(0.);
    if(depth<1e5){
        vec3 p=ro+rd*depth;
        c=atmosphere(ro,rd,depth,cliffColor(p,rd,depth));
    }else{
        c=(landscape==3 && !hasPortal)?orbitSky(rd):highland(ro,rd);
        float gold=pow(sat(dot(rd,gateAxis)),25.);
        float fog=(.43-.342*smoothstep(45.,155.,ro.z))*(1.-smoothstep(.03,.34,rd.y));
        if(landscape!=3)c=mix(c,haze+gold*pearl*.32,sat(fog*fogAmount));
    }
    return c;
}
float swell(vec2 p){
    vec2 v=p+vec2(-1.48,.98)*t;
    return .188*sin(.514*v.x+.39*v.y+.89*sin(v.y*.59))+.097*sin(dot(p,vec2(.378,1.22))-t*1.71)
        +.092*sin(dot(p,vec2(-1.09,.46))-1.54*t)+.08*(n2(.9*v)-.48);
}
float chop(vec2 p,float dist){
    vec2 q=rot(.36)*p;
    float lobes=.053*n2(q*vec2(1.,2.2)+t*vec2(.58,1.62));
    lobes+=.029*n2(q*vec2(2.,5.)-t*vec2(.7,1.7));
    lobes+=(.014*n2(q*vec2(4.,9.)+t*vec2(1.9,1.2))+.006*n2(q*vec2(7.,18.)-.89*t))*exp(-dist*.0064);
    return lobes;
}
float surface(vec2 p,float dist){return swell(p)+chop(p,dist);}
// Project reflected rays back into the linear colour pass. It includes the current
// geometry, its lights and the opening gate, so local redesigns also change the reflection.
vec3 reflected(vec3 dir) {
    vec2 plane=lens*vec2(dot(dir,right),dot(dir,up))/max(dot(dir,forward),.08);
    vec2 uv=.5+plane*vec2(1.,res.x/res.y);
    float outside=length(max(abs(uv-.5)-.47,vec2(0.)));
    return mix(textureLod(backdrop,clamp(uv,.001,.999),0.).rgb,haze,smoothstep(.006,.24,outside));
}
vec3 water(vec3 ro,vec3 rd,inout float d, vec3 ship){
    vec3 p=ro+rd*d;
    float e=.035+min(.0023*d,.41);
    vec2 v=vec2(e,0.);
    float H=surface(p.xz,d);
    vec2 slope=vec2(surface(p.xz+v.xy,d)-surface(p.xz-v.xy,d),surface(p.xz+v.yx,d)-surface(p.xz-v.yx,d))/(2.*e);
    slope*=.8*exp(-d*.008)+.079;
    vec3 N=normalize(vec3(-slope.x,1.,-slope.y));
    vec3 R=reflect(rd,N);
    float fres=.034+.83*pow(1.-sat(dot(-rd,N)),4.);
    vec3 sr=R;
    sr.y=max(.015,abs(sr.y));
    vec3 env=reflected(sr);
    if(d>47.){
        vec3 mr=reflect(rd,vec3(0,1,0));
        mr=normalize(mr+vec3(-slope.x*1.12+H*.024,-slope.y*.82,0.));
        mr.y=abs(mr.y);
        vec3 mirror=reflected(mr);
        env=mix(env,mirror,.87*smoothstep(47.,112.,d));
    }
    vec3 seabed=mix(vec3(.003,.012,.018),vec3(.018,.073,.081),sat(.41+.75*H+.47*slope.y));
    vec3 c=seabed*(1.-fres)+env*fres*.86;
    c+=pearl*pow(sat(dot(sr,key)),632.)*.68;
    float coast=landscape==0?max(0.,carve(p.z)-abs(p.x-channel(p.z))):25.;
    float foam=1.-smoothstep(.07,2.75+H*4.,coast);
    foam*=smoothstep(.32,.77,fb(vec3(p.xz*2.,1.4*t))+.15*H);
    c=mix(c,vec3(.27,.336,.345),.92*foam);
    if(hasJets){
    vec3 plume=normalize(vec3(ship.x,-ship.y,ship.z-3.6)-ro);
    vec2 dist=(plume.xy-rd.xy)*vec2(1.,.31);
    float smear=exp(-dot(dist,dist)*1550.)*(.72+.28*sin(p.x*9.4+4.*p.z+t*1.4));
    c+=vec3(.074,.281,.401)*smear*sq(sat(.64+H*.68-.87*slope.y));
    float along=ship.z-p.z;
    if(along>0.&&along<58.){
        float wake=abs(p.x-ship.x);
        float churn=pulse(wake-.26*along,1.2+along*.045)*exp(-.074*along);
        c+=vec3(.195,.295,.322)*churn*sat(.87-.055*ship.y)*n2(p.xz*1.62);
    }
    }
    c=atmosphere(ro,rd,min(74.,d),c);
    float horizon=1.-smoothstep(.0,.041,-rd.y);
    return mix(c,haze*.68+pearl*.22*pow(sat(dot(rd,gateAxis)),38.),horizon);
}
// Wind-swept snow, sleepers and guide rails. Filter repetitions by pixel footprint.
vec3 snowfield(vec3 ro,vec3 rd,float d){
    vec3 p=ro+d*rd;
    float x=abs(p.x), z=p.z;
    vec2 q=p.xz*vec2(.084,.037);
    float dust=fb(vec3(q,16.2));
    float drift=fb(vec3(q*vec2(3.7,1.4)+dust,1.8));
    float furrows=fb(vec3(p.x*.54,p.z*.231,19.2+drift*2.5));
    vec3 color=mix(vec3(.079,.143,.25),vec3(.52,.605,.7),sat(.1+1.12*dust-.76*drift+furrows*.48));
    color*=.64+smoothstep(.15,.69,furrows)*.48;
    color+=vec3(.078,.051,.02)*smoothstep(.46,.61,furrows);
    float bank=smoothstep(1.65,2.41,x)*(1.-smoothstep(2.45,3.16,x));
    color-=vec3(.077,.114,.135)*bank*(.7+.3*sin(p.z*7.));
    color+=.093*n2(p.xz*vec2(41.,26.))*exp(-d*.041);
    color+=pearl*pow(sat(dot(normalize(vec3(rd.x,.05,rd.z)),key)),16.)*dust;
    float blur=clamp(d*.0017,.004,.29);
    float bed=1.-smoothstep(1.52,1.94+drift*.5,x);
    float crossbar=1.-smoothstep(.11,.12+blur,abs(fract(z*1.11)-.5));
    vec3 foundation=mix(vec3(.042,.062,.079),vec3(.093,.112,.135),crossbar);
    foundation*=.65+.49*n2(12.*p.xz);
    foundation+=vec3(.342,.431,.48)*smoothstep(.94,1.91,x)*furrows;
    float rail=1.-smoothstep(.052,.072+blur,abs(x-1.02));
    foundation=mix(foundation,vec3(.51,.6,.69),rail);
    color=mix(color,foundation,bed);
    float shadow=pulse(p.x-.51,2.48)*smoothstep(-10.,-6.,ship.z-z)*(1.-smoothstep(35.,45.,ship.z-z));
    color*=1.-.77*shadow;
    float streak=sin(p.x*4.+.43*p.z+t*4.)*.1+.9;
    float spray=fb(vec3(p.x*.82,z*.077,t*.4));
    float wake=pulse(x-2.45,1.57)*smoothstep(-7.,12.,ship.z-z)*(1.-smoothstep(47.,83.,ship.z-z));
    color+=.41*streak*smoothstep(.42,.72,spray)*exp(-d*.023)*(.34+2.4*wake);
    return mix(color,haze+vec3(.08,.089,.096),sat((1.-exp(-d*.015))*fogAmount));
}
void main(){
    vec2 uv=(gl_FragCoord.xy-.5*res)/res.x;
    vec3 ro=eye;
    vec3 rd=normalize(forward*lens+uv.x*right+uv.y*up);
    flare=hasPortal?1.55*pulse(t-8.66,.47)+.28*smoothstep(8.41,9.,t):0.;
    key=normalize(landscape==2?vec3(-.16,.104,-1.):vec3(.294,.245,1.));
    gateAxis=hasPortal?normalize(gate-ro):key;
#ifdef LAND_PASS
    float depth=traceRock(ro,rd,1e5);
    vec3 c=world(ro,rd,depth);
    float z=max(.08,depth*dot(rd,forward));
    // Match the Three.js projection for in-camera terrain occlusion (near .08, far 4000).
    gl_FragDepth=clamp(4000./3999.92*(1.-.08/z),0.,1.);
    frag=vec4(max(c,vec3(.0)),1./(1.+.02*depth));
#else
    vec4 land=textureLod(backdrop,gl_FragCoord.xy/res,0.);
    float depth=(1./max(.0005,land.a)-1.)*50.;
    vec3 c=land.rgb;
    if(landscape!=3 && rd.y<-.0001 && ro.y>0.){
        float d=-ro.y/rd.y;
        if(landscape!=2){
            for(int j=0;j<4;j++){
                vec3 p=ro+rd*d;
                d=mix(d,(ro.y-swell(p.xz))/(-rd.y),.73);
            }
        }
        if(d>0. && d<depth){
            depth=d;
            c=landscape==2?snowfield(ro,rd,d):water(ro,rd,d,ship);
        }
    }
    if(landscape!=3){
    // A warm slit between the cloud shelves casts intermittent shafts across wind-blown spray.
    vec3 sunbeam=vec3(rd.x-.42*rd.y,rd.z,0.);
    float lateral=dot(sunbeam,vec3(.8,.23,.0))+.0005*ro.x;
    float ray=fb(vec3(lateral*17.,t*.056,12.737));
    float wisps=n3(vec3(lateral*84.,t*.026,2.));
    float m=smoothstep(.38,.79,ray+.08*wisps)*pow(sat(dot(rd,key)),5.);
    float opacity=smoothstep(24.,146.,depth);
    c+=vec3(.19,.119,.066)*m*opacity*smoothstep(-.25,.31,rd.y)*(.33+.67*smoothstep(3.,6.,t));
    // Sea smoke catches warm sunlight close to the far shore, hiding the waterline.
    float seaLine=rd.y+ro.y/(landscape==2?198.:max(250.,gate.z-ro.z));
    float eddy=fb(vec3(rd.x*24.+t*.046,seaLine*103.,t*.06));
    float coastal=pulse(seaLine,.009+.021*eddy)*smoothstep(82.,340.,depth);
    if(landscape==2)coastal=1.4*pulse(seaLine,.027+.044*eddy)*smoothstep(55.,218.,depth);
    vec3 glowFog=haze*.81+pearl*(.16+flare*.26)*exp(-sq(length(rd-gateAxis)/.303));
    c=mix(c,glowFog,sat(coastal*.57*fogAmount));
    if(landscape==2){
        vec3 ice=vec3(.172,.25,.306)+pearl*.41*exp(-sq(length(rd-key)/.43));
        float snowHaze=(1.-smoothstep(.0,.038+.049*eddy,abs(rd.y)))*smoothstep(64.,234.,depth);
        c=mix(c,ice,sat(snowHaze*max(.44,fogAmount)));
        float gust=smoothstep(.42,.73,fb(vec3(rd.x*9.,rd.y*91.,t*.243)));
        c+=vec3(.19,.213,.246)*gust*pulse(rd.y+.041,.065)*smoothstep(43.,123.,depth);
    }
    }
    // Optical veil from the far horizon and a brief anamorphic streak at ignition.
    float ang=length(rd-gateAxis);
    float K=hasPortal?smoothstep(4.,7.3,t):0.;
    c+=vec3(1.,.45,.13)*(.028+.039*flare)*K*exp(-sq(ang/.26));
    c+=pearl*K*flare*.34*exp(-abs(dot(rd-gateAxis,up))*349.-ang*4.5);
    c*=1.-.82*dot(uv,uv);
    frag=vec4(max(c,vec3(0.)),1.);
#endif
}
