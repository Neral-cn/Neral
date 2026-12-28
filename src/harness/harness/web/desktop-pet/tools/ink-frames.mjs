// Neral 娘 · 像素原画与逐格摄影表。Node + FFmpeg，仅使用项目的完整姿势。
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const stage='../src/assets/stage/atlas';
const poses=JSON.parse(readFileSync(stage+'.json')).sprites;
const stride=readFileSync(stage+'.png').readUInt32BE(16);
const ff=(args,input)=>execFileSync('ffmpeg',['-v','error',...args],{input,maxBuffer:64*1024**2,windowsHide:true});
const raw=ff(['-i',stage+'.png','-pix_fmt','rgba','-f','rawvideo','-']);
const W=120,H=96, frames=[], unique=new Map(), atlas={meta:{artHeight:H,artWidth:176},sprites:{},animations:{}};
let pixels;
const colors={'#':0x23221fff,'+':0xf8f5efff,s:0xfbcdb8ff,b:0xe59986ff,w:0xfff8f5ff,i:0x443644ff,t:0xa45650ff,p:0xf3e9d2ff};
function dot(x,y,c){
  if(x<0||y<0||x>=W||y>=H)throw Error('画布越界 '+[x,y]);
  pixels.writeUInt32BE(c,4*(y*W+x));
}
function ink(x,y,rows,outline=false){
  const points=[];
  rows.split('/').forEach((line,j)=>[...line].forEach((c,i)=>{if(colors[c])points.push([x+i,y+j,colors[c]])}));
  if(outline)for(const [u,v] of points)for(const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]])dot(u+dx,v+dy,colors['+']);
  for(const p of points)dot(...p);
}
function pose(name){
  const {x,y,w,h}=poses[name];
  const left=name.startsWith('prone')?15:name.includes('tilt')?16:name.startsWith('land')?21:22;
  for(let j=0;j<h;j++)for(let i=0;i<w;i++){
    const c=raw.readUInt32BE(4*((y+j)*stride+x+i));
    if(c&255)dot(left+i,H-h+j,c);
  }
}
// 呆毛末梢的三张手绘中间帧。与发根相接的列固定，不平移头部。
const curls=[
  null,
  ['######','########','iiiiiii##','iiiiiiii##','i#####iii#','##...##ii#','#.....#ii#','......#i#','.......#'],
  ['#####','#######','iiiiii##','iiiiiii##','i####iii#','##..##ii#','#....#ii#','.....#ii#','.....#i#','......#'],
  ['#######','#########','iiiiiiii##','iiiiiiiiii##','i#######iii#','##.....#####','#']
];
function curl(n){
  if(!n)return;
  const lines=curls[n];
  for(let y=0;y<10;y++)for(let x=0;x<13;x++)dot(41+x,y,colors[lines[y]?.[x]]||0);
}
// 坐姿表情。眼睑随原画的斜刘海分别落在两条基线上。
function face(eye='open',mouth=''){
  if(eye==='shut'||eye==='happy'){
    ink(41,42,eye==='shut'?'ssiiiiis/sissssss/ssssssss':'ssiiiiss/siisssis/ssssssss');
    ink(55,37,eye==='shut'?'..sss/.ssss/sssss/iiiis/sss':'..sss/.ssss/siiis/isssi/sss');
  }else if(eye==='low'){
    ink(42,41,'iiiiiii/sswwwii/sssssss/sssss');
    ink(55,38,'.iiii/siiws/ssiss/sss');
  }else if(['left','right','wide'].includes(eye)){
    ink(42,41,'wwwwwww/wwwwwww/wwwwwww/swwwwss');
    ink(55,37,'...ww/..www/.wwww/wwwws/swws');
    const offset={left:0,right:3,wide:2}[eye];
    ink(43+offset,41,'ii/##/ii');
    ink(56+Math.min(2,offset),38,'ii/##/ii');
  }
  if(eye==='happy'){ink(43,45,'b.bb');ink(56,42,'bb')}
  if(mouth)ink(51,44,({o:'s##s/siis',a:'####/itt#/sbb',smile:'isssi/siiis',small:'ssss/siis'})[mouth]);
}
const wink=(t)=>t===0?'shut':Math.abs(t)===1?'low':'open';
function add(name,count,draw,loop=false,fps=10){
  const list=[];
  for(let t=0;t<count;t++){
    pixels=Buffer.alloc(W*H*4);draw(t);
    const key=createHash('sha256').update(pixels).digest('hex');
    if(!unique.has(key)){
      const id=name+'_'+String(t+1).padStart(2,'0'),n=frames.length;
      atlas.sprites[id]={x:n%8*W,y:Math.floor(n/8)*H,w:W,h:H,ax:60,ay:83};
      unique.set(key,id);frames.push(pixels);
    }
    list.push(unique.get(key));
  }
  atlas.animations[name]={fps,loop,frames:list};
}
const marks=['#','.#./###/.#.','..#../..#../#####/..#../..#..','..#../...../#...#/...../..#..'];
function glint(x,y,t){if(t>=0&&t<4)ink(x-[0,1,2,2][t],y-[0,1,2,2][t],marks[t],true)}
function listen(t){
  pose('type');
  face(t>=6&&t<23?'right':wink(t-26));
  if(t>=5&&t<17){
    ink(73,27,'#./.#/.#/.#/#.',true);
    if(t>=7&&t<14)ink(76,25,'#../.#./..#/..#/..#/..#/..#/.#./#..',true);
  }
}
add('idle_typing',42,t=>{
  pose('type');face(wink(t-32));
  curl(({4:1,5:2,6:1,8:3,19:1,20:2,21:1,23:3,32:1,33:1})[t]);
  const beat=[0,2,5,7,9,17,19,20,24,26,38].indexOf(t);
  if(beat>=0){
    if(beat%2)ink(60,62,'ss#/s##/##.');
    else ink(67,60,'ss#/###');
    ink(59+beat%3*2,65,'++');
  }
  glint(83,49,t-12);
},true);
add('idle_board',40,t=>{
  pose('board');face(wink(t-28));
  if(t>=7&&t<34)ink(73,50,'#/#./.#');
  if(t>=10&&t<34)ink(75,49,'...#/..#/.#/#');
  glint(92,39,t-12);
},true);
add('listen',32,listen,true);
add('think',38,t=>{
  pose('type');face(t>8&&t<28?'left':wink(t-6));
  for(let i=0;i<3;i++)if(t>=4+5*i&&t<27+2*i)ink(74+i*6,24-(t===6+5*i?2:0),'##/##',true);
},true);
add('speak',30,t=>{
  pose('board');face(wink(t-19),['','o','a','small','','o','small','','','a','o','a','small','',''][t%15]);
},true);
add('wait',46,t=>{
  pose('board');face(t>18&&t<29?'right':wink(t-32));
  const sand=['#####/.###./..#../...../#####','#####/..#../..#../..#../#####','#####/...../..#../.###./#####'];
  ink(76,22,sand[Math.floor(t/6)%3],true);
},true);
add('blocked',36,t=>{
  pose(t>=23&&t<26?'prone_blink':'prone');
  if(t<22)ink(42,30,'##/##/##/##/##/../##/##',true);
},true);
function greet(t){
  const key=['squash','','swing_a','swing_a','','swing_b','swing_b','','swing_a','','','squash'][t]||'';
  pose(key?'land_'+key:'land');
  if(t>0&&t<10)ink(54,44,'i###i/.iti./..b..');
  if([2,3,8].includes(t))ink(77,24,'##../..#./...#/...#',true);
  if([5,6].includes(t))ink(90,31,'..#/..#/.#./#..',true);
}
add('done',16,t=>{greet(Math.min(t,10));glint(77,18,t-2);glint(96,28,t-5);glint(21,43,t-8)});
add('wave',12,greet);
add('look',16,t=>{
  pose('type');curl([0,1,2,1,0,0,0,3,3,0,1,0][t]);face(['open','low','left','left','left','left','low','shut','low','right','right','right','right','right','low','open'][t]);
  if(t===2||t===3)ink(15,34,'#.../.#../..#.',true);
  if(t===9||t===10)ink(72,29,'..#/.#./#..',true);
});
add('doze',24,t=>{
  pose('type');curl(t<3||t>21?0:t<6||t>18?1:2);face(t<2||t>21?'open':t<5||t>19?'low':'shut',t>=7&&t<=12?'o':'');
  for(const [start,x,y,glyph] of [[6,70,32,'###/..#/.#./#../###'],[10,76,24,'####/...#/..#./.#../#.../####'],[14,84,15,'#####/....#/...#./..#../.#.../#..../#####']]){
    if(t>=start&&t<start+8)ink(x+Math.floor((t-start)/3),y-Math.floor((t-start)/2),glyph,true);
  }
});
add('sigh',12,t=>{
  pose('type');curl([0,3,3,0,1,2,2,2,1,1,0,0][t]);face(t===0||t===11?'open':t===1||t>=9?'low':'shut',t>=3&&t<=7?'o':'');
  const breath=['##','###./...#','..###./.#...#/#....#/....##','...###../..#...#./.#.....#/......#./....##..','....##.../..#....#./........#/.......#./.....##..','.#.....#./........./.....#...'];
  if(t>=4&&t<=9)ink(65+(t-4)*2,42-Math.floor((t-4)/2),breath[t-4],true);
});
add('notice',9,t=>{
  pose('type');curl([2,3,3,0,1,2,1,0,0][t]);face(t===0?'shut':t<5?'wide':t<8?'happy':'open',t<5?'o':'smile');
  if(t>0&&t<5)ink(70,18-t,'#...#...#/.#..#..#./.#..#..#./..#...#..',true);
  glint(78,28,t-5);
});
add('hold',20,t=>{
  pose('hold');face(t>9&&t<18?'happy':wink(t-4));
  ink(62,51,'ppppp/ppppp/ppppp');
  if(t>=2)ink(59,51,'#./.#/..#');
  if(t>=4)ink(62,49,'...#/..#./.#../#...');
  if(t>=6)ink(68,50,'#...#/##..#/#.#.#/#..##/#...#');
  glint(81,45,t-8);glint(84,54,t-12);
});
const width=8*W,height=H*Math.ceil(frames.length/8);
const sheet=Buffer.alloc(width*height*4);
frames.forEach((p,n)=>{for(let y=0;y<H;y++)p.copy(sheet,4*((Math.floor(n/8)*H+y)*width+n%8*W),4*y*W,4*(y+1)*W)});
const png=ff(['-f','rawvideo','-s',width+'x'+height,'-pix_fmt','rgba','-i','-','-frames:v','1','-f','image2pipe','-vcodec','png','-'],sheet);
for(const [ext,data] of [['json',Buffer.from(JSON.stringify(atlas,null,2)+'\n')],['png',png]]){
  const path='assets/pet/atlas.'+ext;
  if(process.argv.includes('--check')){if(!readFileSync(path).equals(data))throw Error('图集不一致 '+path)}
  else writeFileSync(path,data);
}
console.log('poses',frames.length,'animations',Object.keys(atlas.animations).length);
if(process.argv.includes('--preview')){
  mkdirSync('build',{recursive:true});
  const cells=Object.keys(atlas.animations).slice(-6),film=[];
  for(let i=0;i<24;i++){
    const page=Buffer.alloc(6*W*H*4);
    cells.forEach((name,k)=>{
      const seq=atlas.animations[name].frames,s=atlas.sprites[seq[Math.min(i,seq.length-1)]];
      for(let y=0;y<H;y++)for(let x=0;x<W;x++){
        const c=sheet.readUInt32BE(4*((s.y+y)*width+s.x+x));
        page.writeUInt32BE(c&255?c:colors['+'],4*((Math.floor(k/3)*H+y)*3*W+k%3*W+x));
      }
    });
    film.push(page);
  }
  ff(['-f','rawvideo','-s','360x192','-r','10','-pix_fmt','rgba','-i','-','-filter_complex','scale=1080:576:flags=neighbor,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none','-y','build/actions.gif'],Buffer.concat(film));
}
