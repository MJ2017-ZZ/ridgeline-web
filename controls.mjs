// Browser input is mapped onto the same keyboard and gamepad state used by Session.
const keys={Enter:13,NumpadEnter:13,Backspace:8,ShiftLeft:16,ShiftRight:16,Escape:27,
  Space:32,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40}
for(const letter of 'WASDQERZJKLIUONGCFTHPM')keys['Key'+letter]=letter.charCodeAt(0)
for(let i=1;i<=4;i++)keys['Digit'+i]=48+i
for(let i=1;i<=9;i++)keys['F'+i]=111+i
keys.KeyB=123 // F12 opens browser developer tools
keys.KeyV=122
keys.F11=122
const masks=[4096,8192,16384,32768,256,512,0,0,32,16,64,128,1,2,4,8]
export function controls(canvas,mod,touch,audio,wake,toast,silent){
 let lastX,lastY,drag=-1,controller=null,nextRumble=0
 let active=document.hasFocus(),touchDevice=matchMedia('(pointer:coarse)').matches
 let prevTouch=-1,tap=null,isDemo=false
 const drive=touch.querySelector(".go")
 const down=new Map()
 const send=(id,key,held)=>{
    const real=held?key:down.get(id)
    if(!real||held&&down.has(id))return
    if(held)down.set(id,key)
    else down.delete(id)
    if(held||![...down.values()].includes(real))mod._button(real,+held)
    wake()
 }
 async function expand(){
    try{
      if(document.fullscreenElement)await document.exitFullscreen()
      else await document.documentElement.requestFullscreen({navigationUI:'hide'})
    }catch{toast('브라우저의 전체 화면 기능을 사용해 줘.')}
 }
 function key(e){
    const code=e.code,n=keys[code]
    const held=e.type==='keydown'
    if(!n||held&&(e.metaKey||e.ctrlKey||e.altKey))return
    e.preventDefault()
    if(e.repeat)return
    if(n===122){if(held)expand();return}
    if(n===77&&held&&!silent&&e.isTrusted)audio.allow()
    send(code,n,held)
 }
 window.addEventListener('keydown',key)
 window.addEventListener('keyup',key)
 const sync=e=>{
    const rect=canvas.getBoundingClientRect()
    const x=Math.round((e.clientX-rect.left)*canvas.width/rect.width)
    const y=Math.round((e.clientY-rect.top)*canvas.height/rect.height)
    const moving=e.pointerId===drag&&e.type==='pointermove'&&lastX!==undefined
    const wheel=e.type==='wheel'?-Math.sign(e.deltaY):0
    // Touch emits pointerleave on release. Preserve where the gesture
    // began until the next simulation input poll, even between frames.
    if(e.type==='pointerdown')tap={x,y}
    mod._pointer(x,y,moving?x-lastX:0,moving?y-lastY:0,+(drag!==-1),0,wheel)
    lastX=x;lastY=y;wake()
 }
 canvas.addEventListener('pointerdown',e=>{
    if(e.button!==0||!e.isPrimary)return
    e.preventDefault()
    canvas.focus({preventScroll:true})
    if(e.pointerType==='touch')touchDevice=true
    canvas.setPointerCapture(e.pointerId)
    drag=e.pointerId;sync(e)
 })
 canvas.addEventListener('pointermove',e=>{if(e.isPrimary)sync(e)})
 const release=e=>{if(e.pointerId===drag){drag=-1;sync(e)}}
 for(const t of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(t,release)
 canvas.addEventListener('pointerleave',()=>{if(drag===-1){mod._pointer(-1,-1,0,0,0,0,0);wake()}})
 canvas.addEventListener('wheel',e=>{e.preventDefault();sync(e)},{passive:false})
 canvas.addEventListener('contextmenu',e=>e.preventDefault())
 for(const b of touch.querySelectorAll('button')){
    b.onpointerdown=e=>{
       e.preventDefault()
       b.setPointerCapture(e.pointerId);b.classList.add('on')
       send(e.pointerId,Number(b.dataset.vk),true)
    }
    b.onlostpointercapture=b.onpointerup=b.onpointercancel=e=>{
       b.classList.remove('on');send(e.pointerId,Number(b.dataset.vk),false)
    }
 }
 const usable=()=>active&&!document.hidden
 function hush(){
    mod._loseFocus();audio.stop();down.clear();drag=-1;tap=null
    for(const b of touch.querySelectorAll('.on'))b.classList.remove('on')
    if(nextRumble)controller?.vibrationActuator?.reset?.()?.catch(()=>{})
    nextRumble=0;wake(true)
 }
 window.addEventListener('blur',()=>{active=false;hush()})
 window.addEventListener('focus',()=>{active=true;wake(true)})
 document.addEventListener('visibilitychange',()=>{if(document.hidden)hush();else{active=document.hasFocus();wake(true)}})
 window.addEventListener('pagehide',hush)
 function poll(){
    if(tap){mod._pointer(tap.x,tap.y,0,0,+(drag!==-1),1,0);tap=null}
    let pad=null
    if(usable()&&navigator.getGamepads){
       try{pad=Array.from(navigator.getGamepads()).find(p=>p?.connected&&p.mapping==='standard')}catch{}
    }
    if(!pad){
      if(controller)mod._pad(0,0,0,0,0,0,0,0)
      controller=null
      return false
    }
    controller=pad
    let mask=0
    for(let i=0;i<masks.length;i++)if(pad.buttons[i]?.pressed)mask|=masks[i]
    const trigger=i=>Math.round(255*(pad.buttons[i]?.value||0))
    const axis=i=>Math.round(32767*(pad.axes[i]||0))
    mod._pad(1,mask,trigger(6),trigger(7),axis(0),-axis(1),axis(2),-axis(3))
    return true
 }
 function reflect(s,now){
    const pointer=s[32]>=0?'pointer':s[2]?drag<0?'grab':'grabbing':s[0]!==0&&!s[1]&&!s[3]?'none':'default'
    if(canvas.style.cursor!==pointer)canvas.style.cursor=pointer
    if(!silent&&controller&&usable()&&s[11]&&now>=nextRumble&&(s[36]||s[37])){
       const fx=controller.vibrationActuator
       if(fx?.playEffect){
         nextRumble=now+46
         fx.playEffect('dual-rumble',{duration:66,startDelay:0,strongMagnitude:s[36]/65535,weakMagnitude:s[37]/65535}).catch(()=>{})
       }
    }
    const show=!!(touchDevice&&!s[1]&&!s[2]&&!s[3]&&s[0]>0&&s[0]<4)
    if(show&&isDemo!==(s[0]===2||s[0]===3)){
       isDemo=s[0]===2||s[0]===3
       drive.textContent=isDemo?'직접 조작':'가속'
       drive.dataset.vk=isDemo?'13':'87'
    }
    if(show!==prevTouch){
      touch.hidden=!show;prevTouch=show
      if(!show)for(const id of [...down.keys()])if(typeof id==='number')send(id,0,false)
    }
 }
 function padConnected(){
    if(!usable())return false
    try{return !!navigator.getGamepads?.()?.some(p=>p?.connected)}catch{return false}
 }
 return {poll,reflect,usable,padConnected}
}

// Playback only. All clips and the mixer are from the existing desktop game.
// No audio context is allocated until the player explicitly presses M.
export function recordings(mod,toast){
 let ctx,cursor=0
 const active=new Set()
 function stop(){
    for(const source of active)source.stop()
    active.clear()
    cursor=0
 }
 function allow(){
    try{
     ctx??=new AudioContext({latencyHint:'interactive',sampleRate:48000})
     if(ctx.state==='suspended')ctx.resume().catch(()=>toast('소리 재생을 허용해 줘.'))
    }catch{toast('이 환경에서는 소리를 재생할 수 없어.')}
 }
 function pump(enabled){
    if(!ctx||!enabled||ctx.state!=='running'){if(active.size)stop();return}
    const now=ctx.currentTime
    cursor=Math.max(now+.002,cursor)
    while(cursor<now+.070){
       const n=1152,p=mod._mixAudio(n)>>>1
       if(!p)return
       const b=ctx.createBuffer(2,n,48000)
       for(let j=0;j<2;j++){
          const samples=b.getChannelData(j)
          for(let i=0;i<n;i++)samples[i]=mod.HEAP16[p+2*i+j]*(1/32768)
       }
       const source=ctx.createBufferSource()
       active.add(source);source.onended=()=>active.delete(source)
       source.buffer=b;source.connect(ctx.destination);source.start(cursor)
       cursor+=n/48000
    }
 }
 return {allow,stop,pump}
}