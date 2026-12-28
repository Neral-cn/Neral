// Electron 离屏检查，只捕获独立渲染器，不读取桌面。
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'), path=require('node:path'),os=require('node:os');
const root=path.resolve(__dirname,'..');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'neral-proof-')));
app.commandLine.appendSwitch('force-device-scale-factor',process.argv[2]||'1');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:480,height:640,frame:false,backgroundColor:'#eee9df',webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
  const wc=win.webContents,js=s=>wc.executeJavaScript(s);
  await win.loadFile(path.join(root,'index.html'));
  await js('document.fonts.ready.then(()=>true)');
  for(const [name,key] of [['daily','?'],['work','w'],['menu','m']]){
    await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"'+key+'"}))');
    await wait(700);
    console.log('dpr',await js('window.devicePixelRatio'));
    const info=await js(`[...document.querySelectorAll('${name==='menu'?'.pet-sector':'.pet-bar button'}')].filter(e=>{
      const r=e.getBoundingClientRect();
      return r.top<0||r.bottom>innerHeight||r.left<0||r.right>innerWidth||!e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    }).map(e=>e.textContent.trim())`);
    console.log(name,info);
    if(info.length)throw Error('控件越界或遮挡');
    fs.writeFileSync(path.join(root,'build',name+'.png'),(await wc.capturePage()).toPNG());
  }
  await js('for (let key of ["m","d","Escape"]) window.dispatchEvent(new KeyboardEvent("keydown",{key}))');
  for(const [name,key,ms] of [['wave','7',300],['doze','9',1450]]){
    await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"'+key+'"}))');
    await wait(ms);
    fs.writeFileSync(path.join(root,'build',name+'.png'),(await wc.capturePage()).toPNG());
  }
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
