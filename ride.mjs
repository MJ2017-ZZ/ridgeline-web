import {enter} from './loader.mjs'
import {controls,recordings} from './controls.mjs'
const get=id=>document.getElementById(id)
const saveKey='ridgeline.2.5.1.web'
const params=new URLSearchParams(location.search)
const lite=params.has('lite')
const silent=params.has('silent')
function preferences(){
 let o
 try{o=JSON.parse(localStorage.getItem(saveKey))}catch{}
 const valid=(k,lo,hi,fallback)=>Number.isInteger(o?.[k])&&o[k]>=lo&&o[k]<=hi?o[k]:fallback
 const records=new Float32Array(60)
 if(Array.isArray(o?.records)&&o.records.length===60)
  o.records.forEach((v,i)=>{if(Number.isFinite(v)&&v>=0&&v<100000)records[i]=v})
 return {line:valid('line',0,9,9),level:valid('level',0,2,0),view:valid('view',0,3,0),
         weather:valid('weather',-1,1,0),adaptive:true,ss:lite?1:params.has('hq')?2:params.has('native')?1:valid('ss',1,2,undefined),
         materialSize:lite?1024:2048,silent,records}
}
function persist(mod,s){
 const ptr=mod._recordData()>>>2
 const data={line:s[5],level:s[6],view:s[7],weather:s[8],ss:s[9],records:Array.from(mod.HEAPF32.subarray(ptr,ptr+60))}
 try{
   if(lite||params.has('native')||params.has('hq'))data.ss=JSON.parse(localStorage.getItem(saveKey))?.ss
   localStorage.setItem(saveKey,JSON.stringify(data))
 }catch{}
}
const phases={core:'유타 지형 복원 중',atlas:'능선과 하늘 준비 중',scan:'라이더와 코스 소재 준비 중',audio:'현장 녹음 준비 중',ready:'출발대 준비 중'}
let phase=0
function bar(n){
 get('track').firstElementChild.style.transform='scaleX('+n/100+')'
 get('track').setAttribute('aria-valuenow',Math.floor(n))
 get('pct').textContent=Math.floor(n)+'%'
}
function progress(n,total,group,reused=0){
 if(reused>1e6)get('extra').textContent='캐시 '+Math.round(reused/1e6)+' MB 재사용'
 if(Object.keys(phases).indexOf(group)>=phase){
   get('message').textContent=phases[group];phase=Object.keys(phases).indexOf(group)
 }
 bar(95*n/total)
 get('count').textContent=(n/1e6).toFixed(0)+' / '+(total/1e6).toFixed(0)+' MB'
}
function stage(n){
 if(!get('intro').hidden){
   get('message').textContent=n===3?'햇빛과 그림자 계산 중':'코스 설치 중'
   bar(95+({0:0,1:1,2:2,4:3,3:4}[n]||0))
 }
}
let tipTimer
function toast(msg){
 get('toast').textContent=msg;clearTimeout(tipTimer)
 tipTimer=setTimeout(()=>get('toast').textContent='',2100)
}
function downloadShot(canvas){
 const tag='Ridgeline-'+new Date().toISOString().replaceAll(':','-')+'.png'
 canvas.toBlob(blob=>{
    if(!blob){toast('화면을 저장하지 못했어.');return}
    const link=document.createElement('a')
    const url=URL.createObjectURL(blob)
    link.href=url;link.download=tag
    document.body.appendChild(link);link.click();link.remove()
    setTimeout(()=>URL.revokeObjectURL(url),60000)
 },'image/png')
}
function resize(canvas,mod){
 const units=Math.min(lite?80:160,Math.max(60,Math.round(canvas.clientWidth*devicePixelRatio/16)))
 const w=units*16,h=units*9
 if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;mod?._setSize(w,h)}
}
export async function start(stopWith){
 const canvas=get('scene'),opt=preferences(),windowsLink=get('windows')
 let stopped=false,game,audio,raf=0
 function report(err){
   if(stopped)return
   stopped=true
   cancelAnimationFrame(raf)
   audio?.stop()
   game?.device.destroy()
   const message=String(err.message||err).slice(0,260)
   console.error(message)
   const text=/fetch|network/i.test(message)?'다운로드가 끊겼어. 연결을 확인하고 다시 시도해 줘. 받은 코스 데이터는 가능한 한 재사용해.':
     /memory|allocation/i.test(message)?'그래픽 또는 시스템 메모리가 부족해. 다른 탭을 닫고 다시 실행해 줘.':message
   stopWith(text,!lite)
 }
 try{
   resize(canvas)
   game=await enter(canvas,{progress,stage,report},opt)
   if(stopped){game.device.destroy();return}
   const {mod,device,frame}=game
   let last=0,lastFps=0,frames=0,fps=0,inFlight=0,dirty=true,needsSize=false,delay
   const wake=(reset=false)=>{dirty=true;if(reset)last=0}
   const keys=controls(canvas,mod,get('touch'),audio=recordings(mod,toast),wake,toast,silent)
   resize(canvas,mod)
   let state=frame(0)
   await device.queue.onSubmittedWorkDone()
   if(stopped)return
   bar(100)
   get('message').textContent='출발 준비 완료'
   let stamp=''
   function loop(now){
     if(stopped)return
     raf=requestAnimationFrame(loop)
     if(document.hidden||inFlight>=2)return
     const gap=now-last
     const delay=state[1]||state[3]||!keys.usable()?100:state[0]===0?1000/30-.55:0
     if(!dirty&&gap<delay&&!keys.padConnected())return
     try{
       if(needsSize){resize(canvas,mod);needsSize=false;last=0}
       keys.poll()
       const dt=last?Math.max(0,Math.min(.08333,gap/1000)):0
       last=now;dirty=false
       if(!lastFps)lastFps=now
       if(now-lastFps>=650){
          fps=frames*1000/(now-lastFps);frames=0;lastFps=now
       }
       state=frame(dt,fps);frames++
       if(state[34])downloadShot(canvas)
       inFlight++
       device.queue.onSubmittedWorkDone().then(()=>inFlight--,report)
       keys.reflect(state,now)
       const hideDownload=state[0]!==0||!!state[2]||!!state[3]
       if(windowsLink&&windowsLink.hidden!==hideDownload){
         if(hideDownload&&document.activeElement===windowsLink)canvas.focus({preventScroll:true})
         windowsLink.hidden=hideDownload
       }
       audio.pump(keys.usable()&&!silent&&!state[10]&&!state[1]&&!state[2]&&!state[3]&&state[0]>0)
       const mark=state[0]+','+state[5]+','+state[6]+','+state[7]+','+state[8]+','+state[9]
       if(mark!==stamp){persist(mod,state);stamp=mark}
     }catch(e){report(e)}
   }
   window.addEventListener('resize',()=>{
      clearTimeout(delay)
      delay=setTimeout(()=>{needsSize=true;wake(true)},115)
   })
   window.addEventListener('pagehide',()=>persist(mod,state))
   get('intro').hidden=true
   if(document.activeElement!==windowsLink)canvas.focus({preventScroll:true})
   if(typeof globalThis.__ridgeProbe==='function')globalThis.__ridgeProbe(game,()=>state)
   raf=requestAnimationFrame(loop)
 }catch(e){report(e)}
}