const test=require('node:test');
const assert=require('node:assert/strict');
const atlas=require('../assets/pet/atlas.json');

test('动作表与实际播放时间一致，工作态只加速常规循环',async()=>{
  const {createPet,EMOTE_DURATIONS}=await import('./state.js');
  const starts=[];
  const pet=createPet({now:()=>0,onChange:(s,restart)=>{if(restart)starts.push(s.animation)}});
  for(const [name,ms] of Object.entries({...EMOTE_DURATIONS,done:1600})){
    const a=atlas.animations[name];
    assert.equal(a.frames.length*1000/a.fps,ms);
    assert.equal(a.loop,false);
    const play=()=>name==='done'?pet.setState(name):pet.setEmote(name);
    starts.length=0;
    play();pet.setMode('work');pet.toggleMenu();play();
    assert.deepEqual(starts,[name,name]);
    assert.equal(pet.snapshot().speed,1);
    pet.tick(ms);
    assert.equal(pet.snapshot().speed,1.4);
  }
});
test('所有帧在三档缩放完整可见，同一格不重复绘制',async()=>{
  const {createPlayer}=await import('./player.js');
  for(const dpr of [1,1.25,1.5]){
    let draws=0;
    const canvas={getContext:()=>({clearRect(){},drawImage(_img,_x,_y,_w,_h,x,y,w,h){
      assert.ok(x>=0 && y>=0 && x+w<=canvas.width && y+h<=canvas.height);
      assert.equal(y+h,canvas.height);
      draws++;
    }})};
    const p=createPlayer({canvas,atlas,image:{},dpr});
    for(const name in atlas.animations){
      p.setAnimation(name);
      atlas.animations[name].frames.forEach((frame,i)=>{
        p.draw(i*100);assert.equal(p.frame,frame);
        const n=draws;p.draw(i*100+10);assert.equal(draws,n);
      });
    }
    assert.ok(draws>100);
  }
});
